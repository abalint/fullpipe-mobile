// Queue screen: enqueue box, live job list from the server, and — when the
// server is unreachable — the same list rebuilt from the last cached snapshot,
// with the offline-capable actions (play the downloaded video, rate) still
// live and server-only ones hidden. Pending outbox actions overlay the rows so
// a queued close-out reads as watched.

import { sweepDone } from "../cleanup";
import { noteArrival, noteSurface } from "../choice";
import { api, ApiError } from "../api";
import { cancelTapSync } from "../livesync";
import {
  cacheJobs,
  cachePrep,
  clearSubmitted,
  clearTaps,
  deleteCachedPrep,
  getCachedJobs,
  getCachedPrep,
  getViewLog,
  hasPendingActions,
  pendingEnqueues,
  pendingPassive,
  pendingRating,
  pendingSeriesRating,
  pendingWatched,
  queueEnqueue,
  queueRating,
  queueSeriesRating,
  queueDelete,
  withoutDeleted,
} from "../store";
import { flushOutbox, flushSoon } from "../sync";
import { broadcastStart, setBroadcast } from "../broadcast";
import { currentSeason, epLabel, finishedEpisodes, groupSeries, isDone, isSeries, nextThumb, nextToWatch, seasonsOf } from "../series";
import type { SeriesGroup } from "../series";
import { filterJobs, listControls, sortJobs } from "../listfilter";
import { deleteVideo, getPosition, getVideoRecord, refreshSidecars } from "../video";
import {
  activeDownloads,
  bindDownloadButton,
  downloadError,
  downloadStatus,
  onDownloadChange,
  startDownload,
  watchDownloads,
} from "../downloads";
import { allProgress, downloadAll, onAllProgress, progressLine } from "../downloadall";
import type { Job, JobState, SeriesRating } from "../types";

const STAGE1: JobState[] = ["downloading", "transcribing", "tokenizing"];
// states where Stage 1 has (or may have) a staged video on the server
const HAS_VIDEO: JobState[] = ["prepared", "staged", "reconciled"];
// a row offers ⬇ in those states, and again once watched (the server keeps
// video.mp4 after the close-out — MOBILE.md retention — so a rewatch is one
// tap; "⬇ download all" still sweeps only the unwatched set)
const canDownload = (job: Job) => HAS_VIDEO.includes(job.state) || isDone(job);
// curated and unwatched — what counts toward the backlog-hours readout
const STAGED_UNWATCHED: JobState[] = ["staged", "reconciled"];
// the server is actively working these — the list auto-refreshes while any exist
// (curating is excluded: it waits on a human /immerse and can sit for hours)
const ACTIVE: JobState[] = ["queued", ...STAGE1, "pushing"];
// episode exists in the ledger → stars/tags make sense (pushing included: the
// close-out runs right when the impression is freshest)
const RATABLE: JobState[] = ["staged", "reconciled", "pushing", "watched"];

/** Whether a job belongs on the Listen tab — the server flag, overlaid with a
    still-unsynced offline shelve/un-shelve so the row moves the moment you tap. */
export function isPassive(job: Job): boolean {
  const pending = pendingPassive(job.episode_id);
  return pending ?? !!job.passive;
}

/** Unwatched seconds sitting on this tab. Counts exactly the rows the queue
    lists: passive-shelved episodes belong to the Listen tab, page jobs to the
    Pages tab, and an episode marked watched in the outbox — or already played to
    the end on this phone (`finished`, series.finishedEpisodes) — is done even
    though the snapshot is stale. */
export function backlogSeconds(jobs: Job[], finished?: ReadonlySet<string>): number {
  return jobs
    .filter((j) => j.kind !== "page" && j.kind !== "manga" && j.kind !== "game" && !isPassive(j) && !pendingWatched(j.episode_id))
    .filter((j) => STAGED_UNWATCHED.includes(j.state) && !finished?.has(j.episode_id))
    .reduce((sum, j) => sum + (j.duration ?? 0), 0);
}

/** Rows the "⬇ download all" sweep should fetch: standalone episodes whose
    Stage-1 video may be staged on the server and isn't already on the phone.
    Page jobs are excluded the same way the list itself excludes them — a page
    has no video artifact, so asking for one 404s and lands in the failure
    alert. Series episodes are excluded too (2026-10-15): a box set is fetched
    from its own header's "⬇ series" button (pendingSeriesDownloads), so the
    top sweep never pulls twelve episodes of a show you only queued to browse. */
export function pendingVideoDownloads(jobs: Job[]): Job[] {
  return jobs.filter(
    (j) =>
      j.kind !== "page" &&
      j.kind !== "manga" && j.kind !== "game" &&
      !isSeries(j) &&
      HAS_VIDEO.includes(j.state) &&
      !getVideoRecord(j.episode_id),
  );
}

/** Episodes of a series (or one of its seasons) a "⬇ series" / "⬇ S2"
    button should fetch: every row that has a video on the server and isn't
    on the phone. Unlike the top sweep this includes **watched** episodes
    (2026-10-16): a box set is fetched to be watched or rewatched as a whole,
    and the server keeps (or restores from the media server) the video of a
    watched series episode — MOBILE.md retention. */
export function pendingSeriesDownloads(eps: Job[] | SeriesGroup): Job[] {
  const rows = Array.isArray(eps) ? eps : eps.episodes;
  return rows.filter((j) => canDownload(j) && !getVideoRecord(j.episode_id));
}

/** Episodes of a series (or season) whose video is on this phone. */
export function downloadedSeriesEpisodes(eps: Job[]): Job[] {
  return eps.filter((j) => !!getVideoRecord(j.episode_id));
}

