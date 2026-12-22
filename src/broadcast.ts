// Broadcast: the box sets on the phone played like a TV channel (2026-11-30).
// The 📺 button on the Series page (On phone) starts it; from then on the
// roll-on (end card, ⏩, the audio service's playlist — upnext.ts) does not
// stay inside one show but takes turns: one episode of a series, then the
// next series' next episode, round and round, each show advancing in its own
// playlist order.
//   - Only what is on the phone airs. A show whose next unwatched episode is
//     not downloaded sits out (episodes are never aired out of order), as
//     does a finished one.
//   - The rotation is the Series list's own order (by title) and picks up
//     after the show that aired last, so pressing 📺 tomorrow carries on
//     round the dial instead of restarting at the top.
//   - It ends the moment an episode is picked from a list: opening a series
//     row (or its ▶ EPnn button) plays that one series the way it always has.
// Nothing here touches watched state — like every roll-on it only navigates.

import { groupSeries, isDone } from "./series";
import { getVideoRecord } from "./video";
import type { Job } from "./types";

const ON_KEY = "fp.broadcast.on";
const LAST_KEY = "fp.broadcast.last"; // slug of the series that aired last

export function broadcastOn(): boolean {
  try {
    return localStorage.getItem(ON_KEY) === "1";
  } catch {
    return false;
  }
}

export function setBroadcast(on: boolean): void {
  try {
    if (on) localStorage.setItem(ON_KEY, "1");
    else localStorage.removeItem(ON_KEY);
  } catch {
    /* ignore */
  }
}

export function lastAired(): string | null {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}

/** The player opened an episode of `slug` while broadcasting. */
export function noteAired(slug: string): void {
  try {
    localStorage.setItem(LAST_KEY, slug);
  } catch {
    /* ignore */
  }
}

type Has = (episodeId: string) => boolean;
const onPhone: Has = (id) => !!getVideoRecord(id);

/** What the channel airs, in order, up to `limit` episodes.
    `after.episodeId` — the episode playing now: the rotation continues with
    the show after its series, and its own series resumes past it (whether or
    not it was finished — ⏩ changes the channel, it does not replay).
    `after.slug` — no episode playing (the 📺 button): start with the show
    after this one in the rotation. */
export function broadcastChain(
  jobs: Job[],
  after: { episodeId?: string; slug?: string | null },
  finished?: ReadonlySet<string>,
  has: Has = onPhone,
  limit = 30,
): Job[] {
  const groups = groupSeries(jobs.filter((j) => j.kind !== "page" && j.kind !== "manga" && j.kind !== "game" && !j.light)).series;
  if (!groups.length) return [];
  const cur = after.episodeId ? jobs.find((j) => j.episode_id === after.episodeId) : undefined;
  const afterSlug = cur?.series ?? after.slug ?? null;
  const airable = (j: Job) => !isDone(j, finished) && !j.passive;
  // each show's cursor: the index of the next episode it would air
  const cursor = groups.map((g) => {
    const from = cur?.series === g.slug ? g.episodes.findIndex((j) => j.episode_id === cur.episode_id) + 1 : 0;
    return seek(g.episodes, from, airable);
  });
  const start = afterSlug ? groups.findIndex((g) => g.slug === afterSlug) + 1 : 0; // unknown slug → 0
  const chain: Job[] = [];
  for (let idle = 0, i = start; chain.length < limit && idle < groups.length; i++) {
    const k = i % groups.length;
    const next = groups[k].episodes[cursor[k]];
    if (next && has(next.episode_id)) {
      chain.push(next);
      cursor[k] = seek(groups[k].episodes, cursor[k] + 1, airable);
      idle = 0;
    } else {
      idle++; // off the air: finished, or its next episode is not downloaded
    }
  }
  return chain;
}

function seek(eps: Job[], from: number, ok: (j: Job) => boolean): number {
  let i = from;
  while (i < eps.length && !ok(eps[i])) i++;
  return i;
}

/** The episode the 📺 button starts with, or null when nothing can air. */
export function broadcastStart(jobs: Job[], finished?: ReadonlySet<string>, has: Has = onPhone): Job | null {
  return broadcastChain(jobs, { slug: lastAired() }, finished, has, 1)[0] ?? null;
}
