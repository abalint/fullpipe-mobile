// Front page (#/front, #/front/<YYYY-MM-DD>): the newsroom's edition for a
// day as a list of headlines — old-reddit style. A headline is a plain row;
// tapping it expands the item in place: summary → note → body → reactions →
// sources / related video. Expanded text is the thread reader's: every token
// a tap target, the shared gloss popup, the shared mark cycle, marks synced
// live as normal tap batches under encounter mode "page".
//
// Reading is measured the way the manga reader measures it: an item's blocks
// sit on a pseudo-clock (page_secs each) and the block nearest the middle of
// the screen accrues time into a `read` sitting (manga.ts ReadRecorder) whose
// played ranges are block spans — exposure credit is exactly the blocks that
// were on screen, and the ledger's finished marker follows from the sittings.
// A collapsed headline credits no words. One item is on the clock at a time.
// Time on the page with no open item under the eye — scanning the headlines
// and the video list — is still time spent reading Japanese: it runs on its
// own wall-clock `read` sitting ("frontpage", no played ranges, so it adds
// minutes and credits nothing).
// The same sittings, read back from this phone's log, are "how much I read":
// blocks seen per row (3/7) and a line for the whole edition.
//
// Swiping a headline left removes it from the list: a flag on the edition
// row, nothing deleted, undone from the "非表示" link under the bar.
//
// Under the day's articles sits 動画: every video that is ready and not yet
// watched — the curated YouTube picks as rows, box sets as their series
// blocks — built from the Queue tab's own row builders, so play, resume and
// download behave exactly as they do there. (Latest edition only; a past
// day's page is just that day's articles.)
//
// Offline-first: the edition is cached per day and every item's bundle is
// pulled in the background after the list loads (news.ts), so a page synced
// over the morning wifi reads without the server.

import { wantedArticle } from "../widget";
import { sweepDone } from "../cleanup";
import { noteSurface } from "../choice";
import { api, ApiError } from "../api";
import { createGlossPopup } from "../gloss-popup";
import type { GlossPopup } from "../gloss-popup";
import { onTapSync, scheduleTapSync } from "../livesync";
import { ReadRecorder } from "../manga";
import { WriteRecorder } from "../viewtime";
import {
  cacheEdition,
  FORM_LABEL,
  getCachedEdition,
  isDismissed,
  loadNews,
  markNewsOpened,
  openedNews,
  newsThumbSrc,
  prefetchEdition,
  readProgress,
  setDismissed,
  syncDismissals,
} from "../news";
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
import type { ListSnapshot, PaintLists } from "../paint";
import { tokenSpan } from "../prep-render";
import { bindDownloadButton, downloadStatus, startDownload, wasCancelled, watchDownloads } from "../downloads";
import { getVideoRecord } from "../video";
import { retiredNewsClips } from "../newsclips";
import { finishedEpisodes, groupSeries, isDone } from "../series";
import {
  cacheJobs,
  getCachedJobs,
  getSubmitted,
  getTaps,
  getViewLog,
  pendingTapCount,
} from "../store";
import { isPassive, jobRow, seriesBlock, swipeable } from "./queue";
import { flushOutbox } from "../sync";
import { chatButton } from "../chat-about";
import type {
  Definitions,
  Edition,
  EditionItem,
  Job,
  NewsBlock,
  NewsDoc,
  TranscriptDoc,
  TranscriptSentence,
} from "../types";

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

const WEEKDAYS = "日月火水木金土";

/** 2026-11-28 → 11月28日(土) */
export function dayLabel(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const wd = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  return `${m}月${d}日(${wd})`;
}

interface Rect {
  top: number;
  bottom: number;
}

/** Which block is being read: of the blocks intersecting the viewport, the
    one nearest its middle (a block spanning the middle wins outright).
    -1 when none is on screen. */
export function blockNearCentre(blocks: Rect[], view: Rect): number {
  const mid = (view.top + view.bottom) / 2;
  let best = -1;
  let bestDist = Infinity;
  blocks.forEach((b, i) => {
    if (b.bottom < view.top || b.top > view.bottom) return;
    const dist = b.top <= mid && mid <= b.bottom ? 0 : Math.min(Math.abs(b.top - mid), Math.abs(b.bottom - mid));
    if (dist < bestDist) {
      best = i;
      bestDist = dist;
    }
  });
  return best;
}