/** Seconds → hh:mm:ss for the unwatched-backlog readout. */
export function hms(seconds: number): string {
  const s = Math.round(seconds);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** Seconds → compact "1h12m" / "38m" for a queue row. */
export function fmtDur(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 1) return "<1m";
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`;
}

// sort + filter live in listfilter.ts (shared with the Listen tab); re-exported
// so existing imports keep working
export { sortJobs } from "../listfilter";
export type { QueueSort } from "../listfilter";

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** Standard swipe-to-delete: drag the row left to reveal a delete button
    underneath on the right; release past half-open snaps it open. Vertical
    movement wins early so list scrolling is never hijacked. */
export function swipeable(content: HTMLElement, onDelete: () => unknown): HTMLElement {
  const wrap = el("div", "swipe");
  const del = el("button", "swipe-del", "delete") as HTMLButtonElement;
  // The tap shows at once (the row dims, the button says so) and a second
  // tap while the first is still in flight does nothing — before, a slow
  // server meant no feedback at all, so the button got pressed again and
  // again and each press fired another DELETE.
  del.addEventListener("click", async () => {
    if (wrap.classList.contains("deleting")) return;
    wrap.classList.add("deleting");
    del.textContent = "deleting…";
    try {
      await onDelete();
    } finally {
      if (wrap.isConnected) {
        wrap.classList.remove("deleting");
        del.textContent = "delete";
      }
    }
  });
  content.classList.add("swipe-content");
  wrap.append(del, content);

  const WIDTH = 88; // matches .swipe-del in style.css
  let startX = 0;
  let startY = 0;
  let open = false;
  let dragging = false;
  let suppressClick = false;
  let x = 0;

  const settle = (toOpen: boolean) => {
    open = toOpen;
    x = toOpen ? -WIDTH : 0;
    content.style.transition = "transform .18s ease";
    content.style.transform = `translateX(${x}px)`;
  };

  content.addEventListener(
    "touchstart",
    (e) => {
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      dragging = false;
    },
    { passive: true },
  );
  content.addEventListener(
    "touchmove",
    (e) => {
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (!dragging) {
        if (Math.abs(dx) < 10 || Math.abs(dy) > Math.abs(dx)) return;
        dragging = true;
      }
      x = Math.max(-WIDTH - 24, Math.min(0, (open ? -WIDTH : 0) + dx));
      content.style.transition = "none";
      content.style.transform = `translateX(${x}px)`;
    },
    { passive: true },
  );
  content.addEventListener("touchend", () => {
    if (!dragging) return;
    suppressClick = true; // the drag's tail click must not hit row buttons
    settle(x < -WIDTH / 2);
  });
  // a plain tap on an open row closes it; a post-drag click is swallowed
  content.addEventListener(
    "click",
    (e) => {
      if (suppressClick) {
        suppressClick = false;
        e.preventDefault();
        e.stopPropagation();
      } else if (open) {
        e.preventDefault();
        e.stopPropagation();
        settle(false);
      }
    },
    true,
  );
  return wrap;
}

/** 5 tappable stars. Tap sets the rating; tapping the current rating clears
    it. Server-side this lands on the ledger's episodes row (taste data for
    future curation) and survives the queue row's deletion — watched episodes
    keep their whole ledger row, unwatched-but-rated ones keep a rating-only
    tombstone. */
/** The video verdict as thumbs (2026-11-29, replacing the five stars): the
    same four steps a series gets — 👎👎 · 👎 · 👍 · 👍👍 — because a forced
    direction carries more signal than a scale whose middle ("ok") took half
    of all ratings. Stored on the ledger's existing 1–5 scale so history and
    every reader of it stay valid: 👎👎 = 1, 👎 = 2, 👍 = 4, 👍👍 = 5. An old
    ★3 shows as no thumb lit (it was never a verdict either way) and stays
    until a thumb is tapped. Tapping the lit side toggles single ⇄ double;
    the other side switches; nothing clears (series.ts nextThumb). */
const STAR_OF_THUMB: Record<number, number> = { [-2]: 1, [-1]: 2, 1: 4, 2: 5 };
export function thumbOfStar(rating: number | null | undefined): SeriesRating | null {
  if (rating == null || rating === 3) return null;
  return (rating <= 1 ? -2 : rating === 2 ? -1 : rating === 4 ? 1 : 2) as SeriesRating;
}
export function verdictBar(rating: number | null | undefined, onRate: (r: number) => void): HTMLElement {
  const bar = el("div", "thumbs verdict");
  const cur = thumbOfStar(rating);
  for (const dir of [-1, 1] as const) {
    const on = cur != null && Math.sign(cur) === dir;
    const dbl = on && Math.abs(cur!) === 2;
    const b = el(
      "button",
      `thumb ${dir > 0 ? "up" : "down"}${on ? " on" : ""}${dbl ? " dbl" : ""}`,
      (dir > 0 ? "👍" : "👎").repeat(dbl ? 2 : 1),
    ) as HTMLButtonElement;
    b.title = dir > 0 ? "Thumbs up — tap again for double" : "Thumbs down — tap again for double";
    b.setAttribute("aria-pressed", on ? "true" : "false");
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      onRate(STAR_OF_THUMB[nextThumb(cur, dir)]);
    });
    bar.appendChild(b);
  }
  return bar;
}

/** What a rating widget exposes so a second pair of thumbs (the player's
    end card) can drive the same verdict instead of keeping its own. */
export interface ThumbsHandle {
  /** the verdict as thumbs: -2 👎👎 · -1 👎 · 1 👍 · 2 👍👍 · null unrated */
  thumb(): SeriesRating | null;
  /** a tap on 👍 (1) or 👎 (-1): same cycle, same outbox write as the widget's own buttons */
  tap(dir: 1 | -1): void;
}
export type RatingEl = HTMLElement & ThumbsHandle;

/** A 👎 / 👍 pair that owns no state: it shows and moves whatever `handle()`
    currently returns (the player re-mounts its rating block when the server
    row arrives, hence a getter). `onTap` runs after each tap. */
export function thumbPair(handle: () => ThumbsHandle | undefined, onTap?: () => void): HTMLElement {
  const wrap = el("div", "thumbs");
  const buttons: [1 | -1, HTMLButtonElement][] = [];
  const paint = () => {
    const cur = handle()?.thumb() ?? null;
    for (const [dir, b] of buttons) {
      const on = cur != null && Math.sign(cur) === dir;
      const dbl = on && Math.abs(cur!) === 2;
      b.classList.toggle("on", on);
      b.classList.toggle("dbl", dbl);
      b.textContent = (dir > 0 ? "👍" : "👎").repeat(dbl ? 2 : 1);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    }
  };
  for (const dir of [-1, 1] as const) {
    const b = el("button", `thumb ${dir > 0 ? "up" : "down"}`) as HTMLButtonElement;
    b.title = dir > 0 ? "Thumbs up — tap again for double" : "Thumbs down — tap again for double";
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      handle()?.tap(dir);
      paint();
      onTap?.();
    });
    buttons.push([dir, b]);
    wrap.appendChild(b);
  }
  paint();
  return wrap;
}

/** A video's verdict as one self-contained control: the 👎 / 👍 pair and
    nothing else (2026-11-30 — the survey's axes, chips, note and channel
    follow are gone from the phone; taste is read from the thumbs and from
    behaviour). Writes are debounced through the outbox (offline they wait;
    the client review_id keeps replays idempotent) and append a review to the
    taste log — re-rating never overwrites; the on-read verdict takes the
    latest. A pending unsynced verdict overrides the initial value so an
    offline re-open shows what you actually picked. `onInteract` fires on any
    tap; `onQueued` fires when the review is stuck offline. */
export function ratingBlock(
  episodeId: string,
  initialRating: number | null | undefined,
  onInteract?: () => void,
  onQueued?: () => void,
): RatingEl {
  const wrap = el("div", "rating");
  const pending = pendingRating(episodeId);
  let rating: number | null = pending ? pending.rating : (initialRating ?? null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = () => {
    if (timer) clearTimeout(timer);
    const r = rating;
    timer = setTimeout(() => {
      queueRating(episodeId, r, []);
      void flushOutbox().then((res) => {
        if (res.error && pendingRating(episodeId)) onQueued?.();
      });
    }, 450); // coalesce the 👍 → 👍👍 double-tap into one review
  };
  const render = () => {
    wrap.textContent = "";
    wrap.appendChild(verdictBar(rating, rate));
  };
  const rate = (r: number) => {
    onInteract?.();
    rating = r; // a thumb only ever moves the verdict; nothing clears it
    render();
    send();
  };
  render();
  return Object.assign(wrap, {
    thumb: () => thumbOfStar(rating),
    tap: (dir: 1 | -1) => rate(STAR_OF_THUMB[nextThumb(thumbOfStar(rating), dir)]),
  });
}

/** A whole-series thumbs verdict (2026-09-20): two buttons, 👎 and 👍. A
    tap on the side you're on toggles single ⇄ double (series.nextThumb);
    the other side switches to its single. Keeps its own state like
    ratingBlock, so tapping never reloads the list; a pending outbox
    verdict overlays the server's. Shared by the series header on the
    queue and the player's close-out for a series episode. */
export function thumbsBlock(
  series: string,
  initial: SeriesRating | null | undefined,
  onInteract?: () => void,
  onQueued?: () => void,
): RatingEl {
  const wrap = el("div", "thumbs");
  const pending = pendingSeriesRating(series);
  let rating: SeriesRating | null = pending ? pending.rating : (initial ?? null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = () => {
    if (timer) clearTimeout(timer);
    const r = rating;
    timer = setTimeout(() => {
      queueSeriesRating(series, r);
      void flushOutbox().then((res) => {
        if (res.error && pendingSeriesRating(series)) onQueued?.();
      });
    }, 450); // coalesce the 👍 → 👍👍 double-tap into one review
  };
  const buttons: [1 | -1, HTMLButtonElement][] = [];
  const paint = () => {
    for (const [dir, b] of buttons) {
      const on = rating != null && Math.sign(rating) === dir;
      const dbl = on && Math.abs(rating!) === 2;
      b.classList.toggle("on", on);
      b.classList.toggle("dbl", dbl);
      b.textContent = (dir > 0 ? "👍" : "👎").repeat(dbl ? 2 : 1);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    }
  };
  for (const dir of [-1, 1] as const) {
    const b = el("button", `thumb ${dir > 0 ? "up" : "down"}`) as HTMLButtonElement;
    b.title = dir > 0 ? "Thumbs up — tap again for double" : "Thumbs down — tap again for double";
    b.addEventListener("click", (e) => {
      e.stopPropagation(); // sits inside the collapsible header
      tap(dir);
    });
    buttons.push([dir, b]);
    wrap.appendChild(b);
  }
  const tap = (dir: 1 | -1) => {
    onInteract?.();
    rating = nextThumb(rating, dir);
    paint();
    send();
  };
  paint();
  return Object.assign(wrap, { thumb: () => rating, tap });
}

export function jobRow(
  job: Job,
  rerender: () => void,
  onRatingTouch?: () => void,
  offline = false,
  finished?: ReadonlySet<string>,
): HTMLElement {
  const row = el("div", "job");
  const main = el("div", "job-main");
  main.appendChild(el("div", "job-title", job.title || job.source || job.episode_id));
  const sub = el("div", "job-sub");
  // a queued-offline mark-watched — or (2026-09-20) a sitting this phone has
  // already played past the finished bar (series.finishedEpisodes), which the
  // server won't have acted on until the next /jobs — overlays the (stale)
  // snapshot state: the row reads as done, with the pending chip saying the
  // server doesn't know yet
  const state =
    (pendingWatched(job.episode_id) || finished?.has(job.episode_id)) && job.state !== "watched"
      ? "watched"
      : job.state;
  if (isSeries(job)) sub.appendChild(el("span", "chip ep", epLabel(job)));
  const chip = el("span", `chip st-${state}`, state);
  sub.appendChild(chip);
  if (hasPendingActions(job.episode_id)) sub.appendChild(el("span", "chip pending", "⇪ pending sync"));
  // /immerse's genre label (English, categorical) — set once curated
  if (job.genre) sub.appendChild(el("span", "chip genre", job.genre));
  if (job.duration) sub.appendChild(el("span", "muted", ` ${fmtDur(job.duration)}`));
  if (job.comprehensibility != null)
    sub.appendChild(el("span", "muted", ` · ${Math.round(job.comprehensibility * 100)}% comp`));
  if (STAGE1.includes(job.state) && job.progress != null)
    sub.appendChild(el("span", "muted", ` ${Math.round(job.progress * 100)}%`));
  // live narration from the worker / card push ("pushing card 3/12")
  if ((STAGE1.includes(job.state) || job.state === "pushing") && job.progress_msg)
    sub.appendChild(el("span", "muted", ` · ${job.progress_msg}`));
  const dlErr = downloadError(job.episode_id);
  if (dlErr && !getVideoRecord(job.episode_id))
    sub.appendChild(el("span", "muted warn", ` · ⚠ download failed: ${dlErr}`));
  // errors can ride on any state now (e.g. watched + "cards failed" → retry)
  if (job.error) sub.appendChild(el("span", "err", ` ${job.error.slice(0, 120)}`));
  main.appendChild(sub);

  // partway through watching → thin progress bar + where it resumes
  const pos = getPosition(job.episode_id);
  if (pos != null && pos > 0 && job.duration) {
    sub.appendChild(el("span", "muted", ` · at ${hms(pos).replace(/^00:/, "")}`));
    const bar = el("div", "watchbar");
    const fill = el("div", "watchbar-fill");
    fill.style.width = `${Math.min(100, (pos / job.duration) * 100).toFixed(1)}%`;
    bar.appendChild(fill);
    main.appendChild(bar);
  }

  // ratable once curation has written the episode to the ledger — including
  // before watched, so a dud can be rated and swiped away without ever
  // pushing its cards. Series episodes carry no per-episode verdict: the
  // box set is rated as a whole on its header (thumbsBlock, 2026-09-20).
  if (RATABLE.includes(state) && !isSeries(job)) {
    // ratingBlock keeps its own state so tapping never triggers a full list reload
    main.appendChild(ratingBlock(job.episode_id, job.rating, onRatingTouch));
  }
  row.appendChild(main);

  const actions = el("div", "job-actions");
  // watched → offer to shelve it into the passive-listening collection
  // (Listen tab); the row leaves this list but keeps all its artifacts
  if (!offline && job.state === "watched") {
    const shelve = el("button", "small", "🎧 passive") as HTMLButtonElement;
    shelve.addEventListener("click", async () => {
      shelve.disabled = true;
      try {
        await api.setPassive(job.episode_id, true);
      } catch (e) {
        alert((e as Error).message);
      }
      rerender();
    });
    actions.appendChild(shelve);
  }
  // the background card push failed — same retry the prep screen offers
  if (!offline && job.state === "watched" && job.error) {
    const retry = el("button", "small", "retry cards") as HTMLButtonElement;
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      try {
        await api.markWatched(job.episode_id, true);
      } catch (e) {
        alert((e as Error).message);
      }
      rerender();
    });
    actions.appendChild(retry);
  }
  // Stage 1 failed (download/transcribe/tokenize) — re-queue it. Without this
  // a transient yt-dlp/network failure could only be cleared by deleting the
  // row and re-pasting the URL.
  if (!offline && job.state === "failed") {
    const retry = el("button", "small", "↻ retry") as HTMLButtonElement;
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      try {
        await api.retryJob(job.episode_id);
      } catch (e) {
        alert((e as Error).message);
      }
      rerender();
    });
    actions.appendChild(retry);
  }
  if (!offline && job.state === "prepared") {
    const b = el("button", "small", "curate") as HTMLButtonElement;
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        await api.curate(job.episode_id);
      } catch (e) {
        alert((e as Error).message);
      }
      rerender();
    });
    actions.appendChild(b);
  }
  // video: download once Stage 1 has it, then play in-app
  if (canDownload(job)) {
    const ep = job.episode_id;
    if (getVideoRecord(ep)) {
      const play = el("a", "small btn", pos != null && pos > 0 ? "▶ resume" : "▶ play") as HTMLAnchorElement;
      play.href = `#/player/${encodeURIComponent(ep)}`;
      actions.appendChild(play);
      // No re-download here: beside ▶ play it got tapped by accident. It
      // lives in select mode (↻ re-download N) and in the player when
      // playback fails. A re-download in flight still shows, so it can be
      // watched and stopped.
      if (downloadStatus(ep)) {
        const again = el("button", "small") as HTMLButtonElement;
        actions.appendChild(bindDownloadButton(again, { ep, title: job.title, idle: "↻", prefix: "↻" }));
      }
    } else if (!offline || downloadStatus(ep)) {
      // the button paints its own episode's live status (downloads.ts), so a
      // list rebuild mid-download — or a second download beside it — keeps
      // the right number on the right row
      const dl = el("button", "small") as HTMLButtonElement;
      actions.appendChild(bindDownloadButton(dl, { ep, title: job.title, idle: "⬇ video", prefix: "⬇" }));
    }
  }
  row.appendChild(actions);
  return row;
}

