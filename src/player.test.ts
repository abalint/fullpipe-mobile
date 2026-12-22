// Player logic tests: SRT parsing, cue lookup by time, the tokenized subtitle
// overlay's tap wiring (same store as the prep doc), and resume positions.
// Run: npx vitest run

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  chunkIndexAt,
  cueLineStarts,
  lineStepTarget,
  chunkText,
  chunkTokens,
  cueIndexAt,
  cueTriggered,
  extendCues,
  getSubRise,
  getSubSize,
  getSubTier,
  isIplus1,
  keywordIndex,
  lastStartedAt,
  lineIndexAtTimes,
  lineStartTimes,
  parseSrt,
  playerView,
  setSubTier,
  soleUnknown,
  stepSubRise,
  stepSubSize,
  SUB_SIZES,
  SUB_RISE_MAX,
  textEms,
  tokenHighlight,
} from "./views/player";
import type { Cue, SubTier } from "./views/player";
import type { PaintLists } from "./paint";
import {
  cacheJobs,
  cachePrep,
  cycleTap,
  getTaps,
  pendingPassive,
  pendingWatched,
  saveSettings,
  phraseTapKey,
} from "./store";
import type { Job } from "./types";
import { clearPosition, getPosition, savePosition } from "./video";
import type { PrepDoc } from "./types";

beforeEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("parseSrt", () => {
  it("parses cue numbers, comma timestamps, and multiline text", () => {
    const srt =
      "1\n00:00:01,000 --> 00:00:03,500\nこんにちは\n\n" +
      "2\n01:02:03,250 --> 01:02:04,000\n元気？\nですか\n";
    const cues = parseSrt(srt);
    expect(cues.length).toBe(2);
    expect(cues[0]).toEqual({ start: 1, end: 3.5, text: "こんにちは" });
    expect(cues[1].start).toBeCloseTo(3723.25);
    expect(cues[1].text).toBe("元気？\nですか");
  });

  it("skips malformed blocks instead of throwing", () => {
    const cues = parseSrt("garbage\n\n1\nnot a timing\ntext\n\n2\n00:00:05,000 --> 00:00:06,000\nok\n");
    expect(cues.length).toBe(1);
    expect(cues[0].text).toBe("ok");
  });
});

describe("cue lookup", () => {
  const cues: Cue[] = [
    { start: 0, end: 2, text: "a" },
    { start: 2, end: 4, text: "b" },
    { start: 10, end: 12, text: "c" }, // gap 4–10
  ];

  it("finds the covering cue, exclusive of end", () => {
    expect(cueIndexAt(cues, 0)).toBe(0);
    expect(cueIndexAt(cues, 1.9)).toBe(0);
    expect(cueIndexAt(cues, 2)).toBe(1);
    expect(cueIndexAt(cues, 11)).toBe(2);
  });

  it("returns -1 in gaps, before the first, and past the last", () => {
    expect(cueIndexAt(cues, 5)).toBe(-1);
    expect(cueIndexAt(cues, -1)).toBe(-1);
    expect(cueIndexAt(cues, 99)).toBe(-1);
    expect(cueIndexAt([], 0)).toBe(-1);
  });

  it("lastStartedAt anchors replay/prev/next even inside gaps", () => {
    expect(lastStartedAt(cues, 5)).toBe(1); // in the gap → cue that last started
    expect(lastStartedAt(cues, -1)).toBe(-1);
    expect(lastStartedAt(cues, 99)).toBe(2);
  });
});

describe("extendCues", () => {
  it("lets cues linger up to the cap, never past the next cue", () => {
    const out = extendCues([
      { start: 0, end: 2, text: "a" },
      { start: 3, end: 4, text: "b" },   // 1s gap → bridged fully
      { start: 10, end: 12, text: "c" }, // 6s gap → capped at +2.5
    ]);
    expect(out[0].end).toBe(3);
    expect(out[1].end).toBe(6.5);
    expect(out[2].end).toBe(14.5); // last cue lingers too
  });

  it("never shortens an overlapping cue", () => {
    const out = extendCues([
      { start: 0, end: 5, text: "a" },
      { start: 3, end: 6, text: "b" },
    ]);
    expect(out[0].end).toBe(5);
  });

  it("preserves the original ASR end as speechEnd for roll-up pacing", () => {
    const out = extendCues([{ start: 0, end: 2, text: "a" }]);
    expect(out[0].speechEnd).toBe(2);
    expect(out[0].end).toBe(4.5);
  });
});

