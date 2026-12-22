// News clips back to back (2026-12-05 — the user: "when I'm watching just
// the news clips I want to be able to easily move on to the next one while
// auto deleting the one I just watched"). A news clip (a `light` job: the
// broadcaster clip paired with a front-page article) rolls on to the next
// news clip on the phone — never to a curated video — and the one being left
// is deleted as the player moves on: the phone's file now, the server's row
// through the outbox. This is the one place a video goes the moment it is
// done instead of with the overnight sweep (cleanup.ts): a news clip is a
// minute of today's news, not something to rewatch.
//
// Nothing that was earned is lost: the sitting (viewtime) and the marks made
// in the clip are in the outbox ahead of the DELETE (FIFO), and the ledger
// keeps the words that were played after the row is gone.

import { syncTapsNow } from "./livesync";
import { finishedEpisodes, isDone } from "./series";
import { deleteCachedPrep, deletedEpisodes, getViewLog, queueDelete } from "./store";
import { flushSoon } from "./sync";
import { deleteVideo, getVideoRecord } from "./video";
import type { Job } from "./types";

export const isNewsClip = (j: Job | null | undefined): boolean => !!j?.light;

const RETIRED_KEY = "fp.newsclips.retired"; // clips watched and deleted here, newest last

/** Clips this phone watched and deleted — so the article's footer can say
    "seen" rather than "being prepared" once the row is gone. */
export function retiredNewsClips(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(RETIRED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function noteRetired(ep: string): void {
  const ids = [...retiredNewsClips()].filter((id) => id !== ep);
  ids.push(ep);
  try {
    localStorage.setItem(RETIRED_KEY, JSON.stringify(ids.slice(-300)));
  } catch {
    /* ignore */
  }
}

const READY = ["prepared", "curating", "staged", "reconciled", "watched"];

/** The news clips the player would roll through after `episodeId`: the ones
    on the phone, not yet watched or deleted, in the Queue tab's News clips
    order starting after the current one (then wrapping to the ones before
    it, so starting mid-list still reaches every clip). */
export function newsClipChain(jobs: Job[], episodeId: string, skipped: ReadonlySet<string> = new Set()): Job[] {
  const clips = jobs.filter((j) => j.light);
  const at = clips.findIndex((j) => j.episode_id === episodeId);
  const ordered = at < 0 ? clips : [...clips.slice(at + 1), ...clips.slice(0, at)];
  const finished = finishedEpisodes(jobs, getViewLog());
  const gone = deletedEpisodes();
  return ordered.filter(
    (j) =>
      j.episode_id !== episodeId &&
      !(j.episode_id in gone) &&
      !j.passive &&
      READY.includes(j.state) &&
      !isDone(j, finished) &&
      !skipped.has(j.episode_id) &&
      !!getVideoRecord(j.episode_id),
  );
}

/** Done with this clip: freeze its marks into the outbox, queue the server's
    delete behind them (and behind the sitting the player just handed over),
    and drop the phone's copy. Quiet — no prompt, works offline. */
export async function retireNewsClip(episodeId: string): Promise<void> {
  await syncTapsNow(episodeId).catch(() => null); // marks first, so they flush ahead of the DELETE
  queueDelete(episodeId, { keepMarks: true });
  noteRetired(episodeId);
  flushSoon();
  deleteCachedPrep(episodeId);
  await deleteVideo(episodeId).catch(() => {});
}