/** The phone-side half of a delete: the video file, cached prep, taps. */
async function forgetLocally(ep: string): Promise<void> {
  cancelTapSync(ep); // a debounce still running must not re-freeze the taps
  clearTaps(ep);
  clearSubmitted(ep);
  deleteCachedPrep(ep);
  await deleteVideo(ep).catch(() => {}); // may never have been downloaded
}

/** Why a row can't be deleted right now, or null. Series rows aren't
    refused — their delete is phone-local (the video only). */
function deleteRefusal(job: Job): string | null {
  if (job.state === "pushing")
    return "Cards are being pushed to Anki for this episode — wait for it to finish, then delete.";
  if (STAGE1.includes(job.state)) return `Still ${job.state} — let Stage 1 finish or fail first, then delete.`;
  return null;
}

/** Delete rows on the phone NOW; the server's copy goes through the outbox
    (one batched call when reachable, whenever that is — offline included).
    Nothing here waits on the server. Series rows: the video only, phone-local.
    Returns the ids that went and the refusals as readable lines. */
export async function removeJobs(sel: Job[]): Promise<{ gone: string[]; failed: string[] }> {
  const gone: string[] = [];
  const failed: string[] = [];
  for (const j of sel) {
    const ep = j.episode_id;
    if (isSeries(j)) {
      await deleteVideo(ep).catch(() => {});
      gone.push(ep);
      continue;
    }
    const why = deleteRefusal(j);
    if (why) {
      failed.push(`${j.title ?? ep}: ${why}`);
      continue;
    }
    queueDelete(ep); // tombstone + outbox first, so the row is gone even if the file delete is slow
    gone.push(ep);
  }
  flushSoon();
  for (const ep of gone) if (!sel.find((j) => j.episode_id === ep && isSeries(j))) void forgetLocally(ep);
  return { gone, failed };
}

