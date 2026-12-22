// Done videos clear themselves overnight (2026-11-29 — the user: "i want to
// auto remove videos ive watched, but i dont want to auto remove the videos
// i might watch again that day"; deleting by hand, one row at a time, was
// the friction). This supersedes the 2026-07-09 "never auto-delete" rule,
// with the two things that rule protected kept safe:
//   - passive listening: anything shelved to the Listen tab is never swept;
//   - rewatching: a finished video stays for the rest of the day it was
//     last played. The day turns over at 04:00, not midnight, so a late
//     night's viewing is still "today".
// "Done" is finished (the ledger's marker, or this phone having played it
// through) or skipped with the player's ⏩ button.
//
// What leaves: for a standalone video, the phone's file AND the Mac's copy,
// transcript and prep (the same thing a swipe-delete does) — the words that
// were played and every mark stay in the ledger, and the server keeps a
// record of what was removed. For a box-set episode only the phone's file
// goes; the Mac and the media server keep the series.

import { api, ApiError } from "./api";
import { cancelTapSync } from "./livesync";
import { finishedEpisodes, isDone } from "./series";
import {
  clearSubmitted,
  clearTaps,
  deleteCachedPrep,
  getViewLog,
  hasPendingActions,
  removeEpisodeActions,
} from "./store";
import { deleteVideo, getVideoRecord } from "./video";
import type { Job, ViewSegment } from "./types";

const SKIPPED_KEY = "fp.cleanup.skipped"; // episode → ms when ⏩ was pressed
const DAY_STARTS_HOUR = 4;

function skippedAt(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(SKIPPED_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

/** The ⏩ button was pressed on this video: it is done with, and goes with
    tomorrow's sweep (not now — a mis-tap can still be undone by playing it). */
export function markSkippedForCleanup(ep: string, now: Date = new Date()): void {
  const s = skippedAt();
  s[ep] = now.getTime();
  localStorage.setItem(SKIPPED_KEY, JSON.stringify(s));
}

/** When the user's current day began: the most recent 04:00, device-local. */
export function dayStart(now: Date = new Date()): number {
  const d = new Date(now);
  d.setHours(DAY_STARTS_HOUR, 0, 0, 0);
  if (d.getTime() > now.getTime()) d.setDate(d.getDate() - 1);
  return d.getTime();
}

const BUSY = ["queued", "downloading", "transcribing", "tokenizing", "pushing"];

/** The rows this morning's sweep takes: done, last touched before today
    began, not shelved for listening, nothing of theirs waiting to sync. */
export function sweepable(jobs: Job[], log: ViewSegment[], now: Date = new Date()): Job[] {
  const start = dayStart(now);
  const finished = finishedEpisodes(jobs, log);
  const skipped = skippedAt();
  const lastPlayed = new Map<string, number>();
  for (const seg of log) {
    const end = new Date(seg.start).getTime() + (seg.secs || 0) * 1000;
    if (Number.isFinite(end) && end > (lastPlayed.get(seg.episode_id) ?? 0)) lastPlayed.set(seg.episode_id, end);
  }
  return jobs.filter((j) => {
    if (j.kind === "page" || j.kind === "manga" || j.kind === "game" || j.passive) return false;
    if (BUSY.includes(j.state)) return false;
    const ep = j.episode_id;
    const skip = skipped[ep];
    if (!isDone(j, finished) && skip === undefined) return false;
    if (j.series && !getVideoRecord(ep)) return false; // nothing on the phone to clear
    if (hasPendingActions(ep)) return false; // let marks / ratings reach the server first
    const last = Math.max(
      lastPlayed.get(ep) ?? 0,
      skip ?? 0,
      // watched per the server with no local play on record (a reinstall):
      // go by when the row last changed
      lastPlayed.has(ep) || skip !== undefined ? 0 : new Date(j.updated_at ?? 0).getTime() || 0,
    );
    return last < start;
  });
}

/** Clear everything `sweepable` names. Quiet: no prompts, no alerts; a row
    the server cannot be reached for simply waits for the next sweep.
    Returns the episode ids that went. */
export async function sweepDone(jobs: Job[], now: Date = new Date()): Promise<string[]> {
  const gone: string[] = [];
  for (const j of sweepable(jobs, getViewLog(), now)) {
    const ep = j.episode_id;
    if (!j.series) {
      try {
        await api.deleteJob(ep);
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) {
          if (e instanceof ApiError && e.status === undefined) break; // offline — try again later
          continue; // refused (409 …) — leave this row alone
        }
      }
      deleteCachedPrep(ep);
      cancelTapSync(ep);
      clearTaps(ep);
      clearSubmitted(ep);
      removeEpisodeActions(ep);
    }
    await deleteVideo(ep).catch(() => {});
    const s = skippedAt();
    if (ep in s) {
      delete s[ep];
      localStorage.setItem(SKIPPED_KEY, JSON.stringify(s));
    }
    gone.push(ep);
  }
  return gone;
}