/** One expanded item's live state. */
interface OpenItem {
  id: string;
  doc: NewsDoc;
  sentences: TranscriptSentence[];
  snapshot: ListSnapshot & Pick<TranscriptDoc, "grammar_points">;
  lists: PaintLists;
  defs: Definitions;
  body: HTMLElement;
  blockEls: HTMLElement[];
  foot: HTMLElement | null;
  popup: GlossPopup;
  recorder: ReadRecorder;
}

export function frontView(dateArg?: string): HTMLElement {
  noteSurface("front");
  // reader-view + .posts: the thread reader's furigana / highlight rules apply
  const root = el("div", "view reader-view front-view");

  // --- toolbar: day paging · furigana · highlight · refresh -----------------
  const RUBY_KEY = "fp.reader.ruby"; // (key kept from the old thread reader)
  const HL_KEY = "fp.reader.hl";
  const toolbar = el("div", "reader-toolbar fp-bar");
  const prev = el("a", "small btn", "‹") as HTMLAnchorElement;
  const next = el("a", "small btn", "›") as HTMLAnchorElement;
  const dayEl = el("span", "fp-day");
  const rubyBtn = el("button", "small", "あ") as HTMLButtonElement;
  const hlBtn = el("button", "small", "◨ hl") as HTMLButtonElement;
  const refresh = el("button", "small more", "↻") as HTMLButtonElement;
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
  toggle(rubyBtn, RUBY_KEY, "no-ruby");
  toggle(hlBtn, HL_KEY, "no-hl");
  toolbar.append(prev, dayEl, next, rubyBtn, hlBtn, refresh);

  const status = el("div", "status");
  const progress = el("div", "status fp-progress");
  const hiddenLink = el("button", "small fp-hidden") as HTMLButtonElement;
  hiddenLink.style.display = "none";
  const list = el("div", "posts fp-list");
  const videos = el("div", "fp-videos");
  root.append(toolbar, status, progress, hiddenLink, list, videos);

  let current: Edition | null = null;
  let showHidden = false;
  // the shared jobs snapshot: the 動画 section and the articles' clip buttons
  let jobs: Job[] = getCachedJobs()?.jobs ?? [];
  let jobsOffline = false;

  const open = new Map<string, OpenItem>(); // expanded items with a bundle
  let active: OpenItem | null = null; // the one on the reading clock

  // --- the reading clock --------------------------------------------------------
  const scroller = document.getElementById("outlet");
  const viewRect = (): Rect => {
    if (scroller) return scroller.getBoundingClientRect();
    return { top: 0, bottom: window.innerHeight };
  };

  // the headline list's own clock (see the header): runs whenever the page is
  // in front and no open item's text is being read
  const browse = new WriteRecorder({ episodeId: "frontpage", title: "News — headlines", kind: "read" });
  if (!document.hidden) browse.start();

  /** Put the clock on the block being read; stop it when no open item's
      text is on screen. */
  const track = () => {
    const view = viewRect();
    let found: { item: OpenItem; block: number; dist: number } | null = null;
    const mid = (view.top + view.bottom) / 2;
    for (const item of open.values()) {
      const rects = item.blockEls.map((b) => b.getBoundingClientRect());
      const i = blockNearCentre(rects, view);
      if (i < 0) continue;
      const r = rects[i];
      const dist = r.top <= mid && mid <= r.bottom ? 0 : Math.min(Math.abs(r.top - mid), Math.abs(r.bottom - mid));
      if (!found || dist < found.dist) found = { item, block: i, dist };
    }
    if (!found) {
      active?.recorder.pause();
      if (!document.hidden) browse.start(); // on the headlines
      return;
    }
    browse.pause();
    if (active && active !== found.item) active.recorder.close();
    active = found.item;
    active.recorder.show(found.block);
  };

  let raf = 0;
  const onScroll = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (root.isConnected) track();
    });
  };
  (scroller ?? window).addEventListener("scroll", onScroll, { passive: true });
  const onVisibility = () => {
    if (document.hidden) {
      active?.recorder.pause();
      browse.pause();
    } else if (root.isConnected) track();
  };
  const browseTick = setInterval(() => {
    if (root.isConnected) browse.checkpoint();
  }, 5000);
  document.addEventListener("visibilitychange", onVisibility);
  const cleanup = () => {
    (scroller ?? window).removeEventListener("scroll", onScroll);
    document.removeEventListener("visibilitychange", onVisibility);
    active?.recorder.close();
    active = null;
    clearInterval(browseTick);
    browse.close();
    void flushOutbox();
  };
  window.addEventListener("hashchange", cleanup, { once: true });

  // --- paint ---------------------------------------------------------------------
  const paintTaps = (item: OpenItem) => {
    const taps = getTaps(item.id);
    const submitted = getSubmitted(item.id);
    item.lists = listsFor(getCachedPaint(item.id), item.snapshot);
    item.body.querySelectorAll<HTMLElement>(".w[data-lemma]").forEach((w) => {
      const lemma = w.dataset.lemma!;
      const mark = taps[lemma];
      const lc = listClass(lemma, item.lists);
      w.classList.toggle("hl-know", lc === "hl-know");
      w.classList.toggle("hl-int", lc === "hl-int");
      w.classList.toggle("hl-sk", lc === "hl-sk");
      w.classList.toggle("tap-k", mark === "k");
      w.classList.toggle("tap-h", paintsInterest(mark, lemma, item.lists.interest));
      w.classList.toggle("tap-u", mark === "u");
      w.classList.toggle("tap-committed", mark !== undefined && submitted[lemma] === mark);
    });
  };

  const livePaint = (item: OpenItem) =>
    fetchPaint(item.id).then((fresh) => {
      if (!fresh || !root.isConnected || open.get(item.id) !== item) return;
      const moved = applyPaintKnown(item.sentences, fresh);
      const nextLists = listsFor(fresh, item.snapshot);
      const same = sameLists(nextLists, item.lists);
      item.lists = nextLists;
      if (moved || !same) renderBlocks(item);
    });

  onTapSync((ep, result) => {
    const item = open.get(ep);
    if (!item || !root.isConnected) return;
    paintTaps(item);
    if (result?.sent) void livePaint(item);
  });

  // --- an item's text --------------------------------------------------------------
  const blockNode = (item: OpenItem, b: NewsBlock): HTMLElement => {
    const node = el("div", `fp-block fp-${b.role}`);
    if (b.role === "reaction") {
      const head = el("div", "fp-react-head");
      head.appendChild(el("span", "fp-site", b.site ?? ""));
      // whose Japanese this is — always said, never implied
      head.appendChild(el("span", `chip ${b.native ? "fp-native" : "fp-translated"}`, b.native ? "原文" : "訳"));
      node.appendChild(head);
    } else if (b.role === "note") {
      node.appendChild(el("div", "fp-note-label", "ポイント"));
    }
    const text = el("div", "post-body");
    for (const line of b.lines) {
      const ln = el("div", `post-line${line.length ? "" : " blank"}`);
      for (const si of line) {
        const s = item.sentences[si];
        if (!s) continue;
        s.tokens.forEach((t, ti) => {
          const n = tokenSpan(t, null, true); // any word answers a tap
          if (n instanceof HTMLElement) {
            n.dataset.si = String(si);
            n.dataset.ti = String(ti);
            const lc = listClass(t.l, item.lists);
            if (lc) n.classList.add(lc);
          }
          ln.appendChild(n);
        });
      }
      text.appendChild(ln);
    }
    node.appendChild(text);
    return node;
  };

  /** The related clip's control, by where the clip is: on the phone → play;
      staged on the server → a download button (clips also fetch themselves
      in the background, fetchClips); still in the pipeline → says so. */
  const CLIP_READY = ["prepared", "curating", "staged", "reconciled", "pushing", "watched"];
  const videoControl = (ep: string | null): HTMLElement | null => {
    if (!ep) return null;
    if (getVideoRecord(ep)) {
      const a = el("a", "small btn", "🎬 動画を見る") as HTMLAnchorElement;
      a.href = `#/player/${encodeURIComponent(ep)}`;
      return a;
    }
    const job = jobs.find((j) => j.episode_id === ep);
    // watched and deleted as the player rolled on (newsclips.ts) — not "準備中"
    if (!job && retiredNewsClips().has(ep)) return el("span", "muted", "🎬 見た");
    if (job && CLIP_READY.includes(job.state))
      return bindDownloadButton(el("button", "small") as HTMLButtonElement, {
        ep,
        title: job.title,
        idle: "⬇ 動画",
      });
    return el("span", "muted", job?.state === "failed" ? "🎬 動画は使えません" : "🎬 動画は準備中");
  };

  const footer = (doc: NewsDoc): HTMLElement => {
    const foot = el("div", "fp-foot");
    // 💬: a conversation about this item
    foot.appendChild(
      chatButton("small", () => ({ episode_id: doc.episode_id, title: doc.headline }), "💬 これについて話す"),
    );
    const v = videoControl(doc.video);
    if (v) foot.appendChild(v);
    const links: { label: string; url: string }[] = [];
    if (doc.origin?.url) links.push({ label: doc.origin.site || "元の記事", url: doc.origin.url });
    for (const s of doc.sources) links.push({ label: s.title || new URL(s.url).hostname, url: s.url });
    if (links.length) {
      const src = el("div", "fp-sources");
      src.appendChild(el("span", "muted", "出典: "));
      links.forEach((l, i) => {
        const a = el("a", "", l.label) as HTMLAnchorElement;
        a.href = l.url;
        a.target = "_blank";
        a.rel = "noopener";
        if (i) src.appendChild(document.createTextNode(" · "));
        src.appendChild(a);
      });
      foot.appendChild(src);
    }
    return foot;
  };

  function renderBlocks(item: OpenItem): void {
    item.body.textContent = "";
    item.blockEls = [];
    let camp: string | undefined;
    let reactionsStarted = false;
    for (const b of item.doc.blocks) {
      if (b.role === "reaction") {
        if (!reactionsStarted) {
          item.body.appendChild(el("div", "fp-voices", "みんなの声"));
          reactionsStarted = true;
        }
        if (b.camp && b.camp !== camp) item.body.appendChild(el("div", "fp-camp", b.camp));
        camp = b.camp;
      }
      const node = blockNode(item, b);
      item.blockEls.push(node);
      item.body.appendChild(node);
    }
    item.foot = footer(item.doc);
    item.body.appendChild(item.foot);
    paintTaps(item);
  }

  /** The clip's state moved (jobs loaded, a download settled): rebuild the
      footers of the open items, leaving their text and scroll alone. */
  function refreshFooters(): void {
    for (const item of open.values()) {
      if (!item.foot) continue;
      const fresh = footer(item.doc);
      item.foot.replaceWith(fresh);
      item.foot = fresh;
    }
  }

  /** Pull the edition's staged clips that are not on the phone yet — they
      are a few MB each, and a clip you have to fetch first is friction. */
  function fetchClips(): void {
    if (!current || jobsOffline) return;
    for (const it of current.items) {
      if (!it.video || isDismissed(it) || getVideoRecord(it.video) || downloadStatus(it.video)) continue;
      if (wasCancelled(it.video)) continue; // stopped by hand: only a tap restarts it
      const job = jobs.find((j) => j.episode_id === it.video);
      if (job?.light && CLIP_READY.includes(job.state)) void startDownload(job.episode_id, job.title);
    }
  }

  const hidePopups = (except?: OpenItem) => {
    for (const it of open.values()) if (it !== except) it.popup.hide();
  };

  async function expand(row: EditionItem, wrap: HTMLElement, body: HTMLElement): Promise<void> {
    wrap.classList.add("open");
    body.hidden = false;
    markNewsOpened(row.id);
    wrap.classList.add("opened");
    if (open.has(row.id)) return;
    body.textContent = "";
    body.appendChild(el("div", "status", "読み込み中…"));
    let bundle;
    try {
      bundle = await loadNews(row.id, row.updated_at);
    } catch (e) {
      body.textContent = "";
      body.appendChild(el("div", "status", `⚠ ${(e as Error).message}`));
      return;
    }
    if (!root.isConnected || !wrap.classList.contains("open")) return; // collapsed / left meanwhile
    const { doc, transcript, defs } = bundle;
    const paint = getCachedPaint(row.id);
    applyPaintKnown(transcript.sentences, paint);
    const item: OpenItem = {
      id: row.id,
      doc,
      sentences: transcript.sentences,
      snapshot: transcript,
      lists: NO_LISTS,
      defs,
      body,
      blockEls: [],
      foot: null,
      popup: null as unknown as GlossPopup,
      recorder: new ReadRecorder({
        episodeId: row.id,
        title: doc.headline,
        pageSecs: doc.page_secs || 30,
        pageCount: doc.block_count,
      }),
    };
    item.lists = listsFor(paint, item.snapshot);
    item.popup = createGlossPopup({
      episodeId: row.id,
      defs: () => item.defs,
      interest: () => item.lists.interest,
      grammarPoints: () => item.snapshot.grammar_points ?? {},
      grammar: () => grammarListsFor(getCachedPaint(row.id)),
      phrases: () => phraseListsFor(getCachedPaint(row.id)),
      onMarkChanged: () => {
        paintTaps(item);
        scheduleTapSync(row.id);
      },
      listOf: (lemma, ti, sentence) =>
        lookupListOf(lemma, item.lists, !!(ti != null && sentence?.tokens?.[ti]?.k)),
      onLookup: () => scheduleTapSync(row.id),
      mode: () => "page",
      extraClass: "fixed",
    });
    root.appendChild(item.popup.el);
    open.set(row.id, item);
    renderBlocks(item);
    // marks made before this reopen and never sent (app killed mid-debounce)
    if (pendingTapCount(row.id)) scheduleTapSync(row.id);
    void livePaint(item);
    // the article a widget headline asked for: at the top once its text is in
    if (wantedArticle() === row.id) wrap.scrollIntoView?.({ block: "start" });
    track();
  }

  function collapse(row: EditionItem, wrap: HTMLElement, body: HTMLElement): void {
    wrap.classList.remove("open");
    body.hidden = true;
    const item = open.get(row.id);
    if (!item) return;
    item.popup.hide();
    item.popup.el.remove();
    if (active === item) {
      item.recorder.close();
      active = null;
    }
    open.delete(row.id);
    body.textContent = "";
    void flushOutbox(); // the sitting just recorded
    paintProgress();
    track();
  }

  // --- how much was read ---------------------------------------------------------
  const metaText = (row: EditionItem, seen: number): string => {
    const bits = [FORM_LABEL[row.form] ?? row.form, `${Math.round(row.known_share * 100)}%`];
    if (row.video) bits.push("🎬");
    if (row.read || seen >= row.blocks) bits.push("既読");
    else if (seen > 0) bits.push(`${seen}/${row.blocks}`);
    return bits.join(" · ");
  };

  /** Refresh every row's read mark and the edition line from the view log. */
  function paintProgress(): void {
    if (!current) return;
    const shown = current.items.filter((it) => !isDismissed(it));
    const p = readProgress(current.items, getViewLog());
    let started = 0;
    let chars = 0;
    for (const it of current.items) {
      const seen = Math.min(p.blocks.get(it.id) ?? 0, it.blocks);
      if (seen > 0) started++;
      if (it.blocks) chars += Math.round((it.chars * seen) / it.blocks);
      const meta = list.querySelector<HTMLElement>(`.fp-item[data-id="${it.id}"] .fp-meta .muted`);
      if (meta) meta.textContent = metaText(it, seen);
    }
    const total = shown.reduce((n, it) => n + it.chars, 0);
    progress.textContent = current.items.length
      ? `読んだ：${started}本 / ${shown.length}本 · 約${chars.toLocaleString()}字 / ${total.toLocaleString()}字` +
        (p.secs >= 60 ? ` · ${Math.round(p.secs / 60)}分` : "")
      : "";
    const hidden = current.items.length - shown.length;
    hiddenLink.style.display = hidden ? "" : "none";
    hiddenLink.textContent = showHidden ? "非表示をかくす" : `非表示 ${hidden}本`;
  }
  hiddenLink.addEventListener("click", () => {
    showHidden = !showHidden;
    if (current) render(current);
  });

  // tap a word → its item's popup; tap anywhere else → dismiss
  list.addEventListener("click", (e) => {
    const w = (e.target as HTMLElement).closest<HTMLElement>(".w[data-lemma]");
    if (!w) return;
    const wrap = w.closest<HTMLElement>(".fp-item");
    const item = wrap ? open.get(wrap.dataset.id!) : undefined;
    if (!item) return;
    e.stopPropagation();
    hidePopups(item);
    const si = w.dataset.si != null ? Number(w.dataset.si) : undefined;
    item.popup.show(
      w.dataset.lemma!,
      w.dataset.ti != null ? Number(w.dataset.ti) : undefined,
      si != null ? item.sentences[si] : undefined,
    );
  });
  root.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest(".w") || t.closest("button") || t.closest("a")) return;
    hidePopups();
  });

  // --- the list --------------------------------------------------------------------
  function rowNode(row: EditionItem, opened: ReadonlySet<string>): HTMLElement {
    const wrap = el("div", "fp-item");
    wrap.dataset.id = row.id;
    if (row.urgent) wrap.classList.add("urgent");
    if (row.read || opened.has(row.id)) wrap.classList.add("opened");
    const gone = isDismissed(row);
    if (gone) wrap.classList.add("dismissed");
    const head = el("div", "fp-head");
    const words = el("div", "fp-words");
    words.appendChild(el("div", "fp-title", row.headline));
    const meta = el("div", "fp-meta");
    if (row.urgent) meta.appendChild(el("span", "chip fp-urgent", "重要"));
    meta.appendChild(el("span", "chip fp-desk", row.desk_label || row.desk));
    meta.appendChild(el("span", "muted", metaText(row, 0)));
    if (gone) {
      const back = el("button", "small fp-restore", "戻す") as HTMLButtonElement;
      back.addEventListener("click", (e) => {
        e.stopPropagation();
        setDismissed(row.id, false);
        if (current) render(current);
      });
      meta.appendChild(back);
    }
    words.appendChild(meta);
    head.appendChild(words);
    // the story's picture, when its source had one (tools.thumbs)
    if (row.image) {
      const pic = el("img", "fp-thumb") as HTMLImageElement;
      pic.loading = "lazy";
      pic.decoding = "async";
      pic.alt = "";
      pic.addEventListener("error", () => pic.remove());
      head.appendChild(pic);
      void newsThumbSrc(row).then((src) => {
        if (src) pic.src = src;
        else pic.remove();
      });
    }
    const body = el("div", "fp-body");
    body.hidden = true;
    head.addEventListener("click", () => {
      if (wrap.classList.contains("open")) collapse(row, wrap, body);
      else void expand(row, wrap, body);
    });
    // swipe the headline left → remove it from the list (no confirm: it is
    // one tap to bring back, and nothing is deleted)
    const swipe = swipeable(head, () => {
      if (wrap.classList.contains("open")) collapse(row, wrap, body);
      setDismissed(row.id, !gone);
      if (current) render(current);
    });
    swipe.querySelector(".swipe-del")!.textContent = gone ? "戻す" : "消す";
    wrap.append(swipe, body);
    return wrap;
  }

  function render(edition: Edition, note = ""): void {
    // rebuilding the list drops every open item: bank the clock first — and
    // note which were open, to open them again below. (The page renders
    // twice on a visit — the cached edition, then the server's — and the
    // second pass used to close the article a widget headline had just
    // opened, while its bundle was still loading.)
    const wasOpen = [...list.querySelectorAll<HTMLElement>(".fp-item.open")].map((n) => n.dataset.id);
    active?.recorder.close();
    active = null;
    for (const it of open.values()) it.popup.el.remove();
    open.clear();
    list.textContent = "";
    current = edition;

    dayEl.textContent = edition.date ? dayLabel(edition.date) : "";
    const dates = edition.dates ?? [];
    const at = edition.date ? dates.indexOf(edition.date) : -1;
    const older = at >= 0 ? dates[at + 1] : undefined;
    const newer = at > 0 ? dates[at - 1] : undefined;
    const link = (a: HTMLAnchorElement, d?: string) => {
      a.style.visibility = d ? "" : "hidden";
      if (d) a.href = `#/front/${d}`;
    };
    link(prev, older);
    link(next, newer);

    status.textContent = [note, edition.status ?? ""].filter(Boolean).join(" — ");
    if (!edition.items.length) {
      list.appendChild(el("div", "status", "まだ記事がありません"));
      paintProgress();
      return;
    }
    const opened = openedNews();
    for (const row of edition.items)
      if (showHidden || !isDismissed(row)) list.appendChild(rowNode(row, opened));
    paintProgress();
    // a widget headline was tapped: open that article
    const want = wantedArticle();
    const rows = [...list.querySelectorAll<HTMLElement>(".fp-item")];
    const target = want ? rows.find((n) => n.dataset.id === want) : undefined;
    for (const n of rows)
      if (n === target || wasOpen.includes(n.dataset.id)) n.querySelector<HTMLElement>(".fp-head")?.click();
    // …and bring it to the top — once the list is laid out (the first pass is
    // built before the view is on the page, where scrolling does nothing)
    const show = target ?? rows.find((n) => n.dataset.id === wasOpen[0]);
    if (show) {
      show.scrollIntoView?.({ block: "start" });
      requestAnimationFrame(() => {
        if (show.isConnected) show.scrollIntoView?.({ block: "start" });
      });
    }
  }

  async function load(): Promise<void> {
    refresh.disabled = true;
    const cached = getCachedEdition(dateArg);
    if (cached) render(cached);
    else status.textContent = "読み込み中…";
    try {
      const edition = await api.getFrontpage(dateArg);
      if (!root.isConnected) return;
      cacheEdition(edition, !dateArg);
      // an open item mid-read is not torn down for an identical list
      if (!cached || open.size === 0 || JSON.stringify(cached.items) !== JSON.stringify(edition.items))
        render(edition);
      fetchClips();
      void syncDismissals(edition.items);
      void prefetchEdition(edition.items);
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      if (cached) render(cached, "⚠ オフライン");
      else status.textContent = `⚠ ${msg}`;
    } finally {
      refresh.disabled = false;
    }
  }
  // --- 動画: everything ready to watch --------------------------------------------
  function renderVideos(): void {
    videos.textContent = "";
    if (dateArg) return;
    const finished = finishedEpisodes(jobs, getViewLog());
    const ready = jobs.filter(
      (j) =>
        j.kind !== "page" &&
        j.kind !== "manga" && j.kind !== "game" &&
        !j.light && // news clips play from their article
        !isPassive(j) &&
        ["prepared", "curating", "staged", "reconciled"].includes(j.state) &&
        !isDone(j, finished),
    );
    if (!ready.length) return;
    const rerender = () => void loadVideos();
    const all = groupSeries(jobs.filter((j) => j.kind !== "page" && j.kind !== "manga" && j.kind !== "game"));
    const pending = new Set(ready.map((j) => j.episode_id));
    const standalone = ready.filter((j) => !j.series);
    // a box set shows whole (its block knows what is watched and what is next)
    const series = all.series.filter((g) => g.episodes.some((j) => pending.has(j.episode_id)));
    videos.appendChild(el("h2", "", `動画 ${standalone.length + series.length}`));
    for (const j of standalone) videos.appendChild(jobRow(j, rerender, undefined, jobsOffline, finished));
    for (const g of series) videos.appendChild(seriesBlock(g, rerender, undefined, jobsOffline, finished));
  }

  async function loadVideos(): Promise<void> {
    if (dateArg) return;
    try {
      jobs = await api.listJobs();
      jobsOffline = false;
      cacheJobs(jobs); // the snapshot the Queue and Read tabs share
    } catch {
      jobsOffline = true;
      jobs = getCachedJobs()?.jobs ?? jobs;
    }
    if (!root.isConnected) return;
    renderVideos();
    refreshFooters();
    fetchClips();
    if (!jobsOffline)
      void sweepDone(jobs).then((gone) => {
        if (gone.length && root.isConnected) void loadVideos();
      });
  }
  // a download that settles (done or failed) changes a row's buttons
  watchDownloads(root, (c) => {
    if (c.status) return;
    renderVideos();
    refreshFooters();
  });

  refresh.addEventListener("click", () => {
    void load();
    void loadVideos();
  });
  void load();
  renderVideos();
  void loadVideos();

  return root;
}