export async function removeJob(job: Job, reload: () => void, _offline = false): Promise<void> {
  // Series episodes: phone-local only (DELETE is refused for them anyway) —
  // taps, cached prep and outbox actions stay; just the big file goes.
  if (isSeries(job) && !getVideoRecord(job.episode_id)) {
    alert("Nothing downloaded for this episode — series rows are removed on the PC (tools.series remove).");
    return;
  }
  const { failed } = await removeJobs([job]);
  if (failed.length) {
    alert(failed[0].replace(/^[^:]*: /, ""));
    return;
  }
  reload();
}

const collapsedKey = (slug: string) => `fp.series.collapsed.${slug}`;

/** A collapsible shell: caret + title + trailing note over `body`, the open /
    closed state remembered under `key`. Shared by the per-series blocks and
    the section that gathers them. */
function collapsible(
  key: string,
  cls: string,
  title: string,
  note: string,
  defaultCollapsed = false,
): { block: HTMLElement; head: HTMLElement; body: HTMLElement } {
  const block = el("div", cls);
  const stored = localStorage.getItem(key);
  if (stored === "1" || (stored === null && defaultCollapsed)) block.classList.add("collapsed");
  const head = el("div", "series-head");
  const caret = el("span", "muted", block.classList.contains("collapsed") ? "▸" : "▾");
  head.append(caret, el("span", "series-title", title));
  if (note) head.appendChild(el("span", "muted", note));
  head.addEventListener("click", () => {
    const collapsed = block.classList.toggle("collapsed");
    caret.textContent = collapsed ? "▸" : "▾";
    localStorage.setItem(key, collapsed ? "1" : "0");
  });
  const body = el("div", "series-body");
  block.append(head, body);
  return { block, head, body };
}

