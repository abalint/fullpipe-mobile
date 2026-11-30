// Clips on the phone: the offline copy of the Clips feed, and the 👎.
//
// "Download" pulls the server's next OFFLINE_CLIPS clips — the feed json as
// it would be served, plus each clip's mp4 — into app-internal storage
// (clips/feed.json, clips/<episode>_<idx>.mp4). With the server out of reach
// the Clips tab plays from that set, least shown first; a clip that is on the
// phone also plays from the file when the server IS reachable. Each download
// replaces the set: files the new feed no longer carries are removed.
//
// A 👎 takes a clip out of the rotation for good: it is hidden here at once
// (and its file removed), and a `clip_flag` behaviour event rides the outbox
// to the server (tools/clips.py — flagged), so it works offline too.

import { Capacitor } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { api } from "./api";
import { getSettings, newId, pushAction } from "./store";
import { readLocalJson } from "./video";
import type { Clip, ClipFeed } from "./types";

const DIR = "clips";
const FEED_PATH = `${DIR}/feed.json`;
const LOCAL_KEY = "fp.clips.local"; // {clip id: path of its mp4}
const FLAG_KEY = "fp.clips.flagged"; // [clip id…] thumbed down on this phone
const SHOWN_KEY = "fp.clips.shown"; // {clip id: showings since the last download}
const AT_KEY = "fp.clips.at"; // when the set was last downloaded
/** How many clips a download keeps on the phone (~1 MB each). */
export const OFFLINE_CLIPS = 100;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

const localIndex = () => readJson<Record<string, string>>(LOCAL_KEY, {});
const saveLocal = (m: Record<string, string>) => localStorage.setItem(LOCAL_KEY, JSON.stringify(m));
const shownCounts = () => readJson<Record<string, number>>(SHOWN_KEY, {});

export function clipFilePath(c: Pick<Clip, "episode_id" | "sentence_idx">): string {
  return `${DIR}/${c.episode_id}_${c.sentence_idx}.mp4`;
}

/** How many clips are on the phone, and when they were fetched. */
export function localClips(): { count: number; at: string | null } {
  return { count: Object.keys(localIndex()).length, at: localStorage.getItem(AT_KEY) };
}

/** The mp4 of every clip on the phone (paths in the app's data directory). */
export function localClipPaths(): string[] {
  return Object.values(localIndex());
}

// --- 👎 -----------------------------------------------------------------------

export function flaggedClips(): Set<string> {
  return new Set(readJson<string[]>(FLAG_KEY, []));
}

async function dropLocal(id: string): Promise<void> {
  const local = localIndex();
  const path = local[id];
  if (!path) return;
  delete local[id];
  saveLocal(local);
  try {
    await Filesystem.deleteFile({ path, directory: Directory.Data });
  } catch {
    /* already gone */
  }
}

/** Thumbs down: never show this clip again. Hidden here now; the server
    hears through the outbox. */
export function flagClip(c: Pick<Clip, "id" | "episode_id">): void {
  const s = flaggedClips();
  if (s.has(c.id)) return;
  s.add(c.id);
  // newest 1000 only — the server stops serving them once it has heard
  localStorage.setItem(FLAG_KEY, JSON.stringify([...s].slice(-1000)));
  pushAction({
    id: newId(),
    kind: "event",
    event: { id: newId(), kind: "clip_flag", episode_id: c.episode_id, at: new Date().toISOString(), clip: c.id },
  });
  void dropLocal(c.id);
}

// --- playing from the phone -----------------------------------------------------

/** A <video> src for the clip's file on the phone, or null when it isn't
    there (never on the web build — its files live in IndexedDB). */
export async function localClipSrc(c: Pick<Clip, "id">): Promise<string | null> {
  const path = localIndex()[c.id];
  if (!path || !Capacitor.isNativePlatform()) return null;
  try {
    await Filesystem.stat({ path, directory: Directory.Data });
    const { uri } = await Filesystem.getUri({ path, directory: Directory.Data });
    return Capacitor.convertFileSrc(uri);
  } catch {
    void dropLocal(c.id); // the index said so, the disk disagrees
    return null;
  }
}

