// "⬇ download all" (the queue's toolbar): one tap in the morning pulls
// everything the night run made onto the phone, so the day works offline —
//
//   videos   every ready standalone video not on the phone (the native
//            background queue — it carries on with the app closed);
//   news     the latest edition and every article's bundle, plus the
//            broadcaster clips paired with its stories;
//   clips    the Clips feed's next set (clipstore.ts).
//
// Series box sets, manga volumes and pages keep their own ⬇ buttons: they
// are fetched by choice, not by the night.
//
// One run at a time, owned by this module rather than the view that started
// it, so the progress line survives leaving the queue and coming back.

import { api } from "./api";
import { downloadClips } from "./clipstore";
import { downloadStatus, startDownload } from "./downloads";
import { cacheEdition, isDismissed, prefetchEdition } from "./news";
import { cacheJobs } from "./store";
import { getVideoRecord } from "./video";
// import cycle with the queue view is fine — each side only calls the other
// from inside function bodies
import { pendingVideoDownloads } from "./views/queue";
import type { Job } from "./types";

/** A news story's clip stays fetchable after it has been watched. */
const NEWS_CLIP_READY = ["prepared", "curating", "staged", "reconciled", "pushing", "watched"];

export interface AllProgress {
  running: boolean;
  videos: string;
  news: string;
  clips: string;
}

let state: AllProgress = { running: false, videos: "", news: "", clips: "" };
const listeners = new Set<(p: AllProgress) => void>();

export function allProgress(): AllProgress {
  return state;
}

export function onAllProgress(fn: (p: AllProgress) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function set(patch: Partial<AllProgress>): void {
  state = { ...state, ...patch };
  for (const fn of [...listeners]) {
    try {
      fn(state);
    } catch {
      /* a view's handler must never break the run */
    }
  }
}

/** One line for the screen: "videos: 3 downloading · news: 14 articles · …". */
export function progressLine(p: AllProgress): string {
  return [
    p.videos && `videos: ${p.videos}`,
    p.news && `news: ${p.news}`,
    p.clips && `clips: ${p.clips}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

const short = (e: unknown) => `⚠ ${(e as Error).message}`.slice(0, 60);

async function run(): Promise<void> {
  set({ running: true, videos: "checking…", news: "", clips: "" });

  // --- videos: handed to the background queue, which outlives this run
  let jobs: Job[] = [];
  try {
    jobs = await api.listJobs();
    cacheJobs(jobs);
    const pending = pendingVideoDownloads(jobs);
    for (const j of pending) if (!downloadStatus(j.episode_id)) void startDownload(j.episode_id, j.title);
    set({ videos: pending.length ? `${pending.length} downloading` : "all on the phone" });
  } catch (e) {
    // the server is out of reach: nothing else will work either
    set({ running: false, videos: short(e) });
    return;
  }

  // --- news: the latest edition, every article, the stories' clips
  set({ news: "checking…" });
  try {
    const edition = await api.getFrontpage();
    cacheEdition(edition, true);
    const items = edition.items.filter((it) => !isDismissed(it));
    const fresh = await prefetchEdition(items);
    let clips = 0;
    for (const it of items) {
      if (!it.video || getVideoRecord(it.video) || downloadStatus(it.video)) continue;
      const job = jobs.find((j) => j.episode_id === it.video);
      if (job?.light && NEWS_CLIP_READY.includes(job.state)) {
        void startDownload(job.episode_id, job.title);
        clips++;
      }
    }
    set({
      news:
        `${items.length} articles` +
        (fresh ? ` (${fresh} new)` : "") +
        (clips ? ` + ${clips} video${clips > 1 ? "s" : ""}` : ""),
    });
  } catch (e) {
    set({ news: short(e) });
  }

  // --- clips: the feed's next set, one file at a time
  set({ clips: "checking…" });
  try {
    const r = await downloadClips((n, total) => set({ clips: `${n}/${total}` }));
    set({
      clips:
        `${r.have} on the phone` +
        (r.fetched ? ` (${r.fetched} new)` : "") +
        (r.failed ? ` · ${r.failed} failed` : ""),
    });
  } catch (e) {
    set({ clips: short(e) });
  }
  set({ running: false });
}

let inFlight: Promise<void> | null = null;

/** Start the sweep (or join the one running). */
export function downloadAll(): Promise<void> {
  inFlight ??= run().finally(() => (inFlight = null));
  return inFlight;
}