describe("roll-up chunking", () => {
  const tok = (s: string, l?: string) => ({ s, l, c: !!l });

  it("textEms: CJK glyphs count full-width, ASCII half", () => {
    expect(textEms("公園")).toBe(2);
    expect(textEms("ab")).toBe(1);
    expect(textEms("公a")).toBe(1.5);
  });

  it("chunkTokens fills greedily and never splits a token", () => {
    const lines = chunkTokens([tok("あいう"), tok("えおか"), tok("きくけ")], 6.5);
    expect(lines.map((l) => l.map((t) => t.s).join(""))).toEqual(["あいうえおか", "きくけ"]);
  });

  it("chunkTokens lets closing punctuation overflow instead of orphaning", () => {
    expect(chunkTokens([tok("あいうえおか"), tok("。")], 6).length).toBe(1);
  });

  it("chunkTokens keeps a single oversized token whole", () => {
    expect(chunkTokens([tok("あいうえおかきく")], 3).length).toBe(1);
  });

  it("chunkText breaks at hard newlines and the width budget", () => {
    expect(chunkText("あいう\nえお", 10)).toEqual(["あいう", "えお"]);
    expect(chunkText("あいうえおかきくけこ", 4)).toEqual(["あいうえ", "おかきく", "けこ"]);
    expect(chunkText("あいうえ。", 4)).toEqual(["あいうえ。"]); // closer squeezes on
  });

  it("chunkIndexAt splits time by line weight across start→speechEnd", () => {
    const c: Cue = { start: 10, end: 22, speechEnd: 20 };
    const w = [1, 1, 2]; // boundaries at 12.5 and 15
    expect(chunkIndexAt(c, w, 10)).toBe(0);
    expect(chunkIndexAt(c, w, 12.4)).toBe(0);
    expect(chunkIndexAt(c, w, 12.6)).toBe(1);
    expect(chunkIndexAt(c, w, 15.1)).toBe(2);
  });

  it("chunkIndexAt holds the last line through the linger tail and clamps", () => {
    const c: Cue = { start: 10, end: 22, speechEnd: 20 };
    expect(chunkIndexAt(c, [1, 1], 21)).toBe(1); // lingering past speechEnd
    expect(chunkIndexAt(c, [1, 1], 9)).toBe(0); // before the start
    expect(chunkIndexAt(c, [1], 999)).toBe(0); // single line: always 0
  });

  it("lineStartTimes reads each line's first timed token, clamped + monotonic", () => {
    const c: Cue = { start: 10, end: 20 };
    const starts = lineStartTimes(c, [
      [tok("、"), { ...tok("あい", "あい"), t: 10.4 }], // untimed punct skipped
      [{ ...tok("うえ", "うえ"), t: 14 }],
      [{ ...tok("おか", "おか"), t: 13 }], // clock glitch → clamped to 14
    ]);
    expect(starts).toEqual([10, 14, 14]); // line 0 clamps to the cue start
  });

  it("lineStartTimes is null when any line has no timed token (fallback)", () => {
    const c: Cue = { start: 0, end: 5 };
    expect(lineStartTimes(c, [[{ ...tok("あ", "あ"), t: 0.5 }], [tok("い", "い")]])).toBeNull();
    expect(lineStartTimes(c, [[tok("あ", "あ")]])).toBeNull(); // hand-crafted subs
  });

  it("lineIndexAtTimes picks the last started line and holds the ends", () => {
    const starts = [10, 14, 17];
    expect(lineIndexAtTimes(starts, 9)).toBe(0); // before the cue: first line
    expect(lineIndexAtTimes(starts, 13.9)).toBe(0);
    expect(lineIndexAtTimes(starts, 14)).toBe(1);
    expect(lineIndexAtTimes(starts, 99)).toBe(2); // linger tail: last line
  });

  describe("⏮ / ⏭ step by displayed line", () => {
    // the middle cue rolls through three lines at a 4-em budget: 10 · 14 · 18
    const cs: Cue[] = [
      { start: 0, end: 4, text: "あいう" },
      { start: 10, end: 22, speechEnd: 20, text: "あいうえおかきくけこ" },
      { start: 30, end: 34, text: "かきく" },
    ];
    const step = (t: number, dir: -1 | 1) => lineStepTarget(cs, t, dir, 4)!;

    it("cueLineStarts lands each stop on the line the overlay shows there", () => {
      const starts = cueLineStarts(cs[1], 4);
      expect(starts.map((s) => Math.round(s))).toEqual([10, 14, 18]);
      starts.forEach((s, k) => expect(chunkIndexAt(cs[1], [4, 4, 2], s)).toBe(k));
    });

    it("back goes to the previous line of a long sentence, not its start", () => {
      expect(step(19, -1)).toBeCloseTo(14, 1); // third line → second
      expect(step(15, -1)).toBe(10); // second → first
      expect(step(11, -1)).toBe(0); // first → the cue before
      expect(step(1, -1)).toBe(0); // nothing earlier: the first cue's start
    });

    it("back from the first line lands on the previous cue's last line", () => {
      expect(step(31, -1)).toBeCloseTo(18, 1);
      expect(step(25, -1)).toBeCloseTo(14, 1); // in the gap: anchored on the last line shown
    });

    it("forward walks the lines, then on to the next cue", () => {
      expect(step(11, 1)).toBeCloseTo(14, 1);
      expect(step(15, 1)).toBeCloseTo(18, 1);
      expect(step(19, 1)).toBe(30);
      expect(step(31, 1)).toBe(30); // last line of the last cue: stays
      expect(step(-1, 1)).toBe(0); // before anything: the first cue
    });

    it("uses real token times when the cue has them, skipping tied starts", () => {
      const timed: Cue = {
        start: 10,
        end: 20,
        tokens: [
          { ...tok("あいうえ", "あ"), t: 10.2 },
          { ...tok("おかきく", "お"), t: 13 },
          { ...tok("けこさし", "け"), t: 13 }, // clock glitch: starts with the line before
          { ...tok("すせそた", "す"), t: 17 },
        ],
      };
      expect(cueLineStarts(timed, 4)).toEqual([10, 13, 13, 17]);
      expect(lineStepTarget([timed], 18, -1, 4)).toBe(13);
      expect(lineStepTarget([timed], 14, -1, 4)).toBe(10); // not stuck on the tie
    });
  });
});

const PREP: PrepDoc = {
  episode: { id: "yt_playertest", title: "テスト" },
  stats: { token_comprehensibility: 0.9, total_sentences: 2, i_plus_1: 1, reinforcement: 0 },
  curate: { focal_points: [{ word: "公園", why: "散歩の話の軸", why_segs: [["散歩の話の軸", null]] }] },
  glossary: [
    { lemma: "公園", reading: "こうえん", gloss: "park", note_segs: [["公園へ行く", null]] },
    { lemma: "犬", reading: "いぬ", gloss: "" }, // uncurated candidate — not a keyword
  ],
  iplus1: [],
  reinforcement: [],
  sentences_by_idx: {},
};

describe("keywordIndex / cueTriggered", () => {
  it("indexes glossed rows and focal points, skips empty-gloss candidates", () => {
    const kw = keywordIndex(PREP);
    expect(kw.has("公園")).toBe(true);
    expect(kw.get("公園")!.why).toBeTruthy(); // focal why merged onto the entry
    expect(kw.has("犬")).toBe(false);
    expect(keywordIndex(null).size).toBe(0);
  });

  it("triggers on a keyword or a ★ tap, not on ordinary lines", () => {
    const kw = keywordIndex(PREP);
    const dog: Cue = { start: 0, end: 2, tokens: [{ s: "犬", l: "犬", c: true }] };
    const park: Cue = { start: 2, end: 4, tokens: [{ s: "公園", l: "公園", c: true }] };
    expect(cueTriggered(park, kw, {})).toBe(true);
    expect(cueTriggered(dog, kw, {})).toBe(false);
    expect(cueTriggered(dog, kw, { 犬: "h" })).toBe(true);
    expect(cueTriggered(dog, kw, { 犬: "k" })).toBe(false);
    expect(cueTriggered({ start: 0, end: 2, text: "plain" }, kw, {})).toBe(false);
  });
});

