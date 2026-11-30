// Offline clips + the 👎: the download keeps a set on the phone and prunes
// what the feed dropped, the offline feed serves least-shown first, and a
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
  localClips,
  noteClipShown,
  offlineFeed,
  offlineOrder,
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
