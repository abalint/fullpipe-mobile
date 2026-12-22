// Opportunistic outbox flush. Called on app start, on returning online, from
// a view that just queued something urgent (flushSoon), and manually from
// Settings. Actions are replay-safe (batch_id / review_id dedup,
// idempotent watched/enqueue), so double-flush after a flaky connection is
// harmless.

import { api, ApiError } from "./api";
import { getOutbox, removeFromOutbox, undoTombstone } from "./store";
import type { OutboxAction } from "./types";
import { refreshWords } from "./words";

let flushing = false;

export interface FlushResult {
  sent: number;
  dropped: number;
  remaining: number;
  error?: string;
}

function send(action: OutboxAction): Promise<unknown> {
  switch (action.kind) {
    case "taps":
      return api.postTaps(action.batch);
    case "watched":
      return api.markWatched(action.episode_id, action.cards);
    case "rating":
      return api.rate(
        action.episode_id,
        action.rating,
        action.tags,
        action.review_id,
        action.axes,
        action.follow,
        action.note,
      );
    case "series_rating":
      return api.rateSeries(action.series, action.rating, action.review_id);
    case "enqueue":
      return api.enqueue(action.source);
    case "passive":
      return api.setPassive(action.episode_id, action.passive);
    case "viewtime":
      return api.postViewtime(action.segment);
    case "viewtime_delete":
      return api.deleteViewtime(action.segment_id);
    case "journal":
      return api.postJournal(action.entry);
    case "journal_delete":
      return api.deleteJournal(action.entry_id);
    case "event":
      return api.postEvent(action.event);
    case "delete":
      return api.deleteJob(action.episode_id);
  }
}

/** A rejection that will never succeed on retry: the episode is gone (404/410),
    the state already moved past this action (409 — e.g. watched while a
    close-out runs), or the payload is malformed (422). Keeping these would
    poison the FIFO queue forever; drop them and let the rest flush. 401 and
    network failures are NOT permanent — fix the token / regain signal. */
function isPermanentRejection(e: unknown): boolean {
  return e instanceof ApiError && [404, 409, 410, 422].includes(e.status ?? 0);
}

export async function flushOutbox(): Promise<FlushResult> {
  if (flushing) return { sent: 0, dropped: 0, remaining: getOutbox().length };
  flushing = true;
  try {
    return await oneAtATime(flushNow);
  } finally {
    flushing = false;
  }
}

/** The app and the screen over a running game (game-overlay.ts) are two pages
    on one outbox: only one of them sends at a time. A page that can't get its
    turn within a few seconds goes ahead — every action is replay-safe. */
async function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks) return fn();
  let started = false;
  const turn = () => {
    started = true;
    return fn();
  };
  const giveUp = new AbortController();
  const t = setTimeout(() => giveUp.abort(), 8000);
  try {
    return (await locks.request("fp.outbox", { signal: giveUp.signal }, turn)) as T;
  } catch (e) {
    if (started) throw e;
    return fn();
  } finally {
    clearTimeout(t);
  }
}

async function flushNow(): Promise<FlushResult> {
  let sent = 0;
  let dropped = 0;
  let marks = false;
  let error: string | undefined;
  const actions = getOutbox();
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    // a run of deletes (select mode, or a few swipes in a row) goes as ONE
    // call; a refusal (series / mid-Stage-1 row) brings that row back
    if (action.kind === "delete") {
      const run: Extract<OutboxAction, { kind: "delete" }>[] = [];
      while (i < actions.length && actions[i].kind === "delete")
        run.push(actions[i++] as Extract<OutboxAction, { kind: "delete" }>);
      i--;
      try {
        const res = await api.deleteJobs(run.map((a) => a.episode_id));
        const byEp = new Map(res.results.map((r) => [r.id, r]));
        for (const a of run) {
          const r = byEp.get(a.episode_id);
          removeFromOutbox(a.id);
          if (r && !r.ok) {
            undoTombstone(a.episode_id);
            dropped++;
          } else sent++;
        }
        continue;
      } catch (e) {
        error = (e as Error).message;
        break; // unreachable — the deletes wait for the next flush
      }
    }
    try {
      await send(action);
      removeFromOutbox(action.id);
      if (action.kind === "taps") marks = true;
      sent++;
    } catch (e) {
      if (isPermanentRejection(e)) {
        removeFromOutbox(action.id);
        dropped++;
        continue;
      }
      error = (e as Error).message;
      break; // server unreachable or rejecting — stop, retry later
    }
  }
  if (marks) void refreshWords(); // the ledger has them now
  return { sent, dropped, remaining: getOutbox().length, error };
}

let afterFlush: (() => void) | undefined;

/** Flush in the background, then let the shell redraw (main.ts rebuilds the
    queue when you're on it). Never throws, never blocks the caller — views
    call it when they've just queued something the server should hear about
    straight away, e.g. the player handing over a finished sitting
    (2026-09-20). */
export function flushSoon(): void {
  if (!getOutbox().length) return;
  void flushOutbox().then(() => afterFlush?.()).catch(() => {});
}

export function installAutoFlush(onChange?: () => void): void {
  afterFlush = onChange;
  window.addEventListener("online", flushSoon);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") flushSoon();
  });
  flushSoon();
}
