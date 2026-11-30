// Chat tab (#/chat, #/chat/<id>, #/chat/new): a conversation with an AI
// partner who only writes Japanese. What you type goes to the sync server,
// which hands the turn to the conversation's own headless Claude Code session
// (fullPipe server/chat.py) — the agent holds the whole conversation, and
// messages sent while it is still writing are answered together.
//
// An answer has up to two parts: first, when you wrote in English or your
// Japanese was off, your message the way a native would have written it
// (自然な言い方); then the reply. Both are the news reader's text: every
// token a tap target, the shared gloss popup, the shared mark cycle, marks
// synced live as tap batches under encounter mode "page".
//
// Reading is measured like the news: each block the agent wrote has a slot
// on the conversation's pseudo-clock and time on screen goes into a `read`
// sitting (manga.ts ReadRecorder) whose played ranges are block spans, so
// exposure credit is the blocks that were actually on screen. A chat puts
// the newest text at the bottom, not the middle, so the clock does not sit
// on the centre block: it walks the visible blocks top to bottom, giving
// each about the time its length takes to read, and rests on the last one.
// Your own messages are not staged, not tappable and credit nothing.
//
// A conversation opened from the 💬 on a video, a manga volume, a news item
// or a clip (chat-about.ts) is *about* that thing: a chip under the bar names
// it and leads back to it, the first message carries it to the server, and
// the agent is handed its text and where you were in it.
//
// The last conversation opened is cached whole (messages, tokens,
// dictionary), so it rereads offline; sending needs the server.

import { api, ApiError } from "../api";
import { aboutHref, aboutLabel, clearPendingAbout, pendingAbout } from "../chat-about";
import { createGlossPopup } from "../gloss-popup";
import type { GlossPopup } from "../gloss-popup";
import { onTapSync, scheduleTapSync } from "../livesync";
import { ReadRecorder } from "../manga";
import {
  applyPaintKnown,
  fetchPaint,
  getCachedPaint,
  grammarListsFor,
  listClass,
  listsFor,
  lookupListOf,
  NO_LISTS,
  paintsInterest,
  phraseListsFor,
  sameLists,
} from "../paint";
import type { PaintLists } from "../paint";
import { tokenSpan } from "../prep-render";
import { getSubmitted, getTaps, newId, pendingTapCount } from "../store";
import { flushOutbox } from "../sync";
import type {
  ChatAbout,
  ChatBlock,
  ChatConversation,
  ChatMessage,
  ChatSummary,
  Definitions,
  TranscriptDoc,
} from "../types";

const LAST_KEY = "fp.chat.last";
const CACHE_KEY = "fp.chat.cache"; // the last conversation opened, whole
const LIST_KEY = "fp.chat.list";
const DRAFT_KEY = "fp.chat.draft";
const POLL_MS = 1200;

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* over quota — the cache is a convenience */
  }
}

interface ChatCache {
  conv: ChatConversation;
  transcript: TranscriptDoc | null;
  defs: Definitions;
}

/** Seconds a block of `chars` characters is given before the clock moves on. */
export function readSecs(chars: number): number {
  return Math.min(120, Math.max(2, chars / 6));
}

export interface SeenBlock {
  index: number;
  chars: number;
  /** seconds it has had the clock this visit */
  secs: number;
}

/** Which of the blocks on screen (top to bottom) is being read: the first
    that has not had its reading time yet, else the last. null when none. */
export function pickBlock(visible: SeenBlock[]): number | null {
  if (!visible.length) return null;
  const next = visible.find((b) => b.secs < readSecs(b.chars));
  return (next ?? visible[visible.length - 1]).index;
}

/** The server's messages plus the ones typed here it has not stored yet. */
export function mergeMessages(server: ChatMessage[], local: ChatMessage[]): ChatMessage[] {
  const have = new Set(server.map((m) => m.id));
  return [...server, ...local.filter((m) => !have.has(m.id))];
}

