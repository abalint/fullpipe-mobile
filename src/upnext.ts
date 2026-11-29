// What plays next. One rule for everything the player plays (2026-11-29 —
// box sets and standalone videos used to differ: only series rolled on):
//   - a box-set episode → the next episode of the set (series.ts order);
//   - anything else → the next ready, unwatched video that is on the phone,
//     in the order the server's engagement model would try them (GET /upnext
//     — a randomised ranking, reshuffled daily), skipping what was skipped
//     this session. With no order cached it falls back to the list's own.
// The lists are never reordered or locked: this only decides what autoplay
// and the skip button roll on to.

import { api } from "./api";
import { finishedEpisodes, isDone, nextEpisode } from "./series";
import { getViewLog } from "./store";
import { getVideoRecord } from "./video";
import type { Job, UpNext } from "./types";

const KEY = "fp.upnext";
const SKIPPED_KEY = "fp.upnext.skipped"; // this session's skips — not offered again

export function getCachedUpNext(): UpNext | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as UpNext) : null;
  } catch {
    return null;
  }
}

/** Pull today's order; quiet on failure (offline keeps the last one). */
export async function refreshUpNext(): Promise<UpNext | null> {
  try {
    const up = await api.getUpNext();
    localStorage.setItem(KEY, JSON.stringify(up));
    return up;
  } catch {
    return getCachedUpNext();
  }
}

function skippedThisSession(): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(SKIPPED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

export function noteSkipped(ep: string): void {
  const s = skippedThisSession();
  s.add(ep);
  try {
    sessionStorage.setItem(SKIPPED_KEY, JSON.stringify([...s]));
  } catch {
    /* ignore */
  }
}

const READY = ["prepared", "curating", "staged", "reconciled"];

/** The video to roll on to after `episodeId`, or null when nothing is next. */
export function nextUp(jobs: Job[], episodeId: string): Job | null {
  const cur = jobs.find((j) => j.episode_id === episodeId);
  if (cur?.series) return nextEpisode(jobs, episodeId);
  const finished = finishedEpisodes(jobs, getViewLog());
  const skipped = skippedThisSession();
  const ok = (j: Job) =>
    j.episode_id !== episodeId &&
    j.kind !== "page" &&
    j.kind !== "manga" &&
    !j.series &&
    !j.light &&
    !j.passive &&
    READY.includes(j.state) &&
    !isDone(j, finished) &&
    !skipped.has(j.episode_id) &&
    !!getVideoRecord(j.episode_id); // autoplay cannot wait for a download
  const pool = jobs.filter(ok);
  if (!pool.length) return null;
  const order = getCachedUpNext()?.order ?? [];
  const rank = new Map(order.map((id, i) => [id, i]));
  return [...pool].sort(
    (a, b) => (rank.get(a.episode_id) ?? 1e9) - (rank.get(b.episode_id) ?? 1e9),
  )[0];
}
