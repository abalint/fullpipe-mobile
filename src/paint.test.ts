// Which unit a token sits in, and which units are worth painting. What they
// paint AS is words.test.ts.

import { beforeEach, describe, expect, it } from "vitest";
import { cycleTap, getTaps, phraseTapKey } from "./store";
import { grammarAt, phraseToPaint, phrasesAt } from "./paint";
import { cueGrammarConfirm } from "./views/player";

beforeEach(() => localStorage.clear());
const table = (over: object) => {
  localStorage.setItem("fp.words", JSON.stringify({ rev: 1, words: {}, phrases: {}, grammar: {}, ...over }));
  localStorage.setItem("fp.words.at", String(Math.random()));
};

describe("phrase spans", () => {
  const p = { canonical: "血が騒ぐ", surface: "血が騒いだ", start: 4, end: 7 };

  it("phraseToPaint: a placed phrase first; a compound only once marked or tracked", () => {
    const tokens = [{ s: "元", l: "元" }, { s: "バレー", l: "バレー" }, { s: "部", l: "部" }];
    expect(phraseToPaint([p], tokens, 5, {})).toEqual(p);
    // an unmarked compound (バレー部) paints nothing — no noise
    expect(phraseToPaint([], tokens, 1, {})).toBeUndefined();
    cycleTap("ep1", phraseTapKey("バレー部"));
    expect(phraseToPaint([], tokens, 2, getTaps("ep1"))).toEqual({ canonical: "バレー部", start: 1, end: 3 });
    // on a list in the ledger counts the same, in any episode
    table({ phrases: { "元バレー部": "confirm" } });
    expect(phraseToPaint([], tokens, 0, {})).toEqual({ canonical: "元バレー部", start: 0, end: 3 });
  });

  it("phrasesAt covers the span; unplaced phrases only when asked", () => {
    const unplaced = { canonical: "気を付ける", surface: "気を付けて" };
    expect(phrasesAt([p, unplaced], 5)).toEqual([p]);
    expect(phrasesAt([p, unplaced], 7)).toEqual([]);
    expect(phrasesAt([p, unplaced], 7, true)).toEqual([unplaced]);
    expect(phrasesAt(undefined, 0, true)).toEqual([]);
  });
});

describe("grammar spans", () => {
  const g = { pattern: "〜てしまう", start: 1, end: 3, status: "unknown" as const };

  it("cueGrammarConfirm picks the cue's UNPLACED patterns that sit in the queue", () => {
    table({ grammar: { "〜ながら": "confirm", "〜ておく": "confirm" } });
    // a placed unit paints its own span; only curate-only tags need the badge
    expect(cueGrammarConfirm({ start: 0, end: 1, grammar: [
      { pattern: "〜てしまう" }, { pattern: "〜ながら" }, { pattern: "〜ておく", start: 1, end: 2 }] })).toEqual(["〜ながら"]);
    expect(cueGrammarConfirm({ start: 0, end: 1 })).toEqual([]);
  });

  it("grammarAt covers the span, never an unplaced note", () => {
    const grammar = [g, { pattern: "〜ながら" }];
    expect(grammarAt(grammar, 1).map((x) => x.pattern)).toEqual(["〜てしまう"]);
    expect(grammarAt(grammar, 2).map((x) => x.pattern)).toEqual(["〜てしまう"]);
    expect(grammarAt(grammar, 0)).toEqual([]);
    expect(grammarAt(grammar, 3)).toEqual([]);
    expect(grammarAt(undefined, 1)).toEqual([]);
  });
});