export function noteClipShown(id: string): void {
  const n = shownCounts();
  n[id] = (n[id] ?? 0) + 1;
  localStorage.setItem(SHOWN_KEY, JSON.stringify(n));
}

/** The offline feed's next clips (pure, for the tests): what is on the
    phone and not thumbed down, least shown since the download first, the
    server's order otherwise. */
export function offlineOrder(
  clips: Clip[],
  local: Record<string, string>,
  flagged: ReadonlySet<string>,
  shown: Record<string, number>,
): Clip[] {
  return clips
    .filter((c) => local[c.id] && !flagged.has(c.id))
    .map((c, i) => ({ c, i }))
    .sort((a, b) => (shown[a.c.id] ?? 0) - (shown[b.c.id] ?? 0) || a.i - b.i)
    .map((x) => x.c);
}

/** The feed from the phone's own copy — null when nothing was downloaded. */
export async function offlineFeed(limit = 12): Promise<ClipFeed | null> {
  const feed = await readLocalJson<ClipFeed>(FEED_PATH);
  if (!feed?.clips?.length) return null;
  const all = offlineOrder(feed.clips, localIndex(), flaggedClips(), shownCounts());
  if (!all.length) return null;
  return { ...feed, clips: all.slice(0, limit), pool: all.length };
}

// --- download -------------------------------------------------------------------

export interface ClipDownloadResult {
  /** clips on the phone after the run / in the feed that was fetched */
  have: number;
  total: number;
  /** fetched by this run */
  fetched: number;
  failed: number;
}

let running: Promise<ClipDownloadResult> | null = null;

/** Fetch the server's next clips and every mp4 not on the phone yet. One
    run at a time (a second caller gets the run in flight). Throws when the
    feed itself can't be fetched. */
export function downloadClips(
  onProgress?: (have: number, total: number) => void,
): Promise<ClipDownloadResult> {
  running ??= run(onProgress).finally(() => (running = null));
  return running;
}

async function run(onProgress?: (have: number, total: number) => void): Promise<ClipDownloadResult> {
  const feed = await api.getClips(OFFLINE_CLIPS);
  const bad = flaggedClips();
  const clips = feed.clips.filter((c) => !bad.has(c.id));
  try {
    await Filesystem.mkdir({ path: DIR, directory: Directory.Data, recursive: true });
  } catch {
    /* already exists */
  }
  const { token } = getSettings();
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  let have = 0;
  let fetched = 0;
  let failed = 0;
  let streak = 0;
  for (const c of clips) {
    if (localIndex()[c.id]) {
      have++;
    } else if (streak < 3) {
      // three failures in a row: the server went away — keep what landed
      const path = clipFilePath(c);
      try {
        await Filesystem.downloadFile({
          url: api.clipVideoUrl(c),
          headers,
          path,
          directory: Directory.Data,
          recursive: true,
        });
        saveLocal({ ...localIndex(), [c.id]: path });
        have++;
        fetched++;
        streak = 0;
      } catch {
        failed++;
        streak++;
      }
    } else {
      failed++;
    }
    onProgress?.(have, clips.length);
  }
  await Filesystem.writeFile({
    path: FEED_PATH,
    directory: Directory.Data,
    encoding: Encoding.UTF8,
    data: JSON.stringify({ ...feed, clips }),
    recursive: true,
  });
  // the set is the feed just fetched: drop what it no longer carries
  const keep = new Set(clips.map((c) => c.id));
  for (const id of Object.keys(localIndex())) if (!keep.has(id)) await dropLocal(id);
  localStorage.removeItem(SHOWN_KEY);
  localStorage.setItem(AT_KEY, new Date().toISOString());
  return { have, total: clips.length, fetched, failed };
}