describe("subtitle prefs", () => {
  it("size steps through the ladder, clamps, persists", () => {
    expect(getSubSize()).toBe(1);
    expect(stepSubSize(1)).toBe(1.15);
    expect(getSubSize()).toBe(1.15);
    for (let i = 0; i < 20; i++) stepSubSize(1);
    expect(getSubSize()).toBe(SUB_SIZES[SUB_SIZES.length - 1]);
    for (let i = 0; i < 20; i++) stepSubSize(-1);
    expect(getSubSize()).toBe(SUB_SIZES[0]);
  });

  it("rise steps up and down within bounds", () => {
    expect(getSubRise()).toBe(0);
    expect(stepSubRise(-1)).toBe(0); // clamped at the bottom
    expect(stepSubRise(1)).toBe(1);
    for (let i = 0; i < 20; i++) stepSubRise(1);
    expect(getSubRise()).toBe(SUB_RISE_MAX);
  });

  it("tier defaults to learn, persists, rejects junk", () => {
    expect(getSubTier()).toBe("learn");
    setSubTier("focus");
    expect(getSubTier()).toBe("focus");
    localStorage.setItem("fp.sub.tier", "garbage");
    expect(getSubTier()).toBe("learn");
  });
});

describe("i+1 detection", () => {
  const iplus: Cue = {
    start: 0,
    end: 2,
    cls: "i_plus_1",
    tokens: [
      { s: "犬", l: "犬", c: true, k: true },
      { s: "公園", l: "公園", c: true, k: false },
    ],
  };

  it("finds the sole unknown content lemma", () => {
    expect(soleUnknown(iplus)).toBe("公園");
    expect(soleUnknown({ start: 0, end: 2, tokens: [{ s: "犬", l: "犬", c: true, k: true }] })).toBeNull();
    expect(
      soleUnknown({
        start: 0,
        end: 2,
        tokens: [
          { s: "公園", l: "公園", c: true, k: false },
          { s: "散歩", l: "散歩", c: true, k: false },
        ],
      }),
    ).toBeNull(); // two unknowns ≠ i+1
    expect(soleUnknown({ start: 0, end: 2, text: "plain" })).toBeNull();
  });

  it("trusts cls when present, falls back to sole-unknown without it", () => {
    expect(isIplus1(iplus)).toBe(true);
    expect(isIplus1({ ...iplus, cls: "reinforcement" })).toBe(false);
    expect(isIplus1({ ...iplus, cls: undefined })).toBe(true); // old sidecar
    expect(isIplus1({ start: 0, end: 2, cls: undefined, tokens: iplus.tokens!.slice(0, 1) })).toBe(false);
  });
});

describe("tokenHighlight", () => {
  const kw = keywordIndex(PREP); // has 公園
  const hv = new Set(["候補"]);
  const t = (over: Partial<{ s: string; l: string; c: boolean; k: boolean; f: number }>) => ({
    s: "x",
    l: "x",
    c: true,
    k: false,
    ...over,
  });
  const lists = (over: Partial<PaintLists> = {}): PaintLists => ({
    confirm: new Set(),
    interest: new Set(),
    shouldKnow: new Set(),
    ...over,
  });
  const at = (
    tier: SubTier,
    tok: ReturnType<typeof t>,
    target: string | null = null,
    cls?: string,
    global?: PaintLists,
  ) => tokenHighlight(tok, tier, kw, hv, target, cls, global);

  it("off tier and non-content tokens get nothing", () => {
    expect(at("off", t({ l: "公園" }))).toBeNull();
    expect(at("learn", t({ c: false }))).toBeNull();
  });

  it("focus: keywords (pink), high-value (pink), and the i+1 target (orange) only", () => {
    expect(at("focus", t({ l: "公園" }))).toBe("kw");
    expect(at("focus", t({ l: "候補" }))).toBe("hl-hv");
    expect(at("focus", t({ l: "新語" }), "新語", "i_plus_1")).toBe("hl-target");
    expect(at("focus", t({ l: "新語" }))).toBeNull(); // plain unknown waits for learn
    expect(at("focus", t({ l: "復習" }), "復習", "reinforcement")).toBeNull();
  });

  it("i+1 target outranks its own candidate row so the underline shows", () => {
    expect(at("focus", t({ l: "候補" }), "候補", "i_plus_1")).toBe("hl-target");
  });

  it("learn: + every unknown in orange; a reinforcement target is just unknown", () => {
    expect(at("learn", t({ l: "新語" }))).toBe("hl-unk");
    expect(at("learn", t({ l: "復習" }), "復習", "reinforcement")).toBe("hl-unk");
    expect(at("learn", t({ l: "既知", k: true, f: 500 }))).toBeNull(); // known stays silent
  });

  it("the global lists paint at every tier but off and outrank the episode's hues", () => {
    const q = lists({ confirm: new Set(["既知", "候補", "公園"]) });
    expect(at("off", t({ l: "既知", k: true }), null, undefined, q)).toBeNull();
    expect(at("focus", t({ l: "既知", k: true, f: 500 }), null, undefined, q)).toBe("hl-know");
    expect(at("learn", t({ l: "既知", k: true }), null, undefined, q)).toBe("hl-know");
    // blue beats the candidate, the curated keyword, and the i+1 target: it
    // is a fact about the user, not this episode
    expect(at("focus", t({ l: "候補" }), null, undefined, q)).toBe("hl-know");
    expect(at("focus", t({ l: "公園" }), null, undefined, q)).toBe("hl-know");
    expect(at("focus", t({ l: "候補" }), "候補", "i_plus_1", q)).toBe("hl-know");
  });

  it("blue › purple › green among the lists; purple and green beat pink/orange", () => {
    const g = lists({
      confirm: new Set(["a"]),
      interest: new Set(["a", "b", "候補"]),
      shouldKnow: new Set(["b", "c", "公園"]),
    });
    expect(at("focus", t({ l: "a" }), null, undefined, g)).toBe("hl-know");
    expect(at("focus", t({ l: "b" }), null, undefined, g)).toBe("hl-int");
    expect(at("focus", t({ l: "c" }), null, undefined, g)).toBe("hl-sk");
    expect(at("focus", t({ l: "候補" }), null, undefined, g)).toBe("hl-int"); // over hl-hv
    expect(at("focus", t({ l: "公園" }), null, undefined, g)).toBe("hl-sk"); // over kw
    expect(at("learn", t({ l: "c" }), null, undefined, g)).toBe("hl-sk"); // over hl-unk
  });
});

describe("resume position", () => {
  it("round-trips and clears", () => {
    expect(getPosition("yt_x")).toBeNull();
    savePosition("yt_x", 123.4);
    expect(getPosition("yt_x")).toBeCloseTo(123.4);
    clearPosition("yt_x");
    expect(getPosition("yt_x")).toBeNull();
  });
});

