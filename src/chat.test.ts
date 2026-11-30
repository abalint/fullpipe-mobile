// Chat tab: which block has the reading clock, the merge of typed-here
// messages with the server's copy, and the view's round trip — send, the
// answer arriving on a poll as tappable text, a failed send offered again,
// reading time recorded as a `read` sitting over the answer's blocks.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "./api";
import { getViewLog, saveSettings } from "./store";
import type { ChatConversation, ChatMessage, TranscriptDoc } from "./types";
import { chatView, mergeMessages, pickBlock, readSecs } from "./views/chat";
import { aboutHref, aboutLabel, chatButton, kindOf, openChatAbout, pendingAbout } from "./chat-about";

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  document.body.textContent = "";
  saveSettings({ serverUrl: "http://pc.test" } as never);
  vi.spyOn(api, "listChats").mockResolvedValue({ conversations: [] });
  vi.spyOn(api, "getPaint").mockRejectedValue(new ApiError("offline"));
});

afterEach(() => {
  window.dispatchEvent(new Event("hashchange")); // the view's cleanup
  vi.useRealTimers();
});

const user = (id: string, text: string, state: ChatMessage["state"] = "pending"): ChatMessage => ({
  id,
  role: "user",
  text,
  at: "2026-11-30T12:00:00.000Z",
  state,
});

const conversation = (over: Partial<ChatConversation>): ChatConversation => ({
  id: "c1",
  episode_id: "chat_c1",
  title: "I like dogs",
  created_at: "2026-11-30T12:00:00Z",
  updated_at: "2026-11-30T12:00:00Z",
  rev: 1,
  busy: true,
  page_secs: 30,
  block_count: 0,
  messages: [],
  ...over,
});

const tok = (s: string, l: string, c = true) => ({ s, l, r: "", c, k: false });
const TRANSCRIPT = {
  episode_id: "chat_c1",
  sentences: [
    { idx: 0, start: 0, end: 30, tokens: [tok("犬", "犬"), tok("が", "が", false), tok("好き", "好き")] },
    { idx: 1, start: 30, end: 60, tokens: [tok("猫", "猫"), tok("も", "も", false), tok("行く", "行く")] },
  ],
} as unknown as TranscriptDoc;

const ANSWERED = conversation({
  rev: 2,
  busy: false,
  block_count: 2,
  messages: [
    user("m1", "I like dogs", "answered"),
    {
      id: "a1",
      role: "assistant",
      at: "2026-11-30T12:00:05Z",
      fix: "犬が好き",
      text: "猫も行く",
      reply_to: ["m1"],
      blocks: [
        { role: "fix", index: 0, lines: [[0]] },
        { role: "reply", index: 1, lines: [[1]] },
      ],
    },
  ],
});

describe("the reading clock", () => {
  it("walks the visible blocks top to bottom and rests on the last", () => {
    expect(readSecs(6)).toBe(2);
    expect(readSecs(60)).toBe(10);
    expect(readSecs(6000)).toBe(120);
    const b = (index: number, secs: number) => ({ index, chars: 60, secs });
    expect(pickBlock([])).toBeNull();
    expect(pickBlock([b(4, 0), b(5, 0)])).toBe(4);
    expect(pickBlock([b(4, 10), b(5, 3)])).toBe(5);
    expect(pickBlock([b(4, 10), b(5, 99)])).toBe(5);
  });
});

