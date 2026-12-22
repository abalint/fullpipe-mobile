// What was picked, and what else was on offer. The learning side of the
// system (the Mac's engagement model) cannot learn what the user reaches for
// from plays alone — he finishes most of what he starts — so each time a
// video is started this records the alternatives that were ready at that
// moment. Silent by design: no prompt, no UI, one small outbox action.

import { getVideoRecord } from "./video";
import { finishedEpisodes, isDone } from "./series";
import { getCachedJobs, getViewLog, pushAction, newId } from "./store";
import type { BehaviorEvent, ChoiceEvent, Job } from "./types";

const SURFACE_KEY = "fp.choice.surface"; // the list the user was last on
const SENT_KEY = "fp.choice.sent"; // episode → day already recorded
const VIA_KEY = "fp.choice.via"; // how the player is about to arrive at its next video

/** The player is rolling on by itself (autoplay) or by the skip button: the
    video it lands on was not chosen from a list. Read once by recordChoice. */
export function noteArrival(via: "auto" | "skip"): void {
  try {
    sessionStorage.setItem(VIA_KEY, via);
  } catch {
    /* ignore */
  }
}

/** Whether the player is being opened by a roll-on (autoplay / skip) rather
    than a tap in a list. Does not consume the note — recordChoice does. */
export function arrivedByRollOn(): boolean {
  try {
    return sessionStorage.getItem(VIA_KEY) != null;
  } catch {
    return false;
  }
}

/** Lists call this when they render, so a later pick knows where it was made. */
export function noteSurface(surface: "queue" | "front" | "listen"): void {
  try {
    sessionStorage.setItem(SURFACE_KEY, surface);
  } catch {
    /* private mode — the surface is a nicety */
  }
}

const READY = ["prepared", "curating", "staged", "reconciled"];

/** Every video that could have been picked instead: ready, not yet watched,
    not a page / manga / news clip, not shelved to the Listen tab. */
export function offeredNow(jobs: Job[], finished: ReadonlySet<string>): ChoiceEvent["offered"] {
  return jobs
    .filter(
      (j) =>
        j.kind !== "page" &&
        j.kind !== "manga" && j.kind !== "game" &&
        !j.light &&
        !j.passive &&
        READY.includes(j.state) &&
        !isDone(j, finished),
    )
    .map((j) => ({ id: j.episode_id, on_phone: !!getVideoRecord(j.episode_id) }));
}

/** The skip button was pressed `secs` into a video of `duration` seconds,
    moving on to `to`. The clearest "not this" the app can hear. */
export function recordSkip(
  episodeId: string,
  secs: number,
  duration: number | null,
  to: string | null,
  now: Date = new Date(),
): void {
  const job = (getCachedJobs()?.jobs ?? []).find((j) => j.episode_id === episodeId);
  const event: BehaviorEvent = {
    id: newId(),
    kind: "skip",
    episode_id: episodeId,
    at: now.toISOString(),
    fraction: duration && duration > 0 ? Math.round(Math.min(1, secs / duration) * 1000) / 1000 : null,
    secs: Math.round(secs),
    to,
    series: !!job?.series,
  };
  pushAction({ id: newId(), kind: "event", event });
}

/** Record that `episodeId` was started. Once per episode per day: a resume
    later the same day is the same decision, not a new one. News clips are
    reached from their article, not chosen from a list — not recorded. */
export function recordChoice(episodeId: string, now: Date = new Date()): boolean {
  // the arrival note is for this start alone: consume it even when nothing
  // is recorded, or a later pick from a list would read as a roll-on
  const arrived = sessionStorage.getItem(VIA_KEY);
  sessionStorage.removeItem(VIA_KEY);
  const jobs = getCachedJobs()?.jobs ?? [];
  const job = jobs.find((j) => j.episode_id === episodeId);
  if (!job || job.light || job.kind === "page" || job.kind === "manga" || job.kind === "game") return false;
  const day = now.toISOString().slice(0, 10);
  let sent: Record<string, string> = {};
  try {
    sent = JSON.parse(localStorage.getItem(SENT_KEY) ?? "{}") as Record<string, string>;
  } catch {
    /* start clean */
  }
  if (sent[episodeId] === day) return false;
  const finished = finishedEpisodes(jobs, getViewLog());
  const event: ChoiceEvent = {
    id: newId(),
    kind: "choice",
    episode_id: episodeId,
    at: now.toISOString(),
    surface: sessionStorage.getItem(SURFACE_KEY),
    offered: offeredNow(jobs, finished),
    series: !!job.series,
    via: arrived === "auto" || arrived === "skip" ? arrived : "list",
  };
  // keep only today's marks so the key cannot grow
  const today = Object.fromEntries(Object.entries(sent).filter(([, d]) => d === day));
  today[episodeId] = day;
  localStorage.setItem(SENT_KEY, JSON.stringify(today));
  pushAction({ id: newId(), kind: "event", event });
  return true;
}
