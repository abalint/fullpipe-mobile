import { beforeEach, describe, expect, it, vi } from "vitest";
import { GameMap } from "./game-map";
import type { Glyph } from "./game-map";
import type { GameText } from "./game-overlay";
import { startGameLayer } from "./game-overlay";
import { needsPull, shareSeen } from "./games";
import type { GameDoc } from "./games";
import { ReadRecorder } from "./manga";
import { finishedEpisodes } from "./series";
import { getLookups, getTaps, getViewLog } from "./store";
import type { Job, TranscriptDoc, ViewSegment } from "./types";

const EP = "game_g_d01";
// two messages on page 0 (the sentence runs on into the second), one on page 1
const doc: GameDoc = {
  episode_id: EP, slug: "g", day: 1, title: "D", series_title: "G", page_secs: 15, page_count: 2, built_at: "",
  pages: [
    { n: 0, messages: [
      { id: "m1", text: "犬が、", lead: 1, voice: null, ruby: [] },
      { id: "m2", text: "走る。猫だ。", lead: 0, voice: null, ruby: [] }],
      sents: [{ idx: 0, spans: [[0, 0, 3], [1, 0, 3]] }, { idx: 1, spans: [[1, 3, 3]] }] },
    { n: 1, messages: [{ id: "m3", text: "鳥。", lead: 0, voice: null, ruby: [] }], sents: [{ idx: 2, spans: [[0, 0, 2]] }] },
  ],
};
const w = (s: string, l?: string, k = 0) => ({ s, l, c: l ? 1 : 0, k });
const transcript = {
  episode_id: EP, curated: true, sentences: [
    { idx: 0, start: 0, end: 0.1, tokens: [w("犬", "犬", 1), w("が"), w("、"), w("走る", "走る"), w("。")] },
    { idx: 1, start: 0.1, end: 0.2, tokens: [w("猫", "猫"), w("だ"), w("。")] },
    { idx: 2, start: 15, end: 15.1, tokens: [w("鳥", "鳥"), w("。")] },
  ],
} as unknown as TranscriptDoc;

/** Characters of a message printed left to right on one line. */
const line = (msg: string, from: number, n: number, y: number, x0 = 0): Glyph[] =>
  Array.from({ length: n }, (_, i) => [msg, from + i, 1, x0 + i * 0.05, y, 0.05, 0.1] as Glyph);
const screen = (serial: number, glyphs: Glyph[]): GameText => ({ visible: true, serial, rect: [0.1, 0, 0.8, 1], glyphs });

describe("GameMap", () => {
  const map = new GameMap([{ ep: EP, doc, sentences: transcript.sentences }]);
  it("finds the word under a character, past the leading space and across messages", () => {
    expect(map.place("m1", 0)).toBeUndefined(); // the layout space
    expect(map.place("m1", 1)).toMatchObject({ si: 0, ti: 0, page: 0 });
    expect(map.place("m2", 1)).toMatchObject({ si: 0, ti: 3 });
    expect(map.place("m2", 3)).toMatchObject({ si: 1, ti: 0 });
    expect(map.place("other", 0)).toBeUndefined();
  });
  it("boxes a word broken over two lines twice", () => {
    const g = [...line("m2", 0, 1, 0.1), ...line("m2", 1, 1, 0.2)];
    expect(map.words(g).map((b) => [b.ti, b.y, b.glyphs])).toEqual([[3, 0.1, [0]], [3, 0.2, [1]]]);
  });
});

