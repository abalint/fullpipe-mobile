// The phone's clip set + the 👎: a sync keeps the set the server names and
// removes the rest, the phone's feed is what it holds unshown (dated
// fade-outs from their day on), another round is least-shown first, and a
// flagged clip is hidden at once and reported through the outbox.
// Run: npx vitest run

import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const server = new Set<string>(); // clip urls that exist

vi.mock("@capacitor/filesystem", () => ({
  Directory: { Data: "DATA" },
  Encoding: { UTF8: "utf8" },
  Filesystem: {
    downloadFile: vi.fn(async ({ url, path }: { url: string; path: string }) => {
      if (!server.has(url.split("?")[0])) throw new Error("404");
      files.set(path, "mp4");
    }),
    writeFile: vi.fn(async ({ path, data }: { path: string; data: string }) => void files.set(path, data)),
    readFile: vi.fn(async ({ path }: { path: string }) => {
      if (!files.has(path)) throw new Error("ENOENT");
      return { data: files.get(path)! };
    }),
    deleteFile: vi.fn(async ({ path }: { path: string }) => void files.delete(path)),
    mkdir: vi.fn(async () => {}),
    stat: vi.fn(async () => ({ size: 1 })),
  },
}));

import { api } from "./api";
import {
  clipFilePath,
  downloadClips,
  flagClip,
  flaggedClips,
  freshClips,
  freshCount,
  heldClips,
  localClips,
  noteClipShown,
  offlineFeed,
  offlineOrder,
  phoneFeed,
  setClipBudget,
} from "./clipstore";
import { getOutbox, saveSettings } from "./store";
import type { Clip, ClipFeed } from "./types";

const BASE = "http://pc:8000";
const clip = (ep: string, idx: number): Clip =>
  ({ id: `${ep}:${idx}`, episode_id: ep, sentence_idx: idx, start: 0, secs: 20, focus: "犬", why: "pick",
     pick: { lemma: "犬" }, sentences: [], defs: {} }) as Clip;
const feedOf = (clips: Clip[]): ClipFeed => ({
  clips, pool: clips.length, lists: { interest: [], confirm: [], should_know: [] }, at: "2026-11-30T07:00:00Z",
});
const serve = (...clips: Clip[]) => {
  server.clear();
  for (const c of clips) server.add(`${BASE}/clips/${c.episode_id}/${c.sentence_idx}.mp4`);
  vi.spyOn(api, "getClips").mockResolvedValue(feedOf(clips));
  vi.spyOn(api, "clipBundles").mockImplementation(async (ids) =>
    feedOf(clips.filter((c) => ids.includes(c.id)).map((c) => ({ ...c, title: "bundle" }))));
  return vi.spyOn(api, "syncClips").mockResolvedValue({
    ...feedOf([]),
    clips: clips.map(({ id, episode_id, sentence_idx, focus, why, due_at }) =>
      ({ id, episode_id, sentence_idx, focus, why, due_at })),
  });
};

const A = clip("yt_a", 1);
const B = clip("yt_b", 2);
const C = clip("yt_c", 3);

beforeEach(() => {
  localStorage.clear();
  files.clear();
  vi.restoreAllMocks();
  saveSettings({ serverUrl: BASE, token: "" });
});

