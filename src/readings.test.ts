import { describe, expect, it } from "vitest";
import { inContext, readingFits } from "./readings";
import type { DictEntry } from "./types";

const e = (r: string[], g: string, ai = false): DictEntry =>
  ({ k: [], r, s: [{ pos: [], g: [g] }], ...(ai ? { ai: true } : {}) }) as DictEntry;

describe("readingFits", () => {
  it("uninflected: the same kana", () => {
    expect(readingFits("し", "市", "市", "し")).toBe(true);
    expect(readingFits("いち", "市", "市", "し")).toBe(false);
    expect(readingFits("ヒト", "人", "人", "ひと")).toBe(true);
  });
  it("inflected: along the dictionary reading up to its last kana", () => {
    expect(readingFits("あく", "開く", "開い", "あい")).toBe(true);
    expect(readingFits("ひらく", "開く", "開い", "あい")).toBe(false);
    expect(readingFits("おこなう", "行う", "行っ", "おこなっ")).toBe(true);
    expect(readingFits("いく", "行く", "行っ", "いっ")).toBe(true);
    expect(readingFits("からい", "辛い", "辛かっ", "つらかっ")).toBe(false);
  });
  it("never guesses the irregular verbs", () => {
    expect(readingFits("きたる", "来る", "来", "き")).toBe(false);
  });
});

describe("inContext", () => {
  const ichi = e(["いち"], "market");
  const shi = e(["し"], "city");
  it("leads with the entry the line reads", () => {
    const got = inContext([ichi, shi], "市", { s: "市", l: "市", r: "し" });
    expect(got.reading).toBe("し");
    expect(got.entries).toEqual([shi, ichi]);
  });
  it("gives the dictionary-form reading for an inflected token", () => {
    const aku = e(["あく"], "to open (intr.)");
    const hiraku = e(["ひらく"], "to open");
    const got = inContext([aku, hiraku], "開く", { s: "開い", l: "開く", r: "ひらい" });
    expect(got.reading).toBe("ひらく");
    expect(got.entries[0]).toBe(hiraku);
  });
  it("a name the dictionary lacks is read as the line reads it", () => {
    expect(inContext([], "小野寺", { s: "小野寺", l: "小野寺", r: "おのでら" }).reading).toBe("おのでら");
  });
  it("keeps a curate-authored entry first and changes nothing without a token", () => {
    const ai = e(["し"], "the city (here: Denver)", true);
    expect(inContext([ai, ichi, shi], "市", { s: "市", l: "市", r: "し" }).entries)
      .toEqual([ai, shi, ichi]);
    expect(inContext([ichi, shi], "市").entries).toEqual([ichi, shi]);
    expect(inContext([ichi, shi], "市").reading).toBe("いち");
  });
});