describe("playerView subtitle overlay", () => {
  const EP = "yt_playertest";
  const TRANSCRIPT = {
    episode_id: EP,
    candidates: ["公園"],
    sentences: [
      {
        idx: 0,
        start: 0,
        end: 2,
        cls: "comprehensible",
        tokens: [
          { s: "犬", l: "犬", r: "いぬ", c: true, k: true, f: 40 },
          { s: "が", c: false },
        ],
        grammar: [
          { pattern: "〜てしまう", note: "行っちゃった = 行く+てしまう" },
          { pattern: "ら抜き言葉", note: "見られる→見れる", proposed: true },
        ],
        phrases: [{ canonical: "気を付ける", surface: "気を付けて" }],
      },
      {
        idx: 1,
        start: 2,
        end: 4,
        cls: "i_plus_1",
        tokens: [{ s: "公園", l: "公園", r: "こうえん", c: true, k: false, f: 120 }],
      },
    ],
  };

  const DEFS = {
    犬: [{ k: ["犬"], r: ["いぬ"], s: [{ pos: ["noun"], g: ["dog"] }] }],
  };

  async function mount(
    transcript: unknown = TRANSCRIPT,
  ): Promise<{ root: HTMLElement; video: HTMLVideoElement }> {
    saveSettings({ serverUrl: "http://pc.ts.net:8321", token: "tok" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/transcript/"))
          return new Response(JSON.stringify(transcript), { status: 200 });
        if (String(url).includes("/definitions/"))
          return new Response(JSON.stringify(DEFS), { status: 200 });
        return new Response("nope", { status: 404 });
      }),
    );
    const root = playerView(EP);
    document.body.appendChild(root);
    await new Promise((r) => setTimeout(r, 0)); // let the cue/defs fetches settle
    return { root, video: root.querySelector("video")! };
  }

  it("tapping any word opens the dictionary popup; marks cycle inside it", async () => {
    const { root, video } = await mount();
    video.dispatchEvent(new Event("timeupdate")); // currentTime 0 → first cue
    const w = root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma]")!;
    expect(w).not.toBeNull();
    expect(w.dataset.lemma).toBe("犬");
    // particle rendered as plain text, not a tap target
    expect(root.querySelectorAll(".subs-overlay .w").length).toBe(1);

    w.click();
    const pop = root.querySelector<HTMLElement>(".gloss-pop")!;
    expect(pop.style.display).not.toBe("none");
    expect(pop.querySelector(".gp-sense")!.textContent).toContain("dog");
    expect(getTaps(EP)["犬"]).toBeUndefined(); // lookup is not a mark

    const mark = pop.querySelector<HTMLButtonElement>(".gp-mark")!;
    mark.click();
    expect(getTaps(EP)["犬"]).toBe("k");
    expect(w.classList.contains("tap-k")).toBe(true);
    mark.click();
    expect(getTaps(EP)["犬"]).toBe("h");
    root.remove();
  });

  it("paints the transcript's think-you-know words blue in the overlay", async () => {
    // the ledger thinks 犬 is known and wants it confirmed — the hue says so
    // even though the line is otherwise unremarkable at the default tier
    const { root, video } = await mount({ ...TRANSCRIPT, confirm: ["犬"] });
    video.dispatchEvent(new Event("timeupdate")); // first cue — carries 犬
    const w = root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma]")!;
    expect(w.dataset.lemma).toBe("犬");
    expect(w.classList.contains("hl-know")).toBe(true);
    root.remove();
  });

  it("popup shows the line's unplaced grammar notes and phrases on any word tap", async () => {
    // only grammar the matcher gave NO span rides along under a word — a
    // curate note or a proposal has no token to tap, so the foot is its only
    // home; placed units (particles etc.) are reached by tapping them
    // (gloss-popup.test.ts "grammar layer")
    const { root, video } = await mount();
    video.dispatchEvent(new Event("timeupdate")); // first cue — the annotated line
    root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma]")!.click();
    const pop = root.querySelector<HTMLElement>(".gloss-pop")!;
    const notes = [...pop.querySelectorAll(".gp-line-note")].map((n) => n.textContent);
    expect(notes).toEqual([
      "grammar〜てしまう — 行っちゃった = 行く+てしまうmark", // unplaced: a line note with its own mark
      "grammar?ら抜き言葉 — 見られる→見れる", // proposed pattern: nothing to mark yet
      "phrase気を付ける — here: 気を付けてmark", // + its own mark button
    ]);

    // the un-annotated line shows none
    Object.defineProperty(video, "currentTime", { value: 2.5, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma='公園']")!.click();
    expect(pop.querySelectorAll(".gp-line-note").length).toBe(0);
    root.remove();
  });

  it("a detected grammar unit paints its span from the pattern's state and opens a grammar layer", async () => {
    // GRAMMAR.md — token-anchored units: the てしまっ of 食べてしまった is one
    // unit keyed 〜てしまう, painted blue when the pattern sits in the
    // think-you-know queue (whatever 食べる is painted), marked as its own item
    const doc = {
      episode_id: EP,
      candidates: [],
      grammar_points: { "〜てしまう": { gloss: "end up doing", level: 4 } },
      sentences: [{
        idx: 0, start: 0, end: 2, cls: "comprehensible",
        tokens: [
          { s: "食べ", l: "食べる", r: "たべ", c: true, k: true },
          { s: "て", l: "て", r: "て", c: false, k: true },
          { s: "しまっ", l: "しまう", r: "しまっ", c: false, k: true },
          { s: "た", l: "た", r: "た", c: false, k: true },
        ],
        grammar: [{ pattern: "〜てしまう", start: 1, end: 3, status: "unknown" }],
      }],
    };
    const paint = {
      episode_id: EP, known: [], confirm: [], interest: [], grammar_confirm: ["〜てしまう"],
      grammar_known: [], grammar_interest: [], grammar_unknown: [], at: "2026-09-08T00:00:00Z",
    };
    saveSettings({ serverUrl: "http://pc.ts.net:8321", token: "tok" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/transcript/"))
          return new Response(JSON.stringify(doc), { status: 200 });
        if (String(url).includes("/paint"))
          return new Response(JSON.stringify(paint), { status: 200 });
        return new Response("{}", { status: 200 });
      }),
    );
    const root = playerView(EP);
    document.body.appendChild(root);
    await new Promise((r) => setTimeout(r, 0));
    const video = root.querySelector("video")!;
    video.dispatchEvent(new Event("timeupdate"));
    await vi.waitFor(() => {
      const spans = [...root.querySelectorAll<HTMLElement>(".subs-overlay .w[data-lemma]")];
      expect(spans.map((w) => w.dataset.lemma)).toEqual(["食べる", "て", "しまう", "た"]);
      // the unit's two tokens paint blue with the grammar underline; the verb doesn't
      expect(spans[1].classList.contains("hl-know")).toBe(true);
      expect(spans[1].classList.contains("gr")).toBe(true);
      expect(spans[2].dataset.grammar).toBe("〜てしまう");
      expect(spans[0].classList.contains("gr")).toBe(false);
      expect(spans[3].classList.contains("gr")).toBe(false);
    });
    // tapping inside the unit: grammar layer first, then the word layer
    root.querySelectorAll<HTMLElement>(".subs-overlay .w[data-lemma]")[2].click();
    const pop = root.querySelector<HTMLElement>(".gloss-pop")!;
    const layer = pop.querySelector<HTMLElement>(".gp-grammar")!;
    expect(layer.dataset.grammar).toBe("〜てしまう");
    expect(layer.querySelector(".gp-level")!.textContent).toBe("N4");
    expect(layer.querySelector(".gp-gloss")!.textContent).toBe("end up doing");
    expect(layer.querySelector(".gp-inflect")!.textContent).toBe("てしまっ ＝ 〜てしまう");
    expect(pop.querySelector(".gp-word .gp-tag")!.textContent).toBe("word");
    // its mark is the pattern's own — never the word's
    layer.querySelector<HTMLButtonElement>(".gp-mark")!.click();
    expect(getTaps(EP)["g:〜てしまう"]).toBe("k");
    expect(getTaps(EP)["しまう"]).toBeUndefined();
    await vi.waitFor(() => {
      const spans = [...root.querySelectorAll<HTMLElement>(".subs-overlay .w[data-lemma]")];
      expect(spans[1].classList.contains("tap-k")).toBe(true);
      expect(spans[1].classList.contains("hl-know")).toBe(false); // ✓ → known → no hue
    });
    root.remove();
  });

  it("the seek bar follows playback again after a press that changes nothing", async () => {
    const { root, video } = await mount();
    const scrub = root.querySelector<HTMLInputElement>('input[type="range"]')!;
    scrub.max = "100";
    scrub.value = "5";
    const at = (t: number) => {
      Object.defineProperty(video, "currentTime", { value: t, configurable: true });
      video.dispatchEvent(new Event("timeupdate"));
    };
    // held: the bar stays under the finger
    scrub.dispatchEvent(new Event("pointerdown"));
    at(10);
    expect(scrub.value).toBe("5");
    // released on the spot (no `change`), or taken over by a scroll
    for (const [end, t] of [["pointerup", 20], ["pointercancel", 30]] as const) {
      scrub.dispatchEvent(new Event("pointerdown"));
      scrub.dispatchEvent(new Event(end));
      at(t);
      expect(scrub.value).toBe(String(t));
    }
    root.remove();
  });

  it("clears the overlay in gaps between cues", async () => {
    const { root, video } = await mount();
    video.dispatchEvent(new Event("timeupdate"));
    expect(root.querySelector(".subs-overlay")!.textContent).not.toBe("");
    Object.defineProperty(video, "currentTime", { value: 99, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    expect(root.querySelector(".subs-overlay")!.textContent).toBe("");
    root.remove();
  });

  it("kw mode hides ordinary lines, shows keyword lines with orange highlight", async () => {
    localStorage.setItem("fp.sub.mode", "kw");
    cachePrep({ ...PREP, episode: { id: EP, title: "テスト" } });
    const { root, video } = await mount();
    video.dispatchEvent(new Event("timeupdate")); // t=0: 犬 line — no trigger
    expect(root.querySelector(".subs-overlay")!.textContent).toBe("");
    Object.defineProperty(video, "currentTime", { value: 2.5, configurable: true });
    video.dispatchEvent(new Event("timeupdate")); // 公園 line — keyword
    const w = root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma='公園']")!;
    expect(w).not.toBeNull();
    expect(w.classList.contains("kw")).toBe(true);
    root.remove();
  });

  it("off mode shows nothing at all", async () => {
    localStorage.setItem("fp.sub.mode", "off");
    const { root, video } = await mount();
    video.dispatchEvent(new Event("timeupdate"));
    expect(root.querySelector(".subs-overlay")!.textContent).toBe("");
    root.remove();
  });

  it("cc and あ change only the video in hand; the next opens on the defaults", async () => {
    localStorage.setItem("fp.sub.ruby", "off");
    const btn = (r: HTMLElement, re: RegExp) =>
      [...r.querySelectorAll<HTMLButtonElement>("button.pv")].find((b) => re.test(b.textContent ?? ""))!;
    let { root } = await mount();
    expect(root.classList.contains("no-ruby")).toBe(true);
    expect(btn(root, /^あ$/).classList.contains("on")).toBe(false);
    expect(btn(root, /^cc/).textContent).toBe("cc");
    btn(root, /^あ$/).click();
    btn(root, /^cc/).click();
    expect(root.classList.contains("no-ruby")).toBe(false);
    expect(btn(root, /^cc/).textContent).toBe("cc:kw");
    root.remove();
    ({ root } = await mount());
    expect(root.classList.contains("no-ruby")).toBe(true);
    expect(btn(root, /^cc/).textContent).toBe("cc");
    expect(localStorage.getItem("fp.sub.mode")).toBeNull();
    root.remove();
  });

  it("badges i+1 lines and underlines the target word", async () => {
    const { root, video } = await mount();
    Object.defineProperty(video, "currentTime", { value: 2.5, configurable: true });
    video.dispatchEvent(new Event("timeupdate")); // 公園 line — i+1, candidate
    expect(root.querySelector(".subs-overlay .iplus-badge")!.textContent).toBe("+1");
    const w = root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma='公園']")!;
    expect(w.classList.contains("hl-target")).toBe(true); // target beats hl-hv
    root.remove();
  });

  it("tier off strips all highlighting and the badge; known words stay silent", async () => {
    setSubTier("off");
    const { root, video } = await mount();
    Object.defineProperty(video, "currentTime", { value: 2.5, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    expect(root.querySelector(".subs-overlay .iplus-badge")).toBeNull();
    const w = root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma='公園']")!;
    expect(w.className).toBe("w unk"); // tokenSpan's classes only — no hl-*
    root.remove();
  });

  it("a phrase span paints as one word in the phrase's state, over its known tokens", async () => {
    // 犬が is a tracked phrase the user doesn't know; 犬 itself is known
    const doc = JSON.parse(JSON.stringify(TRANSCRIPT));
    doc.sentences[0].tokens[1] = { s: "が", l: "が", c: false };
    doc.sentences[0].phrases = [
      { canonical: "犬が", surface: "犬が", start: 0, end: 2, status: "unknown" },
    ];
    const { root, video } = await mount(doc);
    video.dispatchEvent(new Event("timeupdate"));
    const dog = root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma='犬']")!;
    expect(dog.classList.contains("hl-unk")).toBe(true); // the phrase's state, not 犬's
    expect(dog.dataset.phrase).toBe("犬が");
    // marking the PHRASE known clears it — the same look as a known word
    cycleTap(EP, phraseTapKey("犬が"));
    dog.click(); // popup + repaint path
    root.querySelector<HTMLElement>(".gp-phrase .gp-mark")!.click(); // ✓ → ★
    root.querySelector<HTMLElement>(".gp-phrase .gp-mark")!.click(); // ★ → ✗
    expect(dog.classList.contains("hl-unk")).toBe(true); // ✗ on the phrase: unknown as a unit
    expect(dog.classList.contains("tap-u")).toBe(true);
    root.querySelector<HTMLElement>(".gp-phrase .gp-mark")!.click(); // ✗ → clear
    root.querySelector<HTMLElement>(".gp-phrase .gp-mark")!.click(); // → ✓
    expect(dog.classList.contains("hl-unk")).toBe(false);
    expect(dog.classList.contains("tap-u")).toBe(false);
    expect(dog.classList.contains("tap-k")).toBe(true);
    expect(getTaps(EP)["犬"]).toBeUndefined(); // the word was never marked
    root.remove();
  });

  it("a ★ from another episode paints purple here, offline, before any sync", async () => {
    // the word was starred while watching a different show (tap store only —
    // nothing has reached the server); this show's sidecar and paint state
    // know nothing about it
    cycleTap("other-ep", "犬");
    cycleTap("other-ep", "犬"); // → h
    const { root, video } = await mount();
    video.dispatchEvent(new Event("timeupdate")); // 犬 line
    const dog = root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma='犬']")!;
    expect(dog.classList.contains("hl-int")).toBe(true);
    expect(dog.classList.contains("tap-h")).toBe(true);
    expect(getTaps(EP)["犬"]).toBeUndefined(); // still no local mark in THIS episode
    // the popup reads it as interest too, so the next tap is ✓
    dog.click();
    const mark = root.querySelector<HTMLButtonElement>(".gp-mark")!;
    expect(mark.textContent).toBe("interest ★");
    mark.click();
    expect(getTaps(EP)["犬"]).toBe("k");
    expect(dog.classList.contains("tap-h")).toBe(false);
    expect(dog.classList.contains("tap-k")).toBe(true);
    root.remove();
  });

  it("paints the sidecar's should-know words green; a local ★ turns them purple", async () => {
    const { root, video } = await mount({ ...TRANSCRIPT, should_know: ["犬"] });
    video.dispatchEvent(new Event("timeupdate"));
    const dog = root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma='犬']")!;
    expect(dog.classList.contains("hl-sk")).toBe(true);
    cycleTap(EP, "犬");
    cycleTap(EP, "犬"); // → h
    Object.defineProperty(video, "currentTime", { value: 2.5, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    Object.defineProperty(video, "currentTime", { value: 0.5, configurable: true });
    video.dispatchEvent(new Event("timeupdate")); // back on the 犬 line — repainted
    const dog2 = root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma='犬']")!;
    expect(dog2.classList.contains("hl-sk")).toBe(false);
    expect(dog2.classList.contains("hl-int")).toBe(true);
    root.remove();
  });

  it("Aa panel toggles, steps size/rise onto stage CSS vars, switches tier", async () => {
    const { root, video } = await mount();
    const stage = root.querySelector<HTMLElement>(".player-stage")!;
    expect(stage.style.getPropertyValue("--sub-scale")).toBe("1");
    expect(stage.style.getPropertyValue("--sub-rise")).toBe("0%");

    const subBtn = [...root.querySelectorAll<HTMLButtonElement>("button.pv")].find(
      (b) => b.textContent === "Aa",
    )!;
    const panel = root.querySelector<HTMLElement>(".sub-panel")!;
    expect(panel.style.display).toBe("none");
    subBtn.click();
    expect(panel.style.display).toBe("");

    const btns = [...panel.querySelectorAll<HTMLButtonElement>("button")];
    btns.find((b) => b.textContent === "A+")!.click();
    expect(stage.style.getPropertyValue("--sub-scale")).toBe("1.15");
    expect(getSubSize()).toBe(1.15);
    btns.find((b) => b.textContent === "▲")!.click();
    btns.find((b) => b.textContent === "▲")!.click();
    expect(stage.style.getPropertyValue("--sub-rise")).toBe("10%");
    expect(getSubRise()).toBe(2);

    // tier buttons repaint the current cue
    Object.defineProperty(video, "currentTime", { value: 2.5, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    expect(root.querySelector(".subs-overlay .hl-target")).not.toBeNull();
    btns.find((b) => b.textContent === "off")!.click();
    expect(getSubTier()).toBe("off");
    expect(root.querySelector(".subs-overlay .hl-target")).toBeNull();
    root.remove();
  });

  it("rolls a long cue through a 2-line window instead of painting it whole", async () => {
    // one 12s sentence of 9 ten-glyph words (90 ems) — at least 3 lines at any
    // plausible budget, so the overlay must window it rather than dump it
    const LONG = {
      episode_id: EP,
      candidates: [],
      sentences: [
        {
          idx: 0,
          start: 0,
          end: 12,
          cls: "comprehensible",
          tokens: Array.from({ length: 9 }, (_, i) => ({
            s: "あいうえおかきくけこ",
            l: `w${i}`,
            c: true,
            k: true,
          })),
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/transcript/")
          ? new Response(JSON.stringify(LONG), { status: 200 })
          : new Response("nope", { status: 404 }),
      ),
    );
    saveSettings({ serverUrl: "http://pc.ts.net:8321", token: "tok" });
    const root = playerView(EP);
    document.body.appendChild(root);
    await new Promise((r) => setTimeout(r, 0));
    const video = root.querySelector("video")!;
    const overlay = root.querySelector(".subs-overlay")!;

    Object.defineProperty(video, "currentTime", { value: 0.1, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    expect(overlay.querySelectorAll(".sub-line").length).toBe(1); // opening line alone
    expect(overlay.querySelector(".w[data-lemma='w0']")).not.toBeNull();
    expect(overlay.querySelector(".w[data-lemma='w8']")).toBeNull(); // tail not shown yet

    Object.defineProperty(video, "currentTime", { value: 11.9, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    const lines = overlay.querySelectorAll(".sub-line");
    expect(lines.length).toBe(2); // window: previous + current, never more
    expect(lines[0].classList.contains("prev")).toBe(true);
    expect(lines[1].querySelector(".w[data-lemma='w8']")).not.toBeNull();
    expect(overlay.querySelector(".w[data-lemma='w0']")).toBeNull(); // rolled out
    root.remove();
  });

  it("paces the roll-up on ASR-aligned token times when present", async () => {
    // 12s cue, but the speech is lopsided: first word at 0s, everything else
    // crammed at 11s (a long mid-sentence pause). Proportional pacing would
    // have rolled past line 0 by t=5; real times must hold it.
    const TIMED = {
      episode_id: EP,
      candidates: [],
      sentences: [
        {
          idx: 0,
          start: 0,
          end: 12,
          cls: "comprehensible",
          tokens: Array.from({ length: 9 }, (_, i) => ({
            s: "あいうえおかきくけこ",
            l: `w${i}`,
            c: true,
            k: true,
            t: i === 0 ? 0 : 11 + i * 0.01,
          })),
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/transcript/")
          ? new Response(JSON.stringify(TIMED), { status: 200 })
          : new Response("nope", { status: 404 }),
      ),
    );
    saveSettings({ serverUrl: "http://pc.ts.net:8321", token: "tok" });
    const root = playerView(EP);
    document.body.appendChild(root);
    await new Promise((r) => setTimeout(r, 0));
    const video = root.querySelector("video")!;
    const overlay = root.querySelector(".subs-overlay")!;

    Object.defineProperty(video, "currentTime", { value: 5, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    expect(overlay.querySelectorAll(".sub-line").length).toBe(1); // still line 0
    expect(overlay.querySelector(".w[data-lemma='w0']")).not.toBeNull();

    Object.defineProperty(video, "currentTime", { value: 11.5, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    const lines = overlay.querySelectorAll(".sub-line");
    expect(lines.length).toBe(2);
    expect(lines[1].querySelector(".w[data-lemma='w8']")).not.toBeNull();
    root.remove();
  });

  it("tapping a keyword opens its gloss + note instead of cycling a mark", async () => {
    cachePrep({ ...PREP, episode: { id: EP, title: "テスト" } });
    const { root, video } = await mount();
    Object.defineProperty(video, "currentTime", { value: 2.5, configurable: true });
    video.dispatchEvent(new Event("timeupdate"));
    root.querySelector<HTMLElement>(".subs-overlay .w[data-lemma='公園']")!.click();
    const pop = root.querySelector<HTMLElement>(".gloss-pop")!;
    expect(pop.style.display).not.toBe("none");
    expect(pop.querySelector(".gp-gloss")!.textContent).toBe("park");
    expect(pop.querySelector(".gp-note")!.textContent).toContain("公園へ行く");
    expect(pop.querySelector(".gp-why")!.textContent).toContain("散歩");
    expect(getTaps(EP)["公園"]).toBeUndefined(); // popup, not a mark cycle

    // marking happens through the popup's button
    const mark = pop.querySelector<HTMLButtonElement>(".gp-mark")!;
    mark.click();
    expect(getTaps(EP)["公園"]).toBe("k");
    mark.click();
    expect(getTaps(EP)["公園"]).toBe("h");
    root.remove();
  });
});

// --- under the video: synopsis · rating · delete / passive / mint cards ------
// The prep page is gone (2026-09-10); the player carries the episode's
// close-out. No "mark watched" — the server flips watched from play time.
describe("player under-video actions", () => {
  const EP = "yt_undertest";
  const DOC = {
    episode: { id: EP, title: "テスト" },
    stats: { token_comprehensibility: 0.9, total_sentences: 1, i_plus_1: 0, reinforcement: 0 },
    curate: { synopsis: "犬が公園へ行く話。", synopsis_segs: [["犬", "いぬ"], ["が公園へ行く話。", null]] },
    glossary: [{ lemma: "公園", gloss: "park" }],
    iplus1: [],
    reinforcement: [],
    sentences_by_idx: {},
  } as unknown as PrepDoc;
  const JOB = (state: Job["state"]): Job => ({
    episode_id: EP, source: "https://youtu.be/undertest", title: "テスト", state,
    rating: 4, tags: ["fascinating"],
  });

  const tick = () => new Promise((r) => setTimeout(r, 0));

  /** Mount with a recording fetch: `calls` collects method + path + body. */
  function mount(state: Job["state"], opts: { offline?: boolean } = {}) {
    saveSettings({ serverUrl: "http://pc.ts.net:8321", token: "tok" });
    cachePrep(DOC);
    cacheJobs([JOB(state)]);
    const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    let job = JOB(state);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if (opts.offline) throw new TypeError("Failed to fetch");
        const path = new URL(String(url)).pathname;
        const method = init.method ?? "GET";
        calls.push({ method, path, body: init.body ? JSON.parse(init.body as string) : undefined });
        if (method === "GET" && path === `/jobs/${EP}`)
          return new Response(JSON.stringify(job), { status: 200 });
        if (path === `/watched/${EP}`) {
          job = { ...job, state: "pushing" };
          const cards = (init.body && JSON.parse(init.body as string).cards) !== false
            ? { queued: 3 } : { queued: 0, note: "declined — cards skipped" };
          return new Response(JSON.stringify({ watched: true, cards }), { status: 200 });
        }
        if (path === `/jobs/${EP}/passive`) {
          job = { ...job, passive: true };
          return new Response(JSON.stringify(job), { status: 200 });
        }
        if (method === "DELETE" && path === `/jobs/${EP}`)
          return new Response(JSON.stringify({ deleted: EP, files_removed: 2 }), { status: 200 });
        return new Response("nope", { status: 404 });
      }),
    );
    const root = playerView(EP);
    document.body.appendChild(root);
    const btn = (label: string) =>
      [...root.querySelectorAll<HTMLButtonElement>(".player-under button")]
        .find((b) => b.textContent === label)!;
    return { root, calls, btn, status: () => root.querySelector(".player-under .bar-status")!.textContent };
  }

  it("shows the curated synopsis (ruby-annotated) under the video, then rating and the four actions", async () => {
    const { root } = mount("staged");
    await tick();
    const under = root.querySelector<HTMLElement>(".player-under")!;
    const syn = under.querySelector<HTMLElement>(".synopsis")!;
    expect(syn.hidden).toBe(false);
    expect(syn.textContent).toContain("公園へ行く話");
    expect(syn.querySelector("ruby rt")!.textContent).toBe("いぬ"); // synopsis_segs → furigana
    // order: synopsis · rating · actions
    const kids = [...under.children].map((c) => c.className.split(" ")[0]);
    expect(kids.slice(0, 3)).toEqual(["synopsis", "player-rating", "bar-row"]);
    // prefilled from the row: a stored 4 is a single thumbs-up
    expect(under.querySelector(".rating .thumb.up.on")!.textContent).toBe("👍");
    expect([...under.querySelectorAll(".bar-row button")].map((b) => b.textContent)).toEqual([
      "🗑 delete", "🎧 passive", "🃏 mint cards", "💬",
    ]);
    // nothing left of the prep page
    expect(root.querySelector("a[href^='#/prep']")).toBeNull();
    expect(root.textContent).not.toContain("Mark watched");
    root.remove();
  });

  it("mint cards posts the close-out with cards:true and reports the queued push", async () => {
    const { root, calls, btn, status } = mount("staged");
    await tick();
    btn("🃏 mint cards").click();
    await tick();
    const post = calls.find((c) => c.path === `/watched/${EP}`)!;
    expect(post.method).toBe("POST");
    expect(post.body).toEqual({ cards: true });
    expect(status()).toContain("minting 3 cards");
    expect(btn("🃏 mint cards").disabled).toBe(true);
    root.remove();
  });

  it("passive on an unwatched row marks watched without cards, then shelves it", async () => {
    const { root, calls, btn, status } = mount("staged");
    await tick();
    btn("🎧 passive").click();
    await tick();
    const writes = calls.filter((c) => c.method === "POST").map((c) => [c.path, c.body]);
    expect(writes).toEqual([
      [`/watched/${EP}`, { cards: false }],
      [`/jobs/${EP}/passive`, { passive: true }],
    ]);
    expect(status()).toContain("Listen tab");
    root.remove();
  });

  it("passive on an already-watched row only shelves — the close-out is not re-run", async () => {
    const { root, calls, btn } = mount("watched");
    await tick();
    btn("🎧 passive").click();
    await tick();
    const writes = calls.filter((c) => c.method === "POST").map((c) => c.path);
    expect(writes).toEqual([`/jobs/${EP}/passive`]);
    root.remove();
  });

  it("delete runs the queue's delete (local first, then POST /jobs/delete) and returns to the queue", async () => {
    const { root, calls, btn } = mount("staged");
    await tick();
    vi.stubGlobal("confirm", vi.fn(() => true));
    btn("🗑 delete").click();
    await tick();
    await tick();
    expect(location.hash).toBe("#/queue");
    // the server hears through the outbox (flushed straight away when online)
    await tick();
    expect(calls.some((c) => c.method === "POST" && c.path === "/jobs/delete")).toBe(true);
    root.remove();
  });

  it("offline: mint and passive land in the outbox in FIFO order", async () => {
    const { root, btn } = mount("staged", { offline: true });
    await tick();
    btn("🃏 mint cards").click();
    await tick();
    expect(pendingWatched(EP)).toEqual({ cards: true });
    btn("🎧 passive").click();
    await tick();
    expect(pendingPassive(EP)).toBe(true);
    root.remove();
  });
});

// The sitting has to reach the server while you're still on the episode —
// the bug was every row flipping to `watched` only with the first tap in the
// next one (2026-09-20).
describe("player → server handoff", () => {
  const EP = "yt_handoff";
  const tick = () => new Promise((r) => setTimeout(r, 0));

  /** Mount with a recording fetch and a fixed media length. */
  function mount(duration: number) {
    saveSettings({ serverUrl: "http://pc.ts.net:8321", token: "tok" });
    const posts: { path: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const path = new URL(String(url)).pathname;
        if ((init.method ?? "GET") === "POST")
          posts.push({ path, body: init.body ? JSON.parse(init.body as string) : {} });
        if (path === "/viewtime")
          return new Response(JSON.stringify({ id: "x", duplicate: false }), { status: 200 });
        return new Response("nope", { status: 404 });
      }),
    );
    const root = playerView(EP);
    document.body.appendChild(root);
    const video = root.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "duration", { value: duration, configurable: true });
    const sittings = () => posts.filter((p) => p.path === "/viewtime");
    return { root, video, sittings, posts };
  }

  /** Play from → to in 0.25 s timeupdate ticks. */
  const play = (video: HTMLVideoElement, from: number, to: number) => {
    for (let t = from; t <= to + 1e-9; t += 0.25) {
      video.currentTime = t;
      video.dispatchEvent(new Event("timeupdate"));
    }
  };

  it("posts the sitting the moment it crosses the finished bar", async () => {
    const { root, video, sittings } = mount(20); // 80 % = 16 s
    play(video, 0, 12);
    await tick();
    expect(sittings()).toEqual([]); // 60 % — the row isn't finished yet
    play(video, 12.25, 17);
    await tick();
    expect(sittings().length).toBe(1);
    expect(sittings()[0].body.episode_id).toBe(EP);
    expect(sittings()[0].body.secs).toBe(16);
    play(video, 17.25, 19); // the rest of the episode doesn't re-post
    await tick();
    expect(sittings().length).toBe(1);
    root.remove();
  });

  it("hands the sitting over on `ended`", async () => {
    const { root, video, sittings } = mount(600); // long episode, bar untouched
    play(video, 0, 10);
    await tick();
    expect(sittings()).toEqual([]);
    video.dispatchEvent(new Event("ended"));
    await tick();
    expect(sittings().length).toBe(1);
    expect(sittings()[0].body.secs).toBe(10);
    root.remove();
  });

  it("asks for the verdict on the end card; its thumbs drive the block under the video", async () => {
    const { root, video, posts } = mount(600);
    const card = root.querySelector<HTMLElement>(".upnext")!;
    expect(card.hidden).toBe(true);
    video.dispatchEvent(new Event("ended"));
    expect(card.hidden).toBe(false); // shown even with nothing up next
    const up = card.querySelector<HTMLButtonElement>(".thumb.up")!;
    const under = () => root.querySelector<HTMLElement>(".player-rating .thumb.up")!;
    up.click();
    expect(up.classList.contains("on")).toBe(true);
    expect(under().classList.contains("on")).toBe(true);
    up.click(); // 👍 → 👍👍, one verdict
    expect(up.textContent).toBe("👍👍");
    expect(under().textContent).toBe("👍👍");
    await new Promise((r) => setTimeout(r, 500)); // the widget's debounce
    const sent = posts.filter((p) => p.path.endsWith("/rating"));
    expect(sent.map((p) => p.body.rating)).toEqual([5]);
    root.remove();
  });
});
