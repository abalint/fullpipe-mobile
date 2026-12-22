// One word, one list, everywhere: the table from the ledger, this phone's
// unsent marks on top of it, and what a mark in one episode does to another.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { isIplus1, paintReading, paintWordSpans, tokenHighlight } from "./highlight";
import { clearTaps, cycleTap, getPendingMarks, getTaps, grammarTapKey, phraseTapKey, saveSettings, submitTaps } from "./store";
import { flushOutbox } from "./sync";
import type { WordTable } from "./types";
import { dropOldPaintCaches, listOf, lookupListOf, onWords, refreshWords, standingMark } from "./words";

const T = (rev: number, words: WordTable["words"] = {}, over: Partial<WordTable> = {}): WordTable =>
  ({ rev, words, phrases: {}, grammar: {}, ...over });
const serve = (t: WordTable | { rev: number; same: true }) => vi.spyOn(api, "getWords").mockResolvedValue(t);
async function load(t: WordTable) {
  serve(t);
  await refreshWords();
}
const mark = (ep: string, key: string, m: "k" | "h" | "u") => {
  for (let i = 0; i < { k: 1, h: 2, u: 3 }[m]; i++) cycleTap(ep, key);
};

beforeEach(() => {
  localStorage.clear();
  document.body.textContent = "";
  saveSettings({ serverUrl: "http://pc.test" } as never);
});
afterEach(() => vi.restoreAllMocks());

describe("a word is on one list, in every episode", () => {
  const quest = { s: "クエスト", l: "クエスト", c: true, k: false }; // as every episode's file froze it
  const hl = () => tokenHighlight(quest, "learn", new Map(), new Set(), null);

  it("blue → ✓ in one episode → white in the next, before anything reaches the server", async () => {
    await load(T(1, { クエスト: "confirm" }));
    expect(hl()).toBe("hl-know");
    cycleTap("e01", "クエスト");
    expect(hl()).toBeNull();
    // the span on screen in ANOTHER episode
    const w = document.createElement("span");
    w.className = "w";
    w.dataset.lemma = "クエスト";
    w.dataset.ti = "0";
    document.body.appendChild(w);
    paintWordSpans(document.body, () => ({ tokens: [quest] }), {
      episodeId: "e05", tier: "learn", keywords: new Map(), highValue: new Set(),
    });
    expect(w.className).toBe("w");
  });

  it("holds through close-out and the send, and is the ledger's once a table has it", async () => {
    await load(T(1, { クエスト: "confirm" }));
    cycleTap("e01", "クエスト");
    submitTaps("e01");
    clearTaps("e01");
    await load(T(1, { クエスト: "confirm" })); // batch still in the outbox: the old table must not win
    expect(listOf("クエスト")).toBe("known");
    vi.spyOn(api, "postTaps").mockResolvedValue({} as never);
    serve(T(2, { クエスト: "known" }));
    await flushOutbox();
    await vi.waitFor(() => expect(getPendingMarks()).toEqual({}));
    expect(listOf("クエスト")).toBe("known");
  });

  it("a mark made while a table is on its way survives it", async () => {
    let answer!: (t: WordTable) => void;
    vi.spyOn(api, "getWords").mockReturnValue(new Promise((r) => (answer = r)));
    const pulling = refreshWords();
    cycleTap("e01", "犬");
    answer(T(5, { 犬: "should_know" }));
    await pulling;
    expect(listOf("犬")).toBe("known");
  });

  it("a mark made anywhere else arrives with the table and overrules this episode's old one", async () => {
    vi.spyOn(api, "postTaps").mockResolvedValue({} as never);
    cycleTap("e01", "犬");
    submitTaps("e01");
    serve(T(3, { 犬: "interest" })); // starred since, on another surface
    await flushOutbox();
    await vi.waitFor(() => expect(listOf("犬")).toBe("interest"));
    expect(getTaps("e01").犬).toBe("k");
    expect(standingMark("k", listOf("犬"))).toBeUndefined();
  });

  it("offline keeps the last table; absent = unknown; frozen k only before any table", async () => {
    expect(listOf("猫", true)).toBe("known");
    await load(T(1, { 犬: "known" }));
    vi.spyOn(api, "getWords").mockRejectedValue(new Error("offline"));
    await refreshWords();
    expect(listOf("犬")).toBe("known");
    expect(listOf("猫", true)).toBe("unknown");
    expect(listOf("constructor")).toBe("unknown");
    expect(lookupListOf("猫")).toBe("none");
  });

  it("asks with its revision, and repaints only when something changed", async () => {
    document.body.innerHTML = "<div></div>";
    const paint = vi.fn();
    onWords(document.body.firstElementChild as HTMLElement, paint);
    await load(T(7, { 犬: "known" }));
    expect(paint).toHaveBeenCalledTimes(1);
    const get = serve({ rev: 7, same: true });
    await refreshWords();
    expect(get).toHaveBeenCalledWith(7);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(listOf("犬")).toBe("known");
  });

  it("words, phrases and grammar are separate items", async () => {
    await load(T(1, { 血: "known" }, { phrases: { 血が騒ぐ: "confirm" }, grammar: { "〜てしまう": "interest" } }));
    expect(listOf(phraseTapKey("血が騒ぐ"))).toBe("confirm");
    expect(listOf(grammarTapKey("〜てしまう"))).toBe("interest");
    expect(listOf("血が騒ぐ")).toBe("unknown");
    mark("e1", phraseTapKey("血"), "u");
    expect(listOf("血")).toBe("known");
  });

  it("the per-episode colour caches go", () => {
    localStorage.setItem("fp.paint.e1", "{}");
    localStorage.setItem("fp.marks", "{}");
    localStorage.setItem("fp.taps.e1", "{}");
    dropOldPaintCaches();
    expect(Object.keys(localStorage).filter((k) => /paint|marks/.test(k))).toEqual([]);
    expect(localStorage.getItem("fp.taps.e1")).toBe("{}");
  });
});