describe("mergeMessages", () => {
  it("keeps what was typed here until the server has it", () => {
    const merged = mergeMessages([user("m1", "a", "answered")], [user("m1", "a"), user("m2", "b")]);
    expect(merged.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(merged[0].state).toBe("answered");
  });
});

describe("chatView", () => {
  it("sends, shows the answer as tappable text, and records the reading", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-30T12:00:00Z") });
    const post = vi
      .spyOn(api, "postChatMessage")
      .mockImplementation(async (_id, m) => conversation({ messages: [user(m.id, m.text)] }));
    const get = vi.spyOn(api, "getChat").mockRejectedValue(new ApiError("none", 404));
    vi.spyOn(api, "getTranscript").mockResolvedValue(structuredClone(TRANSCRIPT));
    vi.spyOn(api, "getDefinitions").mockResolvedValue({});

    const view = chatView("c1");
    document.body.appendChild(view);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.querySelector(".chat-empty")).not.toBeNull();

    const input = view.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    input.value = "I like dogs";
    input.dispatchEvent(new Event("input"));
    expect(localStorage.getItem("fp.chat.draft")).toBe("I like dogs");
    view.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledTimes(1);
    const sent = post.mock.calls[0][1];
    expect(sent.text).toBe("I like dogs");
    expect(input.value).toBe("");
    expect(localStorage.getItem("fp.chat.draft")).toBeNull();
    expect(view.querySelector(".chat-user .chat-bubble")!.textContent).toBe("I like dogs");
    expect(view.querySelector(".chat-typing")).not.toBeNull();

    // the answer lands on a poll
    get.mockResolvedValue({ ...ANSWERED, messages: [{ ...ANSWERED.messages[0], id: sent.id }, ANSWERED.messages[1]] });
    await vi.advanceTimersByTimeAsync(1300);
    expect(view.querySelector(".chat-typing")).toBeNull();
    const blocks = view.querySelectorAll(".chat-ai .chat-block");
    expect([...blocks].map((b) => b.className)).toEqual(["chat-block chat-fix", "chat-block chat-reply"]);
    expect(blocks[0].querySelector(".chat-fix-label")!.textContent).toBe("自然な言い方");
    const words = view.querySelectorAll<HTMLElement>(".chat-ai .w[data-lemma]");
    expect([...words].map((w) => w.dataset.lemma)).toEqual(["犬", "が", "好き", "猫", "も", "行く"]);
    // answered: no more polling
    const calls = get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(get.mock.calls.length).toBe(calls);

    // a word answers a tap
    words[0].click();
    expect(view.querySelector(".gloss-pop")!.textContent).toContain("犬");

    // leaving the tab closes a `read` sitting over both blocks, top to bottom
    await vi.advanceTimersByTimeAsync(20000);
    window.dispatchEvent(new Event("hashchange"));
    const sittings = getViewLog().filter((s) => s.episode_id === "chat_c1");
    expect(sittings.length).toBe(1);
    expect(sittings[0].kind).toBe("read");
    expect(sittings[0].played).toEqual([[0, 60]]);
    expect(sittings[0].secs).toBeGreaterThan(20);
    expect(sittings[0].duration).toBe(60);
  });

  it("a message that did not get through stays, and goes again on a tap", async () => {
    vi.spyOn(api, "getChat").mockRejectedValue(new ApiError("none", 404));
    const post = vi.spyOn(api, "postChatMessage").mockRejectedValue(new ApiError("Server unreachable"));
    const view = chatView("c1");
    document.body.appendChild(view);
    const input = view.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    input.value = "hello";
    view.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(view.querySelector(".chat-retry")).not.toBeNull());
    expect(view.querySelector(".chat-user.failed .chat-bubble")!.textContent).toBe("hello");

    post.mockImplementation(async (_id, m) => conversation({ busy: false, messages: [user(m.id, m.text, "answered")] }));
    view.querySelector<HTMLButtonElement>(".chat-retry")!.click();
    await vi.waitFor(() => expect(view.querySelector(".chat-retry")).toBeNull());
    expect(post.mock.calls[1][1].id).toBe(post.mock.calls[0][1].id); // the same message, not a copy
    expect(view.querySelectorAll(".chat-user").length).toBe(1);
  });

  it("reopens the last conversation from its cache, offline", async () => {
    localStorage.setItem("fp.chat.last", "c1");
    localStorage.setItem("fp.chat.cache", JSON.stringify({ conv: ANSWERED, transcript: TRANSCRIPT, defs: {} }));
    vi.spyOn(api, "getChat").mockRejectedValue(new ApiError("Server unreachable"));
    const view = chatView();
    document.body.appendChild(view);
    expect(view.querySelectorAll(".chat-ai .w[data-lemma]").length).toBe(6);
    await vi.waitFor(() => expect(view.querySelector(".chat-status")!.textContent).toContain("オフライン"));
  });
});