/** Every series on the queue under one collapsible "Series" header, split
    into two collapsible shelves: series with at least one episode downloaded
    ("On phone") and series with nothing downloaded yet ("Not on phone"). Each
    series stays its own collapsible block inside its shelf. Returns null when
    there are no series to show. */
export function seriesSection(
  groups: SeriesGroup[],
  rerender: () => void,
  onRatingTouch?: () => void,
  offline = false,
  finished?: ReadonlySet<string>,
): HTMLElement | null {
  if (!groups.length) return null;
  const onPhone = groups.filter((g) => g.episodes.some((j) => getVideoRecord(j.episode_id)));
  const elsewhere = groups.filter((g) => !g.episodes.some((j) => getVideoRecord(j.episode_id)));
  const section = collapsible(
    "fp.series.section.collapsed",
    "series-section",
    "Series",
    `${groups.length} · ${onPhone.length} on phone`,
  );
  // 📺 broadcast (broadcast.ts): the shows on the phone taking turns, one
  // episode each, like a TV channel. Starts where the rotation left off.
  const first = broadcastStart(groups.flatMap((g) => g.episodes), finished);
  if (first) {
    const tv = el("a", "small btn series-tv", "📺 ▶") as HTMLAnchorElement;
    tv.title = "broadcast — cycle through the series on the phone";
    tv.href = `#/player/${encodeURIComponent(first.episode_id)}`;
    tv.addEventListener("click", (e) => {
      e.stopPropagation();
      setBroadcast(true);
      noteArrival("auto"); // the channel chose the episode, not a tap on its row
    });
    section.head.appendChild(tv);
  }
  const shelf = (key: string, title: string, list: SeriesGroup[], defaultCollapsed: boolean) => {
    if (!list.length) return;
    const sub = collapsible(key, "series-shelf", title, `${list.length}`, defaultCollapsed);
    for (const g of list) sub.body.appendChild(seriesBlock(g, rerender, onRatingTouch, offline, finished));
    section.body.appendChild(sub.block);
  };
  shelf("fp.series.shelf.onphone.collapsed", "On phone", onPhone, false);
  shelf("fp.series.shelf.elsewhere.collapsed", "Not on phone", elsewhere, true);
  return section.block;
}

/** A "⬇ … (n)" button that sends every episode in `eps` not yet on the
    phone to the background queue, repainting in place while they drain. A
    settled download rebuilds the list (queueView's watchDownloads), which
    drops `block` and this listener on the next change. Null when there is
    nothing to fetch, and offline (nothing can be fetched). */
function bulkDownloadButton(label: string, eps: Job[], block: HTMLElement, offline: boolean): HTMLButtonElement | null {
  const pending = pendingSeriesDownloads(eps);
  if (offline || !pending.length) return null;
  const btn = el("button", "small series-dl") as HTMLButtonElement;
  const paint = () => {
    const n = pending.filter((j) => downloadStatus(j.episode_id)).length;
    btn.disabled = n > 0;
    btn.textContent = n > 0 ? `⬇ ${n} downloading` : `⬇ ${label} (${pending.length})`;
  };
  paint();
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    for (const j of pending) if (!downloadStatus(j.episode_id)) void startDownload(j.episode_id, j.title);
    paint();
  });
  const off = onDownloadChange(() => {
    if (!block.isConnected) return off();
    paint();
  });
  return btn;
}

/** A "🗑 … (m)" button that removes every downloaded video in `eps` from the
    phone (2026-10-16) — the swipe-delete of a series row, in bulk: phone-local
    only, taps / cached prep / ledger history untouched, works offline, ⬇
    brings everything back. Episodes mid-download are left alone. Null when
    nothing in `eps` is on the phone. */