describe("pink is for unknown words only", () => {
  const kw = new Map([["公園", { entry: { lemma: "公園", gloss: "park" } }]]) as never;
  const at = (l: string) => tokenHighlight({ s: l, l, c: true }, "focus", kw, new Set(["候補"]), null);
  it("every other list outranks the curator's pick", async () => {
    await load(T(1));
    expect([at("公園"), at("候補")]).toEqual(["kw", "hl-hv"]);
    for (const [list, hl] of [["known", null], ["confirm", "hl-know"], ["interest", "hl-int"], ["should_know", "hl-sk"]] as const) {
      await load(T(2, { 公園: list, 候補: list }));
      expect([at("公園"), at("候補")]).toEqual([hl, hl]);
    }
  });
  it("+1 follows the live lists, not the saved classification", async () => {
    const line = { cls: "i_plus_1", tokens: [{ s: "犬", l: "犬", c: true, k: true }, { s: "公園", l: "公園", c: true }] };
    await load(T(1, { 犬: "known" }));
    expect(isIplus1(line)).toBe(true);
    cycleTap("e9", "公園");
    expect(isIplus1(line)).toBe(false);
  });
});

it("running text (news, chat) paints from the same place", async () => {
  await load(T(1, { a: "confirm", b: "known", c: "interest" }));
  document.body.innerHTML = ["a", "b", "c", "d"].map((l) => `<span class="w unk" data-lemma="${l}" data-c="">${l}</span>`).join("");
  paintReading(document.body, "news1");
  expect([...document.querySelectorAll(".w")].map((w) => w.className)).toEqual(
    ["w unk hl-know", "w", "w unk hl-int tap-h", "w unk"]);
});

it("a batch names the marks made since the last one, through a replaced batch", () => {
  cycleTap("e1", "犬");
  expect(submitTaps("e1").changed).toEqual([["犬", ""]]);
  cycleTap("e1", phraseTapKey("血が騒ぐ")); // the first batch never went out
  expect(submitTaps("e1").changed).toEqual(expect.arrayContaining([["犬", ""], ["血が騒ぐ", "phrase"]]));
  localStorage.removeItem("fp.outbox");
  cycleTap("e1", "猫");
  expect(submitTaps("e1").changed).toEqual([["猫", ""]]);
});
