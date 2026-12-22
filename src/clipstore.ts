// Clips on the phone: the set the Clips feed plays first, and the 👎.
//
// The phone holds a rolling set of clips — the ones due next, up to a budget
// (Settings → Clips; ~1.5 MB a clip) — in app-internal storage: the set by
// name in clips/feed.json, and a clip's video and bundle (lines, tokens,
// definitions) in clips/<episode>_<idx>.{mp4,json}. The Clips tab plays from that
// set until every clip in it has been shown, and only then streams.
//
// The queue's "⬇ download all" syncs the set (POST /clips/sync, server
// tools/clips.py — sync): the phone says which clips it holds and has not
// shown, the server answers with the set it should hold — those, the
// fade-outs due now, the fade-outs coming due this week (dated: `due_at`,
// held back until then) and the feed's next clips. Files the answer names
// are fetched, every other file is removed: a clip leaves the phone once it
// has been shown, thumbed down or its word retired, and comes back when its
// next showing nears. There is no other download.
//
// A 👎 takes a clip out of the rotation for good: it is hidden here at once
// (and its file removed), and a `clip_flag` behaviour event rides the outbox
// to the server (tools/clips.py — flagged), so it works offline too.

import { Capacitor } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { api } from "./api";
import { getSettings, newId, pushAction } from "./store";
import { flushOutbox } from "./sync";
import { readLocalJson } from "./video";
import type { Clip, ClipFeed, ClipRef, ClipSet } from "./types";

const DIR = "clips";
const FEED_PATH = `${DIR}/feed.json`;
const LOCAL_KEY = "fp.clips.local"; // {clip id: path of its mp4}
const FLAG_KEY = "fp.clips.flagged"; // [clip id…] thumbed down on this phone
const SHOWN_KEY = "fp.clips.shown"; // {clip id: showings since the last download}
const AT_KEY = "fp.clips.at"; // when the set was last synced
const BUDGET_KEY = "fp.clips.budget";
/** How many clips the phone may hold (~1.5 MB each); 0 = none, stream only. */
export const CLIP_BUDGETS = [0, 50, 100, 200, 500, 1000];

export function getClipBudget(): number {
  const raw = localStorage.getItem(BUDGET_KEY);
  const n = Number(raw);
  return raw !== null && CLIP_BUDGETS.includes(n) ? n : 1000;
}

export function setClipBudget(n: number): void {
  localStorage.setItem(BUDGET_KEY, String(n));
}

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