function bulkRemoveButton(label: string, eps: Job[], name: string, rerender: () => void): HTMLButtonElement | null {
  const here = downloadedSeriesEpisodes(eps).filter((j) => !downloadStatus(j.episode_id));
  if (!here.length) return null;
  const btn = el("button", "small series-rm", `🗑 ${label} (${here.length})`) as HTMLButtonElement;
  btn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const what = here.length === 1 ? "the 1 downloaded episode" : `the ${here.length} downloaded episodes`;
    if (
      !confirm(
        `Remove ${what} of "${name}" from this phone?\n\nOnly the videos (and their subtitle ` +
          `sidecars) leave the phone. Taps, prep, cards and ledger history stay, and ⬇ brings ` +
          `them back for a rewatch anytime.`,
      )
    )
      return;
    btn.disabled = true;
    for (const j of here) await deleteVideo(j.episode_id).catch(() => {});
    rerender();
  });
  return btn;
}

const seasonKey = (slug: string, season: number) => `fp.series.season.${slug}.${season}`;

/** One series on the queue: a header (title · progress · thumbs · collapse
    toggle) over an action strip (resume / fetch the next episode, fetch /
    remove the whole set — 2026-10-16, all moved off the header so they sit
    under the fold, above the first episode) and the episodes in playlist
    order. A show with season
    numbers (ep_no ≥ 100, series.seasonsOf) gets one collapsible per season,
    each with its own fetch / remove buttons, and only the season you're in
    (series.currentSeason) starts open — the rest fold to one line each, so a
    show on the phone lists the season being watched, not every episode. */
export function seriesBlock(
  g: SeriesGroup,
  rerender: () => void,
  onRatingTouch?: () => void,
  offline = false,
  finished?: ReadonlySet<string>,
): HTMLElement {
  const done = g.episodes.filter((j) => isDone(j, finished)).length;
  const onPhone = downloadedSeriesEpisodes(g.episodes).length;
  const { block, head, body } = collapsible(
    collapsedKey(g.slug),
    "series",
    g.title,
    `${done}/${g.episodes.length} watched · ${onPhone} on phone`,
  );
  // the whole set's thumbs verdict (every episode row carries it; take the
  // first) — the only rating a series gets (2026-09-20)
  head.appendChild(thumbsBlock(g.slug, g.episodes[0]?.series_rating ?? null, onRatingTouch));

  // the action strip, first thing under the header: resume, then fetch every
  // episode not on the phone (the top "⬇ download all" sweep leaves series alone, so this
  // and the season buttons are the only way to bulk-download a show) and
  // remove every downloaded one
  const actions = el("div", "series-actions");
  // resume action (2026-10-16: here, not on the header — the header is
  // title · progress · thumbs only): play the next unwatched episode if it's
  // on the phone, else fetch it; a finished set offers a rewatch from the top
  const next = nextToWatch(g, finished) ?? (onPhone ? g.episodes[0] : null);
  if (next) {
    const label = nextToWatch(g, finished) ? epLabel(next) : `↺ ${epLabel(next)}`;
    if (getVideoRecord(next.episode_id)) {
      const play = el("a", "small btn", `▶ ${label}`) as HTMLAnchorElement;
      play.href = `#/player/${encodeURIComponent(next.episode_id)}`;
      play.addEventListener("click", (e) => e.stopPropagation());
      actions.appendChild(play);
    } else if ((!offline || downloadStatus(next.episode_id)) && canDownload(next)) {
      const dl = el("button", "small") as HTMLButtonElement;
      actions.appendChild(
        bindDownloadButton(dl, { ep: next.episode_id, title: next.title, idle: `⬇ ${label}` }),
      );
    }
  }
  const dlAll = bulkDownloadButton("series", g.episodes, block, offline);
  const rmAll = bulkRemoveButton("series", g.episodes, g.title, rerender);
  if (dlAll) actions.appendChild(dlAll);
  if (rmAll) actions.appendChild(rmAll);
  if (actions.childElementCount) body.appendChild(actions);

  const rows = (eps: Job[], into: HTMLElement) => {
    for (const j of eps)
      into.appendChild(
        swipeable(jobRow(j, rerender, onRatingTouch, offline, finished), () =>
          removeJob(j, rerender, offline),
        ),
      );
  };
  const seasons = seasonsOf(g);
  if (seasons.length < 2 || seasons[0].season == null) {
    rows(g.episodes, body);
    return block;
  }
  const current = currentSeason(g, finished);
  for (const sg of seasons) {
    const n = sg.season as number;
    const sDone = sg.episodes.filter((j) => isDone(j, finished)).length;
    const sHere = downloadedSeriesEpisodes(sg.episodes).length;
    const season = collapsible(
      seasonKey(g.slug, n),
      "season",
      sg.label,
      `${sDone}/${sg.episodes.length} watched · ${sHere} on phone`,
      n !== current,
    );
    const dl = bulkDownloadButton(`S${n}`, sg.episodes, block, offline);
    const rm = bulkRemoveButton(`S${n}`, sg.episodes, `${g.title} ${sg.label}`, rerender);
    if (dl) season.head.appendChild(dl);
    if (rm) season.head.appendChild(rm);
    rows(sg.episodes, season.body);
    body.appendChild(season.block);
  }
  return block;
}