describe("offline clips", () => {
  it("downloads the feed's clips once, and serves them without the server", async () => {
    serve(A, B);
    const seen: string[] = [];
    const r = await downloadClips((n, t) => seen.push(`${n}/${t}`));
    expect(r).toEqual({ have: 2, total: 2, fetched: 2, failed: 0 });
    expect(seen).toEqual(["1/2", "2/2"]);
    expect(files.has(clipFilePath(A)) && files.has(clipFilePath(B))).toBe(true);
    expect(localClips().count).toBe(2);
    // again: nothing is fetched twice
    expect((await downloadClips()).fetched).toBe(0);
    const feed = await offlineFeed();
    expect(feed!.clips.map((c) => c.id)).toEqual([A.id, B.id]);
    expect(feed!.pool).toBe(2);
  });

  it("drops the files a new feed no longer carries", async () => {
    serve(A, B);
    await downloadClips();
    serve(B, C);
    const r = await downloadClips();
    expect(r.fetched).toBe(1);
    expect(files.has(clipFilePath(A))).toBe(false);
    expect((await offlineFeed())!.clips.map((c) => c.id)).toEqual([B.id, C.id]);
  });

  it("keeps what landed when a file fails", async () => {
    serve(A, B);
    server.delete(`${BASE}/clips/yt_b/2.mp4`);
    const r = await downloadClips();
    expect(r).toEqual({ have: 1, total: 2, fetched: 1, failed: 1 });
    expect((await offlineFeed())!.clips.map((c) => c.id)).toEqual([A.id]);
  });

  it("plays the least shown first", () => {
    const local = { [A.id]: "a", [B.id]: "b", [C.id]: "c" };
    expect(offlineOrder([A, B, C], local, new Set(), { [A.id]: 2, [B.id]: 1 }).map((c) => c.id))
      .toEqual([C.id, B.id, A.id]);
    expect(offlineOrder([A, B, C], { [A.id]: "a" }, new Set(), {}).map((c) => c.id)).toEqual([A.id]);
  });

  it("has nothing to offer before a download", async () => {
    expect(await offlineFeed()).toBeNull();
    expect(await phoneFeed()).toBeNull();
  });

  it("feeds from the phone until each clip has been shown", async () => {
    serve(A, B);
    await downloadClips();
    expect((await phoneFeed())!.clips.map((c) => c.id)).toEqual([A.id, B.id]);
    noteClipShown(A.id);
    expect((await phoneFeed())!.clips.map((c) => c.id)).toEqual([B.id]);
    expect(await freshCount()).toBe(1);
    noteClipShown(B.id);
    expect(await phoneFeed()).toBeNull(); // run out: the tab streams
    expect((await offlineFeed())!.clips).toHaveLength(2); // …or goes round again offline
  });

  it("tells the server what it holds unshown, and starts the new set unshown", async () => {
    serve(A, B, C);
    await downloadClips();
    noteClipShown(A.id);
    const sync = serve(B, C);
    await downloadClips();
    expect(sync).toHaveBeenCalledWith([B.id, C.id], 1000);
    expect(files.has(clipFilePath(A))).toBe(false); // shown, not named again: off the phone
    setClipBudget(50);
    await downloadClips();
    expect(sync).toHaveBeenLastCalledWith([B.id, C.id], 50);
  });

  it("holds a dated fade-out back until its day", () => {
    const local = { [A.id]: "a", [B.id]: "b", [C.id]: "c" };
    const now = Date.parse("2026-12-01T00:00:00Z");
    const soon = { ...B, why: "fade", due_at: "2026-12-02T00:00:00Z" } as Clip;
    const set = [A, soon, C];
    expect(heldClips(set, local, new Set(), {}).map((c) => c.id)).toEqual([A.id, B.id, C.id]);
    expect(freshClips(set, local, new Set(), {}, now).map((c) => c.id)).toEqual([A.id, C.id]);
    expect(freshClips(set, local, new Set(), {}, now + 2 * 86400e3).map((c) => c.id)).toEqual([A.id, B.id, C.id]);
    expect(offlineOrder(set, local, new Set(), {}, now).map((c) => c.id)).toEqual([A.id, C.id]);
    // one fade-out showing covers the word's other clip
    const f1 = { ...A, why: "fade", focus: "猫" } as Clip;
    const f2 = { ...C, why: "fade", focus: "猫" } as Clip;
    expect(freshClips([f1, B, f2], local, new Set(), { [A.id]: 1 }, now).map((c) => c.id)).toEqual([B.id]);
  });

  it("a budget of none clears the phone", async () => {
    serve(A, B);
    await downloadClips();
    setClipBudget(0);
    expect(await downloadClips()).toEqual({ have: 0, total: 0, fetched: 0, failed: 0 });
    expect(localClips().count).toBe(0);
    expect(files.has(clipFilePath(A))).toBe(false);
  });

  it("keeps each clip's bundle in its own file, and serves it under the set's reason", async () => {
    serve(A, { ...B, why: "fade", focus: "猫" } as Clip);
    await downloadClips();
    expect(JSON.parse(files.get("clips/feed.json")!).clips[0]).not.toHaveProperty("sentences");
    expect(files.has("clips/yt_a_1.json")).toBe(true);
    const got = (await phoneFeed())!.clips;
    expect(got.map((c) => [c.title, c.why, c.focus])).toEqual([["bundle", "pick", "犬"], ["bundle", "fade", "猫"]]);
    noteClipShown(A.id);
    serve(B);
    await downloadClips();
    expect(files.has("clips/yt_a_1.json")).toBe(false);
  });

  it("a clip whose bundle did not come is not on the phone", async () => {
    serve(A, B);
    vi.spyOn(api, "clipBundles").mockResolvedValue(feedOf([{ ...A, title: "bundle" } as Clip]));
    expect(await downloadClips()).toEqual({ have: 1, total: 2, fetched: 1, failed: 1 });
    expect((await phoneFeed())!.clips.map((c) => c.id)).toEqual([A.id]);
  });
});

describe("clip 👎", () => {
  it("hides the clip here at once and tells the server through the outbox", async () => {
    serve(A, B);
    await downloadClips();
    noteClipShown(A.id);
    flagClip(A);
    flagClip(A); // a second tap is not a second event
    expect(flaggedClips().has(A.id)).toBe(true);
    const events = getOutbox().filter((a) => a.kind === "event");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: { kind: "clip_flag", episode_id: "yt_a", clip: A.id } });
    await Promise.resolve();
    expect((await offlineFeed())!.clips.map((c) => c.id)).toEqual([B.id]);
    expect(files.has(clipFilePath(A))).toBe(false);
    // …and a later download does not bring it back
    await downloadClips();
    expect(files.has(clipFilePath(A))).toBe(false);
  });
});
