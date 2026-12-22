// What plays next. One rule for everything the player plays (2026-11-29 —
// box sets and standalone videos used to differ: only series rolled on):
//   - a box-set episode → the next episode of the set (series.ts order) —
//     or, while broadcasting (broadcast.ts, the 📺 button), the next show's
//     next episode;
//   - a news clip (a `light` job) → the next news clip on the phone, and
//     nothing else (newsclips.ts — the one left behind is deleted);
//   - anything else → the next ready, unwatched video that is on the phone,
//     in the order the server's engagement model would try them (GET /upnext
//     — a randomised ranking, reshuffled daily), skipping what was skipped
//     this session. With no order cached it falls back to the list's own.
// What is being done right now narrows it (2026-11-30): while WATCHING, the
// roll-on never lands on audio content — a podcast / radio / audio-drama, or
// anything last followed in the player's audio mode (the half-heard podcast
// is for the ears, not the next thing to look at). While LISTENING (audio
// mode) everything is eligible, audio content first.
// The lists are never reordered or locked: this only decides what autoplay
// and the skip button roll on to.

import { api } from "./api";
import { broadcastChain, broadcastOn } from "./broadcast";
import { finishedEpisodes, isDone, nextEpisode } from "./series";
import { getViewLog } from "./store";
import { getVideoRecord } from "./video";
import { isNewsClip, newsClipChain } from "./newsclips";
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

const HEARD_KEY = "fp.audio.heard"; // episodes last followed in audio mode

function heardSet(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(HEARD_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

/** Note how an episode was last followed: by ear (the player's audio mode)
    or by eye. Only the latest counts — a video played on screen again is a
    video again. */
export function noteHeard(ep: string, heard: boolean): void {
  const s = heardSet();
  if (s.has(ep) === heard) return;
  if (heard) s.add(ep);
  else s.delete(ep);
  try {
    localStorage.setItem(HEARD_KEY, JSON.stringify([...s].slice(-200)));
  } catch {
    /* ignore */
  }
}

// /immerse's production-style labels that mean "nothing to look at":
// podcast · radio · talk-radio · audio-drama · audio-only · audiobook-reading · 朗読
const AUDIO_FORMAT = /podcast|radio|audio|朗読/i;

/** Audio content: made for the ears, or last followed that way. */
export function isAudioContent(j: Job, heard: ReadonlySet<string> = heardSet()): boolean {
  return AUDIO_FORMAT.test(j.format ?? "") || heard.has(j.episode_id);
}

export type PlayMode = "video" | "audio";

/** The broadcast's line-up after a box-set episode; empty when it is off
    (or has nothing left to air — the set then rolls on by itself). */
function onAir(jobs: Job[], episodeId: string, limit = 30): Job[] {
  if (!broadcastOn()) return [];
  return broadcastChain(jobs, { episodeId }, finishedEpisodes(jobs, getViewLog()), undefined, limit);
}

/** Everything the player would roll through after `episodeId`, in order —
    only what is on the phone (autoplay cannot wait for a download). A box
    set stops at the first episode that is not downloaded. */
export function upNextChain(jobs: Job[], episodeId: string, mode: PlayMode = "video"): Job[] {
  const cur = jobs.find((j) => j.episode_id === episodeId);
  // a news clip rolls on to the next news clip, and only to one (newsclips.ts)
  if (isNewsClip(cur)) return newsClipChain(jobs, episodeId, skippedThisSession());
  if (cur?.series) {
    // broadcasting (broadcast.ts): the shows on the phone take turns
    const aired = onAir(jobs, episodeId);
    if (aired.length) return aired;
    const chain: Job[] = [];
    for (let n = nextEpisode(jobs, episodeId); n && getVideoRecord(n.episode_id); n = nextEpisode(jobs, n.episode_id))
      chain.push(n);
    return chain;
  }
  const finished = finishedEpisodes(jobs, getViewLog());
  const skipped = skippedThisSession();
  const heard = heardSet();
  const ok = (j: Job) =>
    j.episode_id !== episodeId &&
    j.kind !== "page" &&
    j.kind !== "manga" && j.kind !== "game" &&
    !j.series &&
    !j.light &&
    !j.passive &&
    READY.includes(j.state) &&
    !isDone(j, finished) &&
    !skipped.has(j.episode_id) &&
    (mode === "audio" || !isAudioContent(j, heard)) && // watching never rolls on to something to listen to
    !!getVideoRecord(j.episode_id);
  const order = getCachedUpNext()?.order ?? [];
  const rank = new Map(order.map((id, i) => [id, i]));
  const byRank = (a: Job, b: Job) => (rank.get(a.episode_id) ?? 1e9) - (rank.get(b.episode_id) ?? 1e9);
  const pool = jobs.filter(ok).sort(byRank);
  if (mode === "video") return pool;
  // listening: what is meant for the ears first, each half in the server's order
  return [...pool.filter((j) => isAudioContent(j, heard)), ...pool.filter((j) => !isAudioContent(j, heard))];
}

/** The video to roll on to after `episodeId`, or null when nothing is next. */
export function nextUp(jobs: Job[], episodeId: string, mode: PlayMode = "video"): Job | null {
  const cur = jobs.find((j) => j.episode_id === episodeId);
  // a box set offers its next episode even before it is downloaded (the end
  // card says to ⬇ it) — unless the broadcast has another show to air
  if (cur?.series) return onAir(jobs, episodeId, 1)[0] ?? nextEpisode(jobs, episodeId);
  return upNextChain(jobs, episodeId, mode)[0] ?? null;
}