export function queueView(): HTMLElement {
  noteSurface("queue");
  const root = el("div", "view");

  // enqueue box (share-sheet lands here too, via ?share= — wired later)
  const form = el("form", "enqueue") as HTMLFormElement;
  const input = el("input") as HTMLInputElement;
  input.type = "url";
  input.placeholder = "paste a video URL to queue";
  const add = el("button", "primary", "Queue") as HTMLButtonElement;
  add.type = "submit";
  form.append(input, add);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const source = input.value.trim();
    if (!source) return;
    add.disabled = true;
    try {
      await api.enqueue(source);
      input.value = "";
      await load();
    } catch (err) {
      // unreachable (no HTTP status) → park it in the outbox; POST /jobs is
      // idempotent by source so the eventual flush is safe
      if (err instanceof ApiError && err.status === undefined) {
        queueEnqueue(source);
        input.value = "";
        render();
      } else {
        alert((err as Error).message);
      }
    } finally {
      add.disabled = false;
    }
  });
  root.appendChild(form);

  const status = el("div", "status");
  const list = el("div", "joblist");
  root.append(status, list);

  // hours of staged-and-unwatched content, so "is tonight covered?" is one glance
  const backlog = el("span", "backlog");

  let jobs: Job[] = [];
  let offline = false;
  let pollTimer: number | undefined;
  let lastRatingTouch = 0;
  // select mode: tap rows to mark them, then one "delete N" for the lot
  let selecting = false;
  const selected = new Set<string>();

  // sort select (main toolbar) + status/genre/on-phone filter row; choices
  // persist under fp.queue.*
  const controls = listControls("fp.queue", () => render());

  function render(): void {
    if (!offline) status.textContent = jobs.some((j) => !isPassive(j)) ? "" : "queue is empty";
    list.textContent = "";
    // one pass over the local view log per render, not per row
    const finished = finishedEpisodes(jobs, getViewLog());
    const total = backlogSeconds(jobs, finished);
    backlog.textContent = total > 0 ? hms(total) : "";
    const rerender = () => void load();
    const onRatingTouch = () => (lastRatingTouch = Date.now());
    // sources queued while unreachable, waiting in the outbox
    for (const source of pendingEnqueues()) {
      const row = el("div", "job");
      const main = el("div", "job-main");
      main.appendChild(el("div", "job-title", source));
      const sub = el("div", "job-sub");
      sub.appendChild(el("span", "chip pending", "⇪ will queue on sync"));
      main.appendChild(sub);
      row.appendChild(main);
      list.appendChild(row);
    }
    // passive-shelved episodes live on the Listen tab, page jobs on Pages
    const mine = jobs.filter(
      (j) => j.kind !== "page" && j.kind !== "manga" && j.kind !== "game" && !isPassive(j) && !j.light,
    );
    const { sort, filter } = controls.current();
    const shown = sortJobs(filterJobs(mine, filter, undefined, undefined, finished), sort);
    controls.update(mine, shown.length);
    if (!offline && mine.length && !shown.length) status.textContent = "nothing matches the filters";
    const grouped = groupSeries(shown);
    const section = seriesSection(grouped.series, rerender, onRatingTouch, offline, finished);
    if (section && !selecting) list.appendChild(section);
    // a delete repaints from local state at once; the server catches up
    const afterDelete = () => {
      jobs = withoutDeleted(jobs);
      render();
      void load(true);
    };
    const row = (j: Job) =>
      selecting
        ? pickable(jobRow(j, rerender, onRatingTouch, offline, finished), j.episode_id)
        : swipeable(jobRow(j, rerender, onRatingTouch, offline, finished), () =>
            removeJob(j, afterDelete, offline),
          );
    for (const j of grouped.standalone) list.appendChild(row(j));
    // news clips (the front page's related videos): watched from their
    // article, listed here folded away so they can still be managed/deleted
    const clips = jobs.filter((j) => j.light && !isPassive(j));
    if (clips.length) {
      const onPhone = clips.filter((j) => getVideoRecord(j.episode_id)).length;
      const sec = collapsible(
        "fp.queue.clips.collapsed",
        "series-section",
        "News clips",
        `${clips.length} · ${onPhone} on phone`,
        true,
      );
      for (const j of clips) sec.body.appendChild(row(j));
      list.appendChild(sec.block);
    }
    paintSelBar();
  }

  /** A row in select mode: any tap on it toggles it (nothing inside fires). */
  function pickable(content: HTMLElement, ep: string): HTMLElement {
    const wrap = el("div", "pick");
    if (selected.has(ep)) wrap.classList.add("picked");
    const mark = el("span", "pick-mark", selected.has(ep) ? "☑" : "☐");
    wrap.append(mark, content);
    wrap.addEventListener(
      "click",
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (selected.has(ep)) selected.delete(ep);
        else selected.add(ep);
        const on = selected.has(ep);
        wrap.classList.toggle("picked", on);
        mark.textContent = on ? "☑" : "☐";
        paintSelBar();
      },
      true,
    );
    return wrap;
  }

  // the select-mode bar, pinned to the bottom of the screen
  const selBar = el("div", "sel-bar");
  const selDel = el("button", "danger") as HTMLButtonElement;
  const selAll = el("button", "small", "all") as HTMLButtonElement;
  const selCancel = el("button", "small", "cancel") as HTMLButtonElement;
  // re-pull the picked videos in place — for a copy that won't play, or an
  // episode the PC re-staged. Here, not on the row, so it takes two taps.
  const selAgain = el("button", "small") as HTMLButtonElement;
  selBar.append(selAll, selDel, selAgain, selCancel);
  selBar.hidden = true;
  const selectable = () =>
    jobs.filter((j) => j.kind !== "page" && j.kind !== "manga" && j.kind !== "game" && !isPassive(j) && !isSeries(j));
  function paintSelBar(): void {
    selBar.hidden = !selecting;
    selDel.disabled = !selected.size;
    selDel.textContent = `🗑 delete ${selected.size}`;
    selAgain.disabled = offline || !selected.size;
    selAgain.textContent = `↻ re-download ${selected.size}`;
  }
  const setSelecting = (on: boolean) => {
    selecting = on;
    selected.clear();
    selectBtn.textContent = on ? "done" : "☐ select";
    render();
  };
  selCancel.addEventListener("click", () => setSelecting(false));
  selAll.addEventListener("click", () => {
    const ids = selectable().map((j) => j.episode_id);
    const allOn = ids.every((id) => selected.has(id));
    selected.clear();
    if (!allOn) for (const id of ids) selected.add(id);
    render();
  });
  selAgain.addEventListener("click", () => {
    if (!selected.size || selAgain.disabled) return;
    for (const j of jobs)
      if (selected.has(j.episode_id) && canDownload(j)) void startDownload(j.episode_id, j.title);
    setSelecting(false);
  });
  selDel.addEventListener("click", async () => {
    if (!selected.size || selDel.disabled) return;
    const sel = jobs.filter((j) => selected.has(j.episode_id));
    selDel.disabled = true;
    selDel.textContent = `deleting ${sel.length}…`;
    try {
      const { gone, failed } = await removeJobs(sel);
      jobs = jobs.filter((j) => !gone.includes(j.episode_id)); // gone from the list at once
      if (failed.length) alert(`Not deleted:\n${failed.join("\n")}`);
      setSelecting(false);
    } catch (e) {
      alert(`delete failed: ${(e as Error).message}`);
      paintSelBar();
      return;
    }
    void load(true);
  });
  const selectBtn = el("button", "small", "☐ select") as HTMLButtonElement;
  selectBtn.addEventListener("click", () => setSelecting(!selecting));

  /** Pull prep docs for every curated episode in the background so "staged
      while online" implies "prep readable offline" — not only after a manual
      open. Skips docs that already carry their curation; refetches ones
      cached back at `prepared` (pre-curation). Downloaded videos get the same
      treatment: transcript/definitions sidecars fetched at `prepared` lack
      the curate pass (grammar/phrase notes, curate-authored defs), so refresh
      them once the episode is staged. */
  async function cacheStagedPreps(): Promise<boolean> {
    let fetched = false;
    for (const j of jobs) {
      if (j.kind === "page" || !STAGED_UNWATCHED.includes(j.state)) continue;
      const cached = getCachedPrep(j.episode_id);
      if (!cached?.curate) {
        try {
          cachePrep(await api.getPrep(j.episode_id));
          fetched = true;
        } catch {
          /* best-effort — next queue load retries */
        }
      }
      try {
        if (await refreshSidecars(j.episode_id)) fetched = true;
      } catch {
        /* best-effort — next queue load retries */
      }
    }
    return fetched;
  }

  /** While the server is actively working (Stage 1, card push), refresh the
      list every few seconds so progress narrates itself — but never rebuild
      it under an in-progress star/tag selection. Stops when the view is
      swapped out, nothing is active, or the server is unreachable (a cached
      snapshot can hold "active" states that aren't advancing). */
  function schedulePoll(): void {
    if (pollTimer) clearTimeout(pollTimer);
    if (offline || !jobs.some((j) => ACTIVE.includes(j.state))) return;
    pollTimer = window.setTimeout(() => {
      if (!root.isConnected) return;
      if (Date.now() - lastRatingTouch < 15000) return schedulePoll();
      void load(true);
    }, 2500);
  }

  async function load(silent = false): Promise<void> {
    if (!silent) {
      // Paint the cached queue immediately, showing only the offline-safe
      // actions, so the list is usable while we probe the server. A dead or
      // unreachable host no longer blanks the screen behind "loading…" until
      // the fetch deadline — the live list (and online-only actions) swap in
      // the moment the fetch returns. Skipped once jobs are already on screen
      // (a manual refresh keeps the current list visible under "loading…").
      if (!jobs.length) {
        const snap = getCachedJobs();
        if (snap) {
          jobs = snap.jobs;
          offline = true;
          render();
          status.textContent = `loading… · cached queue from ${new Date(snap.at).toLocaleString()}`;
        } else {
          status.textContent = "loading…";
        }
      } else {
        status.textContent = "loading…";
      }
    }
    try {
      jobs = await api.listJobs();
      offline = false;
      cacheJobs(jobs); // snapshot for the offline queue screen
      render();
      // done videos from before today clear themselves (cleanup.ts) — quietly
      void sweepDone(jobs).then((gone) => {
        if (gone.length && root.isConnected) void load();
      });
      void cacheStagedPreps().then((fetched) => {
        if (fetched && root.isConnected && !offline) render(); // prep buttons may appear
      });
    } catch (e) {
      // offline fallback: rebuild the queue from the last snapshot — cached
      // preps, downloaded videos, rating and mark-watched all still work (the
      // writes wait in the outbox)
      offline = true;
      const snap = getCachedJobs();
      jobs = snap?.jobs ?? [];
      const msg = e instanceof ApiError ? e.message : String(e);
      status.textContent = snap
        ? `⚠ offline — cached queue from ${new Date(snap.at).toLocaleString()}`
        : `⚠ offline — ${msg}`;
      render();
    }
    schedulePoll();
  }

  const toolbar = el("div", "toolbar");
  const refresh = el("button", "small refresh", "↻ refresh") as HTMLButtonElement;
  refresh.addEventListener("click", () => void load());
  // "⬇ download all" (downloadall.ts): the morning tap — every new video,
  // the day's news and the clips feed onto the phone. Videos go to the
  // background queue (it drains one at a time and keeps going when you leave
  // the tab or the app); what happened is spelled out on the line below.
  const dlAll = el("button", "small", "⬇ download all") as HTMLButtonElement;
  const dlAllStatus = el("div", "muted dl-all-status");
  const paintDlAll = () => {
    const p = allProgress();
    const n = activeDownloads().length;
    dlAll.disabled = p.running;
    dlAll.textContent = p.running ? "⬇ working…" : n > 0 ? `⬇ ${n} downloading` : "⬇ download all";
    dlAllStatus.textContent = progressLine(p);
    dlAllStatus.hidden = !dlAllStatus.textContent;
  };
  dlAll.addEventListener("click", () => {
    void downloadAll().then(() => {
      if (root.isConnected) void load(true); // rows that just started downloading
    });
    paintDlAll();
  });
  const offAll = onAllProgress(() => {
    if (!root.isConnected) return offAll();
    paintDlAll();
  });
  paintDlAll();
  // live download state → repaint the buttons in place; a settled download
  // (done or failed) rebuilds the list so ▶ play / the failure note appear
  watchDownloads(root, (c) => {
    paintDlAll();
    if (!c.status) render();
  });
  toolbar.append(refresh, dlAll, selectBtn, controls.sort, backlog);
  root.appendChild(selBar);
  root.insertBefore(toolbar, status);
  root.insertBefore(dlAllStatus, status);
  root.insertBefore(controls.filters, status);

  void load();

  // a URL shared into the app lands here → enqueue it straight away
  const shared = sessionStorage.getItem("fp.pendingShare");
  if (shared) {
    sessionStorage.removeItem("fp.pendingShare");
    input.value = shared;
    form.requestSubmit(); // on failure the URL stays in the box for retry
  }

  return root;
}