const bundlePath = (mp4: string) => mp4.replace(/\.mp4$/, ".json");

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
  for (const p of [path, bundlePath(path)]) {
    try {
      await Filesystem.deleteFile({ path: p, directory: Directory.Data });
    } catch {
      /* already gone */
    }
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

const notYet = (c: ClipRef, now: number) => !!c.due_at && Date.parse(c.due_at) > now;

/** The clips on the phone still waiting for their showing (pure, for the
    tests), in the server's order: not thumbed down, not shown since they
    landed — and, for a fade-out, no other clip of its word shown either (one
    showing moves the word's whole schedule on). Dated clips whose day has
    not come are in here too; `freshClips` leaves them out. */
export function heldClips<T extends ClipRef>(
  clips: T[],
  local: Record<string, string>,
  flagged: ReadonlySet<string>,
  shown: Record<string, number>,
): T[] {
  const faded = new Set(clips.filter((c) => c.why === "fade" && shown[c.id]).map((c) => c.focus));
  return clips.filter(
    (c) => local[c.id] && !flagged.has(c.id) && !shown[c.id] && !(c.why === "fade" && faded.has(c.focus)),
  );
}

/** The held clips that can be shown now. */
export function freshClips<T extends ClipRef>(
  clips: T[],
  local: Record<string, string>,
  flagged: ReadonlySet<string>,
  shown: Record<string, number>,
  now = Date.now(),
): T[] {
  return heldClips(clips, local, flagged, shown).filter((c) => !notYet(c, now));
}

/** Another round of what is on the phone (pure, for the tests): everything
    not thumbed down whose day has come, least shown first, the server's
    order otherwise. */
export function offlineOrder<T extends ClipRef>(
  clips: T[],
  local: Record<string, string>,
  flagged: ReadonlySet<string>,
  shown: Record<string, number>,
  now = Date.now(),
): T[] {
  return clips
    .filter((c) => local[c.id] && !flagged.has(c.id) && !notYet(c, now))
    .map((c, i) => ({ c, i }))
    .sort((a, b) => (shown[a.c.id] ?? 0) - (shown[b.c.id] ?? 0) || a.i - b.i)
    .map((x) => x.c);
}

async function storedSet(): Promise<ClipSet | null> {
  const set = await readLocalJson<ClipSet>(FEED_PATH);
  return set?.clips?.length ? set : null;
}

/** The first `limit` of `refs` as feed clips: each one's bundle read from
    its file, under the set's word of why it is shown. (A set stored before
    2026-11-30 carried the bundles itself — those serve as they are.) */
async function bundlesOf(refs: ClipRef[], limit: number): Promise<Clip[]> {
  const local = localIndex();
  const out: Clip[] = [];
  for (const ref of refs) {
    if (out.length >= limit) break;
    const b = await readLocalJson<Clip>(bundlePath(local[ref.id]));
    if (b) out.push({ ...b, focus: ref.focus, why: ref.why, due_at: ref.due_at });
    else if ("sentences" in ref) out.push(ref as Clip);
  }
  return out;
}

async function feedOf(set: ClipSet, refs: ClipRef[], limit: number): Promise<ClipFeed | null> {
  const clips = await bundlesOf(refs, limit);
  return clips.length ? { ...set, clips, pool: refs.length } : null;
}

/** The feed from the phone: its next clips not shown yet (`pool` = how many
    such there are) — null when none is left. */
export async function phoneFeed(limit = 12): Promise<ClipFeed | null> {
  const set = await storedSet();
  if (!set) return null;
  return feedOf(set, freshClips(set.clips, localIndex(), flaggedClips(), shownCounts()), limit);
}

/** How many clips on the phone are waiting to be shown now. */
export async function freshCount(): Promise<number> {
  const set = await storedSet();
  return set ? freshClips(set.clips, localIndex(), flaggedClips(), shownCounts()).length : 0;
}

/** Another round of the phone's set, for when it has all been shown and the
    server is out of reach — null when nothing is on the phone. */
export async function offlineFeed(limit = 12): Promise<ClipFeed | null> {
  const set = await storedSet();
  if (!set) return null;
  return feedOf(set, offlineOrder(set.clips, localIndex(), flaggedClips(), shownCounts()), limit);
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

/** Sync the phone's set with the server: fetch the mp4 of every clip it
    should hold and lacks, remove the rest. One run at a time (a second
    caller gets the run in flight). Throws when the server can't be asked. */
export function downloadClips(
  onProgress?: (have: number, total: number) => void,
): Promise<ClipDownloadResult> {
  running ??= run(onProgress).finally(() => (running = null));
  return running;
}

async function clearSet(): Promise<void> {
  for (const id of Object.keys(localIndex())) await dropLocal(id);
  try {
    await Filesystem.deleteFile({ path: FEED_PATH, directory: Directory.Data });
  } catch {
    /* none */
  }
  localStorage.removeItem(SHOWN_KEY);
  localStorage.setItem(AT_KEY, new Date().toISOString());
}

async function run(onProgress?: (have: number, total: number) => void): Promise<ClipDownloadResult> {
  const budget = getClipBudget();
  if (!budget) {
    await clearSet();
    return { have: 0, total: 0, fetched: 0, failed: 0 };
  }
  await flushOutbox().catch(() => {}); // the server must know what was shown and marked
  const before = shownCounts();
  const stored = await storedSet();
  const held = stored ? heldClips(stored.clips, localIndex(), flaggedClips(), before).map((c) => c.id) : [];
  const set = await api.syncClips(held, budget);
  const bad = flaggedClips();
  const clips = set.clips.filter((c) => !bad.has(c.id));
  try {
    await Filesystem.mkdir({ path: DIR, directory: Directory.Data, recursive: true });
  } catch {
    /* already exists */
  }
  const write = (path: string, data: unknown) =>
    Filesystem.writeFile({
      path, directory: Directory.Data, encoding: Encoding.UTF8, data: JSON.stringify(data), recursive: true,
    });
  // a set from before 2026-11-30 carried its bundles: give each its file
  for (const c of stored?.clips ?? []) {
    const path = localIndex()[c.id];
    if (path && "sentences" in c) await write(bundlePath(path), c);
  }
  const { token } = getSettings();
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  let have = 0;
  let fetched = 0;
  let failed = 0;
  let streak = 0;
  // a clip is on the phone once its bundle and its video both landed; the
  // bundles come a page at a time, just ahead of their videos
  const PAGE = 40;
  for (let i = 0; i < clips.length; i += PAGE) {
    const page = clips.slice(i, i + PAGE);
    const lacking = page.filter((c) => !localIndex()[c.id]);
    const ready = new Set<string>();
    if (lacking.length && streak < 3) {
      try {
        const got = await api.clipBundles(lacking.map((c) => c.id));
        for (const b of got.clips) {
          await write(bundlePath(clipFilePath(b)), b);
          ready.add(b.id);
        }
      } catch {
        /* the page's clips count as failed below */
      }
    }
    for (const c of page) {
      if (localIndex()[c.id]) {
        have++;
      } else if (ready.has(c.id) && streak < 3) {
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
        if (!ready.has(c.id)) streak++;
      }
      onProgress?.(have, clips.length);
    }
  }
  await write(FEED_PATH, { ...set, clips });
  // the set is the feed just fetched: drop what it no longer carries
  const keep = new Set(clips.map((c) => c.id));
  for (const id of Object.keys(localIndex())) if (!keep.has(id)) await dropLocal(id);
  // the set starts over unshown — except what was shown while this ran
  const during: Record<string, number> = {};
  for (const [id, n] of Object.entries(shownCounts())) if (n > (before[id] ?? 0)) during[id] = n;
  localStorage.setItem(SHOWN_KEY, JSON.stringify(during));
  localStorage.setItem(AT_KEY, new Date().toISOString());
  return { have, total: clips.length, fetched, failed };
}