export function chatView(arg?: string): HTMLElement {
  // reader-view + .posts: the reader's furigana / highlight rules apply
  const root = el("div", "view reader-view chat-view");
  const chatId = arg && arg !== "new" ? arg : (!arg && localStorage.getItem(LAST_KEY)) || newId();
  const episodeId = `chat_${chatId}`;

  // --- toolbar: conversations · new · furigana · highlight ---------------------
  const toolbar = el("div", "reader-toolbar chat-bar");
  const picker = el("select", "chat-picker") as HTMLSelectElement;
  const fresh = el("a", "small btn", "＋") as HTMLAnchorElement;
  fresh.href = "#/chat/new";
  fresh.setAttribute("aria-label", "新しい会話");
  const rubyBtn = el("button", "small", "あ") as HTMLButtonElement;
  const hlBtn = el("button", "small", "◨ hl") as HTMLButtonElement;
  const toggle = (btn: HTMLButtonElement, key: string, cls: string) => {
    const sync = () => {
      const off = localStorage.getItem(key) === "off";
      root.classList.toggle(cls, off);
      btn.classList.toggle("on", !off);
    };
    btn.addEventListener("click", () => {
      localStorage.setItem(key, root.classList.contains(cls) ? "on" : "off");
      sync();
    });
    sync();
  };
  toggle(rubyBtn, "fp.reader.ruby", "no-ruby"); // the news reader's own switches
  toggle(hlBtn, "fp.reader.hl", "no-hl");
  toolbar.append(picker, fresh, rubyBtn, hlBtn);

  // what the conversation is about, when it was opened from something
  const topic = el("a", "chat-topic") as HTMLAnchorElement;
  topic.hidden = true;

  const list = el("div", "posts chat-list");
  const status = el("div", "status chat-status");

  // --- composer -------------------------------------------------------------------
  const composer = el("form", "chat-composer") as HTMLFormElement;
  const input = el("textarea", "chat-input") as HTMLTextAreaElement;
  input.rows = 1;
  input.placeholder = "メッセージ";
  input.spellcheck = false;
  input.value = localStorage.getItem(DRAFT_KEY) ?? "";
  const sendBtn = el("button", "primary chat-send", "送信") as HTMLButtonElement;
  sendBtn.type = "submit";
  composer.append(input, sendBtn);
  root.append(toolbar, topic, list, status, composer);

  const autosize = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
    sendBtn.disabled = !input.value.trim();
  };
  input.addEventListener("input", () => {
    localStorage.setItem(DRAFT_KEY, input.value);
    autosize();
  });

  // --- state ------------------------------------------------------------------------
  const cached = readJson<ChatCache>(CACHE_KEY);
  let conv: ChatConversation | null = cached?.conv.id === chatId ? cached.conv : null;
  let transcript: TranscriptDoc | null = conv ? cached!.transcript : null;
  let defs: Definitions = conv ? cached!.defs : {};
  let lists: PaintLists = NO_LISTS;
  const local: ChatMessage[] = []; // typed here, not yet on the server's copy
  const blockEls = new Map<number, HTMLElement>();
  const blockChars = new Map<number, number>();
  let pollTimer: ReturnType<typeof setTimeout> | undefined;

  /** The conversation's topic: the server's once it has the conversation,
      until then the one the 💬 left for this id. */
  const about = (): ChatAbout | null => conv?.about ?? pendingAbout(chatId);
  const paintTopic = () => {
    const a = about();
    topic.hidden = !a;
    if (!a) return;
    topic.textContent = `💬 ${aboutLabel(a)}`;
    topic.href = aboutHref(a);
  };

  const sentences = () => transcript?.sentences ?? [];
  /** Blocks the loaded transcript can render (its sentences are indexed). */
  const haveTokens = (b: ChatBlock) => {
    const n = sentences().length;
    return b.lines.every((line) => line.every((si) => si < n));
  };

  const popup: GlossPopup = createGlossPopup({
    episodeId,
    defs: () => defs,
    interest: () => lists.interest,
    grammarPoints: () => transcript?.grammar_points ?? {},
    grammar: () => grammarListsFor(getCachedPaint(episodeId)),
    phrases: () => phraseListsFor(getCachedPaint(episodeId)),
    onMarkChanged: () => {
      paintTaps();
      scheduleTapSync(episodeId);
    },
    listOf: (lemma, ti, sentence) =>
      lookupListOf(lemma, lists, !!(ti != null && sentence?.tokens?.[ti]?.k)),
    onLookup: () => scheduleTapSync(episodeId),
    mode: () => "page",
    extraClass: "fixed",
  });
  root.appendChild(popup.el);

  // --- the reading clock -------------------------------------------------------------
  const scroller = document.getElementById("outlet");
  const recOpts = { episodeId, title: "Chat", pageSecs: 30, pageCount: 0 };
  const recorder = new ReadRecorder(recOpts);
  const seen = new Map<number, number>(); // block → seconds on the clock this visit
  let reading: number | null = null;
  let lastTick = Date.now();

  const visibleBlocks = (): SeenBlock[] => {
    const top = scroller ? scroller.getBoundingClientRect().top : 0;
    const bottom = composer.getBoundingClientRect().top;
    const out: SeenBlock[] = [];
    for (const [index, node] of blockEls) {
      const r = node.getBoundingClientRect();
      const shown = Math.min(r.bottom, bottom) - Math.max(r.top, top);
      if (shown < Math.min(40, (r.bottom - r.top) / 2)) continue;
      out.push({ index, chars: blockChars.get(index) ?? 0, secs: seen.get(index) ?? 0 });
    }
    return out.sort((a, b) => a.index - b.index);
  };

  const track = () => {
    const now = Date.now();
    const dt = (now - lastTick) / 1000;
    lastTick = now;
    if (document.hidden || !root.isConnected) return;
    // a long gap is a suspended webview, not reading
    if (reading != null && dt < 5) seen.set(reading, (seen.get(reading) ?? 0) + dt);
    const next = pickBlock(visibleBlocks());
    if (next == null) recorder.pause();
    else recorder.show(next);
    reading = next;
  };
  const ticker = setInterval(track, 1000);
  let raf = 0;
  const onScroll = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      track();
    });
  };
  (scroller ?? window).addEventListener("scroll", onScroll, { passive: true });
  const onVisibility = () => {
    if (document.hidden) {
      recorder.pause();
      reading = null;
    } else {
      lastTick = Date.now();
      track();
      if (conv?.busy || local.length) void load(); // the answer may have landed meanwhile
    }
  };
  document.addEventListener("visibilitychange", onVisibility);
  const cleanup = () => {
    clearInterval(ticker);
    if (pollTimer) clearTimeout(pollTimer);
    if (tokenRetry) clearTimeout(tokenRetry);
    (scroller ?? window).removeEventListener("scroll", onScroll);
    document.removeEventListener("visibilitychange", onVisibility);
    recorder.close();
    void flushOutbox();
  };
  window.addEventListener("hashchange", cleanup, { once: true });

  // --- paint ---------------------------------------------------------------------------
  function paintTaps(): void {
    const taps = getTaps(episodeId);
    const submitted = getSubmitted(episodeId);
    lists = listsFor(getCachedPaint(episodeId), transcript);
    list.querySelectorAll<HTMLElement>(".w[data-lemma]").forEach((w) => {
      const lemma = w.dataset.lemma!;
      const mark = taps[lemma];
      const lc = listClass(lemma, lists);
      w.classList.toggle("hl-know", lc === "hl-know");
      w.classList.toggle("hl-int", lc === "hl-int");
      w.classList.toggle("hl-sk", lc === "hl-sk");
      w.classList.toggle("tap-k", mark === "k");
      w.classList.toggle("tap-h", paintsInterest(mark, lemma, lists.interest));
      w.classList.toggle("tap-u", mark === "u");
      w.classList.toggle("tap-committed", mark !== undefined && submitted[lemma] === mark);
    });
  }

  const livePaint = () =>
    fetchPaint(episodeId).then((state) => {
      if (!state || !root.isConnected) return;
      const moved = applyPaintKnown(sentences(), state);
      const nextLists = listsFor(state, transcript);
      const same = sameLists(nextLists, lists);
      lists = nextLists;
      if (moved || !same) render(false);
    });

  onTapSync((ep, result) => {
    if (ep !== episodeId || !root.isConnected) return;
    paintTaps();
    if (result?.sent) void livePaint();
  });

  // --- messages ------------------------------------------------------------------------
  const blockNode = (m: ChatMessage, b: ChatBlock): HTMLElement => {
    const node = el("div", `chat-block chat-${b.role}`);
    if (b.role === "fix") node.appendChild(el("div", "chat-fix-label", "自然な言い方"));
    const text = el("div", "post-body");
    let chars = 0;
    if (!haveTokens(b)) {
      // tokens not on the phone (offline): the words, untappable
      text.classList.add("chat-plain");
      text.textContent = (b.role === "fix" ? m.fix : m.text) ?? "";
      chars = text.textContent.length;
    } else {
      for (const line of b.lines) {
        const ln = el("div", `post-line${line.length ? "" : " blank"}`);
        for (const si of line) {
          const s = sentences()[si];
          s.tokens.forEach((t, ti) => {
            chars += t.s.length;
            const n = tokenSpan(t, null, true); // any word answers a tap
            if (n instanceof HTMLElement) {
              n.dataset.si = String(si);
              n.dataset.ti = String(ti);
              const lc = listClass(t.l, lists);
              if (lc) n.classList.add(lc);
            }
            ln.appendChild(n);
          });
        }
        text.appendChild(ln);
      }
    }
    node.appendChild(text);
    blockEls.set(b.index, node);
    blockChars.set(b.index, chars);
    return node;
  };

  const messageNode = (m: ChatMessage): HTMLElement => {
    if (m.role === "user") {
      const node = el("div", `chat-msg chat-user${m.state === "failed" ? " failed" : ""}`);
      node.appendChild(el("div", "chat-bubble", m.text));
      if (m.state === "failed") {
        const again = el("button", "small chat-retry", "⚠ 届きませんでした — もう一度") as HTMLButtonElement;
        again.type = "button";
        if (m.error) again.title = m.error;
        again.addEventListener("click", () => void post(m));
        node.appendChild(again);
      }
      return node;
    }
    const node = el("div", "chat-msg chat-ai");
    for (const b of m.blocks ?? []) node.appendChild(blockNode(m, b));
    return node;
  };

  const atBottom = () =>
    !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  const toBottom = () => {
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  };

  /** After landing on the bottom: back up so `node`'s first line is on screen. */
  const showTop = (node: HTMLElement) => {
    if (!scroller) return;
    const over = scroller.getBoundingClientRect().top + toolbar.offsetHeight + 8 - node.getBoundingClientRect().top;
    if (over > 0) scroller.scrollTop -= over;
  };

  function render(follow: boolean): void {
    const stick = follow || atBottom();
    popup.hide();
    list.textContent = "";
    blockEls.clear();
    blockChars.clear();
    const messages = mergeMessages(conv?.messages ?? [], local);
    lists = listsFor(getCachedPaint(episodeId), transcript);
    paintTopic();
    if (!messages.length)
      list.appendChild(
        el(
          "div",
          "status chat-empty",
          about() ? "これについて、日本語でも英語でも、なんでも聞いてみて。" : "日本語でも英語でも、なんでも書いてみて。",
        ),
      );
    for (const m of messages) list.appendChild(messageNode(m));
    if (messages.some((m) => m.role === "user" && m.state === "pending"))
      list.appendChild(el("div", "chat-msg chat-ai chat-typing", "…"));
    recOpts.pageCount = conv?.block_count ?? 0;
    if (conv?.title) recOpts.title = `Chat — ${conv.title}`;
    paintTaps();
    if (stick) toBottom();
    track();
  }

  const saveCache = () => {
    if (conv) writeJson(CACHE_KEY, { conv, transcript, defs } satisfies ChatCache);
  };

  /** Take the server's copy. A new answer shows at once as plain text and
      turns tappable when its tokens arrive (pullTokens) — the sidecars take
      a second or two, and the words should not wait for them. */
  function apply(next: ChatConversation): void {
    const changed = !conv || conv.rev !== next.rev;
    conv = next;
    localStorage.setItem(LAST_KEY, chatId);
    clearPendingAbout(chatId); // the server's copy carries the topic now
    for (let i = local.length - 1; i >= 0; i--)
      if (next.messages.some((m) => m.id === local[i].id)) local.splice(i, 1);
    if (!root.isConnected) return;
    if (changed) {
      const answers = list.querySelectorAll(".chat-ai:not(.chat-typing)").length;
      const stuck = atBottom();
      render(false);
      // a new answer: start reading at its top, even when it is taller than the screen
      const now = list.querySelectorAll<HTMLElement>(".chat-ai:not(.chat-typing)");
      if (stuck && now.length > answers) showTop(now[now.length - 1]);
      saveCache();
    }
    schedulePoll();
    void pullTokens();
  }

  const lacksTokens = () => !!conv?.messages.some((m) => (m.blocks ?? []).some((b) => !haveTokens(b)));
  let pulling = false;
  let tokenRetry: ReturnType<typeof setTimeout> | undefined;

  /** Fetch the conversation's tokens + dictionary when it has blocks the
      loaded transcript does not cover, and re-render them tappable. */
  async function pullTokens(): Promise<void> {
    if (pulling || !lacksTokens()) return;
    pulling = true;
    if (tokenRetry) clearTimeout(tokenRetry);
    tokenRetry = undefined;
    try {
      const dictionary = api.getDefinitions(episodeId).catch(() => null); // best-effort
      const t = await api.getTranscript(episodeId);
      applyPaintKnown(t.sentences, getCachedPaint(episodeId));
      transcript = t;
      defs = (await dictionary) ?? defs;
      if (!root.isConnected) return;
      render(false);
      saveCache();
      void livePaint();
    } catch {
      // plain text meanwhile; try again shortly
      if (root.isConnected) tokenRetry = setTimeout(() => void pullTokens(), 5000);
      return;
    } finally {
      pulling = false;
    }
    if (lacksTokens()) void pullTokens(); // another answer landed meanwhile
  }

  function schedulePoll(): void {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = undefined;
    if (!conv?.busy || !root.isConnected) return;
    pollTimer = setTimeout(() => void load(), POLL_MS);
  }

  async function load(): Promise<void> {
    try {
      apply(await api.getChat(chatId));
      status.textContent = "";
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return; // nothing sent yet
      if (!root.isConnected) return;
      status.textContent = "⚠ オフライン";
      if (conv?.busy) pollTimer = setTimeout(() => void load(), POLL_MS * 4);
    }
  }

  async function post(m: ChatMessage): Promise<void> {
    m.state = "pending";
    if (!conv?.messages.some((x) => x.id === m.id) && !local.includes(m)) local.push(m);
    render(true);
    try {
      // a conversation the server has not seen yet starts with its topic
      const topicNow = conv ? null : pendingAbout(chatId);
      const next = await api.postChatMessage(chatId, {
        id: m.id,
        text: m.text,
        at: m.at,
        ...(topicNow ? { about: topicNow } : {}),
      });
      status.textContent = "";
      // the conversation exists now: a reload of this tab comes back to it
      if (location.hash === "#/chat/new" || location.hash === "#/chat")
        history.replaceState(null, "", `#/chat/${encodeURIComponent(chatId)}`);
      apply(next);
      void loadList();
    } catch (e) {
      m.state = "failed";
      m.error = e instanceof ApiError ? e.message : String(e);
      if (!local.includes(m)) local.push(m);
      if (root.isConnected) render(false);
    }
  }

  composer.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    localStorage.removeItem(DRAFT_KEY);
    autosize();
    void post({ id: newId(), role: "user", text, at: new Date().toISOString(), state: "pending" });
  });

  // tap a word → the popup; tap anywhere else → dismiss
  list.addEventListener("click", (e) => {
    const w = (e.target as HTMLElement).closest<HTMLElement>(".w[data-lemma]");
    if (!w) return;
    e.stopPropagation();
    const si = w.dataset.si != null ? Number(w.dataset.si) : undefined;
    popup.show(
      w.dataset.lemma!,
      w.dataset.ti != null ? Number(w.dataset.ti) : undefined,
      si != null ? sentences()[si] : undefined,
    );
  });
  root.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest(".w") || t.closest("button") || t.closest("a") || t.closest(".gloss-pop")) return;
    popup.hide();
  });

  // --- the other conversations --------------------------------------------------------
  function paintPicker(all: ChatSummary[]): void {
    picker.textContent = "";
    const rows = all.some((c) => c.id === chatId)
      ? all
      : [{ id: chatId, title: conv?.title || "新しい会話" } as ChatSummary, ...all];
    for (const c of rows) {
      const o = el("option", "", `${c.title || "…"}${c.about ? ` — ${c.about}` : ""}`) as HTMLOptionElement;
      o.value = c.id;
      o.selected = c.id === chatId;
      picker.appendChild(o);
    }
  }
  picker.addEventListener("change", () => {
    location.hash = `#/chat/${encodeURIComponent(picker.value)}`;
  });
  async function loadList(): Promise<void> {
    try {
      const { conversations } = await api.listChats();
      writeJson(LIST_KEY, conversations);
      if (root.isConnected) paintPicker(conversations);
    } catch {
      /* the cached list stands */
    }
  }

  paintPicker(readJson<ChatSummary[]>(LIST_KEY) ?? []);
  render(true);
  autosize();
  // marks made before this reopen and never sent (app killed mid-debounce)
  if (pendingTapCount(episodeId)) scheduleTapSync(episodeId);
  if (transcript) void livePaint();
  void load();
  void loadList();
  // the view is attached after this returns: size the box to a restored
  // draft and land on the newest message then
  requestAnimationFrame(() => {
    autosize();
    toBottom();
  });

  return root;
}