describe("the word layer", () => {
  let now = 0;
  const host = { ready: vi.fn(), colors: vi.fn(), words: vi.fn(), popup: vi.fn() };
  beforeEach(() => {
    localStorage.clear();
    document.body.textContent = "";
    Object.values(host).forEach((f) => f.mockClear());
    localStorage.setItem(`fp.game.${EP}`, JSON.stringify({
      slug: "g", title: "G — D", docUrl: "/doc", transcriptUrl: "/tr", curated: true, format: 99, at: "" }));
    vi.stubGlobal("fetch", async (u: string) => {
      if (u === "/doc" || u === "/tr")
        return { ok: true, json: async () => structuredClone(u === "/doc" ? doc : transcript) };
      throw new Error("offline");
    });
    now = Date.parse("2026-12-21T10:00:00");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.useFakeTimers({ now });
  });
  const wait = (s: number) => vi.setSystemTime((now += s * 1000));
  const start = () => startGameLayer(document.body, host);

  it("colours unknown words, leaves known ones to the game, and opens the shared popup", async () => {
    const api = await start();
    api.text(screen(7, [...line("m1", 1, 3, 0.7), ...line("m2", 0, 3, 0.7, 0.15)]));
    expect(host.colors).toHaveBeenLastCalledWith("7;0:1000000,1:1000000,2:1000000,3:ffa040,4:ffa040,5:1000000");
    const boxes = JSON.parse(host.words.mock.lastCall![0]) as number[][];
    expect(boxes.length).toBe(2); // 犬 and 走る: glue and punctuation stay the game's
    const [x0, y0, x1, y1] = boxes[1];
    api.tap((x0 + x1) / 2, (y0 + y1) / 2);
    expect(host.popup).toHaveBeenLastCalledWith(true);
    const pop = [...document.querySelectorAll<HTMLElement>(".gloss-pop")].find((p) => !p.hidden)!;
    expect(pop.textContent).toContain("走る");
    expect(pop.classList.contains("top")).toBe(true);
    pop.querySelector<HTMLButtonElement>(".gp-mark")!.click();
    expect(getTaps(EP)["走る"]).toBe("k");
    expect(host.colors.mock.lastCall![0]).toContain("3:1000000,4:1000000"); // now the game's own colour
    expect(JSON.stringify(getLookups(EP))).toContain('"game"');
    api.closePopup();
    expect(host.popup).toHaveBeenLastCalledWith(false);
  });

  it("records a sitting of exactly the lines that appeared", async () => {
    const api = await start();
    api.text(screen(1, [...line("m1", 1, 3, 0.7), ...line("m2", 0, 3, 0.7)]));
    wait(5);
    api.pause();
    let log = getViewLog();
    expect(log[0]).toMatchObject({ episode_id: EP, kind: "game", secs: 5, duration: 30, played: [[0, 0]] });
    api.resume();
    api.text(screen(2, line("m2", 0, 6, 0.7))); // the page's last sentence is up
    wait(4);
    api.text({ visible: false });
    api.text(screen(3, line("m3", 0, 2, 0.7)));
    wait(4);
    api.pause();
    log = getViewLog();
    expect(log[1].played).toEqual([[0, 29.9]]);
    expect(shareSeen(EP, log)).toBeCloseTo(1, 1);
    expect(finishedEpisodes([], log).has(EP)).toBe(true);
  });

  it("opened before the scripts are down: takes them up as they land", async () => {
    const rec = localStorage.getItem(`fp.game.${EP}`)!;
    localStorage.clear();
    const api = await start();
    api.text(screen(7, [...line("m1", 1, 3, 0.7), ...line("m2", 0, 3, 0.7, 0.15)]));
    expect(host.words).toHaveBeenLastCalledWith("[]");
    localStorage.setItem(`fp.game.${EP}`, rec);
    await vi.advanceTimersByTimeAsync(3100);
    expect(JSON.parse(host.words.mock.lastCall![0]).length).toBe(2);
    expect(host.colors.mock.lastCall![0]).toContain("3:ffa040");
  });

  it("a scene without a script leaves the game alone and the clock off", async () => {
    const api = await start();
    api.text(screen(1, line("zzz", 0, 4, 0.7)));
    wait(30);
    api.pause();
    expect(getViewLog()).toEqual([]);
    expect(host.words).toHaveBeenLastCalledWith("[]");
  });
});

describe("game rows", () => {
  it("long play of one page does not finish a day", () => {
    const seg = { id: "a", episode_id: EP, kind: "game", secs: 9000, duration: 150, played: [[0, 15]], reached: 15,
      title: "", day: "2026-12-21", start: "2026-12-21T10:00:00" } as ViewSegment;
    expect(shareSeen(EP, [seg])).toBeCloseTo(0.1);
    expect(finishedEpisodes([], [seg]).has(EP)).toBe(false);
  });
  it("pulls a day once, and again when it has been curated", () => {
    localStorage.clear();
    const job = { episode_id: EP, kind: "game", state: "prepared" } as Job;
    expect(needsPull(job)).toBe(true);
    localStorage.setItem(`fp.game.${EP}`, JSON.stringify({ curated: false, format: 99 }));
    expect(needsPull(job)).toBe(false);
    expect(needsPull({ ...job, state: "staged" })).toBe(true);
  });
  it("a reader's page still counts whole", () => {
    let t = 0;
    const r = new ReadRecorder({ episodeId: "manga_x", title: "", pageSecs: 30, pageCount: 2, now: () => new Date(t) });
    r.show(0); t += 5000; r.show(1); t += 5000;
    r.close();
    expect(getViewLog().find((s) => s.episode_id === "manga_x")).toMatchObject({ kind: "read", played: [[0, 60]] });
  });
});

describe("two pages, one outbox", () => {
  it("waits for the other page, then finds the item already sent", async () => {
    vi.useRealTimers();
    localStorage.clear();
    const { queueWatched, getOutbox, removeFromOutbox } = await import("./store");
    const { flushOutbox } = await import("./sync");
    queueWatched("manga_y", false);
    const sent = vi.fn();
    vi.stubGlobal("fetch", async () => (sent(), { ok: true, json: async () => ({}) }));
    Object.defineProperty(navigator, "locks", { configurable: true, value: {
      request: async (_n: string, _o: unknown, fn: () => unknown) => {
        getOutbox().forEach((a) => removeFromOutbox(a.id)); // the other page's turn
        return fn();
      } } });
    expect(await flushOutbox()).toMatchObject({ sent: 0, remaining: 0 });
    expect(sent).not.toHaveBeenCalled();
    delete (navigator as { locks?: unknown }).locks;
  });
});
