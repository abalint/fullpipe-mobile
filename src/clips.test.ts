import { describe, expect, it } from "vitest";
import { clipCues, visitRecord } from "./views/clips";

describe("clips feed", () => {
  it("puts the lines on the clip's own clock", () => {
    const cues = clipCues({
      start: 100,
      sentences: [
        { idx: 4, at: 100.4, start: 0.4, end: 3, tokens: [{ s: "犬", l: "犬", t: 100.5 }] },
        { idx: 5, at: 109, start: 9, end: 11, tokens: [{ s: "猫", l: "猫" }] },
      ],
    });
    expect(cues[0].tokens![0].t).toBeCloseTo(0.5);
    expect(cues[0].end).toBe(5.5); // lingers, capped, before the next line
    expect(cues[1].tokens![0].t).toBeUndefined();
  });

  it("credits the lines once, however long the clip looped", () => {
    const clip = { start: 100, secs: 30 };
    expect(visitRecord(clip, { secs: 95.04, loops: 3, reached: 30 })).toEqual({
      secs: 95, played: [100, 130],
    });
    // left partway through the first pass: only what was heard
    expect(visitRecord(clip, { secs: 12, loops: 0, reached: 12.34 }).played).toEqual([100, 112.3]);
    // a glance credits nothing
    expect(visitRecord(clip, { secs: 0.5, loops: 0, reached: 0.5 }).played).toBeNull();
  });
});