describe("💬 talk about this", () => {
  it("names the kind, the way back and the place", () => {
    expect(kindOf("manga_x_v01")).toBe("manga");
    expect(kindOf("news_20261130_x")).toBe("news");
    expect(kindOf("ser_show_e03")).toBe("video");
    expect(aboutHref({ episode_id: "yt_abc", at: 754.6 })).toBe("#/player/yt_abc/754");
    expect(aboutHref({ episode_id: "manga_x_v01", at: 1200 })).toBe("#/manga/manga_x_v01");
    expect(aboutHref({ episode_id: "news_20261130_x" })).toBe("#/front/2026-11-30");
    expect(aboutLabel({ episode_id: "yt_abc", title: "T", at: 754.6 })).toBe("T · 12:34");
    expect(aboutLabel({ episode_id: "yt_abc", title: "T", at: 3725 })).toBe("T · 1:02:05");
    expect(aboutLabel({ episode_id: "manga_x_v01", title: "V", at: 1200 })).toBe("V · p.41");
    expect(aboutLabel({ episode_id: "news_20261130_x", title: "N" })).toBe("N");
  });

  it("the button opens a new conversation that holds the topic", () => {
    let at = 10;
    const btn = chatButton("small", () => ({ episode_id: "yt_abc", title: "T", at }));
    at = 61.234; // asked at the tap, not when the button was made
    btn.click();
    const id = location.hash.replace("#/chat/", "");
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(pendingAbout(id)).toEqual({ episode_id: "yt_abc", kind: "video", title: "T", at: 61.2 });
    expect(pendingAbout("another1")).toBeNull();
  });

  it("the first message carries the topic; the server's copy takes over", async () => {
    const about = { episode_id: "manga_x_v01", kind: "manga" as const, title: "X Vol. 1", at: 1200 };
    const id = openChatAbout(about);
    vi.spyOn(api, "getChat").mockRejectedValue(new ApiError("none", 404));
    const post = vi
      .spyOn(api, "postChatMessage")
      .mockImplementation(async (cid, m) =>
        conversation({ id: cid, episode_id: `chat_${cid}`, busy: false, about, messages: [user(m.id, m.text, "answered")] }),
      );
    const view = chatView(id);
    document.body.appendChild(view);
    const chip = view.querySelector<HTMLAnchorElement>("a.chat-topic")!;
    expect(chip.hidden).toBe(false);
    expect(chip.textContent).toBe("💬 X Vol. 1 · p.41");
    expect(chip.getAttribute("href")).toBe("#/manga/manga_x_v01");
    expect(view.querySelector(".chat-empty")!.textContent).toContain("これについて");

    const send = async (text: string) => {
      view.querySelector<HTMLTextAreaElement>("textarea.chat-input")!.value = text;
      view.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
      const n = post.mock.calls.length;
      await vi.waitFor(() => expect(view.querySelectorAll(".chat-user").length).toBe(n));
    };
    await send("このコマ、どういう意味？");
    expect(post.mock.calls[0][0]).toBe(id);
    expect(post.mock.calls[0][1].about).toEqual(about);
    expect(pendingAbout(id)).toBeNull();
    expect(chip.hidden).toBe(false); // from the conversation itself now
    await send("なるほど");
    expect(post.mock.calls[1][1].about).toBeUndefined();
  });

  it("a plain conversation has no topic", () => {
    openChatAbout({ episode_id: "yt_abc", title: "T" });
    vi.spyOn(api, "getChat").mockRejectedValue(new ApiError("none", 404));
    const view = chatView("new");
    document.body.appendChild(view);
    expect(view.querySelector<HTMLElement>(".chat-topic")!.hidden).toBe(true);
  });
});
