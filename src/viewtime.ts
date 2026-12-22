// Immersion-time recording (MOBILE.md — viewing time). Two kinds of time,
// kept apart: active watching in the in-app player and passive listening in
// the native background service. The player feeds a ViewRecorder from its
// timeupdate ticks; the service keeps its own log (the webview is dead with
// the screen off) which importListenLog() drains into the same store.
//
// What counts: wall-clock seconds the media was actually advancing. A
// rewound stretch counts again (it was watched again); a seek, a pause, a
// buffering stall count nothing. Speed is folded out (10 media-minutes at
// 1.25× = 8 minutes of your time). `reached` vs `duration` records whether
// the episode was finished. `played` is the list of media ranges the
// sitting actually played — the server credits a word's exposure from the
// ranges that cover its line, so 2 % watched is the words in that 2 %.
// Segments are per sitting, split at midnight so every second lands on the
// device-local day it was spent in.

import { PassiveAudio } from "./audio";
import {
  getOpenViewSegment,
  newId,
  recordViewSegment,
  setOpenViewSegment,
} from "./store";
import type { SubState, ViewKind, ViewSegment, ViewSource } from "./types";

// --- calendar ---------------------------------------------------------------

/** Device-local calendar day, YYYY-MM-DD. */
export function dayKey(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A day key as local midnight. */
export function dayDate(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(day: string, n: number): string {
  const d = dayDate(day);
  d.setDate(d.getDate() + n);
  return dayKey(d);
}

/** The Sunday on or before `day` — weeks run Sunday → Saturday. */
export function weekStart(day: string): string {
  return addDays(day, -dayDate(day).getDay());
}

// --- recorder ---------------------------------------------------------------

/** A media jump bigger than this between ticks is a seek, not playback. */
const MAX_TICK_SECS = 2;
/** Checkpoint the open segment this often (accrued seconds) — the cost of a
    process kill mid-playback. */
const CHECKPOINT_SECS = 5;
/** The server's PLAY_ACTIVATION_FRACTION (ledger/ledgerctl.py): once the
    sitting's played seconds pass this much of the episode's length the row
    counts as finished. Mirrored here so the recorder can hand the sitting
    over the moment it crosses — plays are summed server-side, so splitting
    the sitting in two costs nothing (2026-09-20). */
const FINISHED_FRACTION = 0.8;

export interface RecorderOpts {
  episodeId: string;
  title: string;
  kind: ViewKind;
  /** The subtitle state right now — each counted tick's seconds land under
      it (segment.modes), so a sitting says how much was watched with subs
      on, keyword-only, or off. */
  state?: () => SubState;
  /** A segment was handed off mid-sitting (split() — the finished threshold
      or the end of the video). The player flushes the outbox from here so
      the server hears about this episode before the next one starts
      (2026-09-20). */
  onSplit?: () => void;
  now?: () => Date; // injectable clock (tests: midnight rollover)
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Accrues one playback surface's time into segments. Feed every position
    tick; call reanchor() when a seek starts; close() when leaving. Lazy: the
    segment opens on the first counted tick, so a player that's opened and
    never played records nothing. */
export class ViewRecorder {
  private seg: ViewSegment | null = null;
  private lastPos: number | null = null;
  private sinceCheckpoint = 0;
  /** Seconds played since this recorder opened — across splits, so the
      finished threshold sees the whole sitting. */
  private playedSecs = 0;
  private handedOffFinished = false;

  constructor(private readonly opts: RecorderOpts) {}

  /** Playback is at `pos` (media seconds), running at `rate`. */
  tick(pos: number, rate = 1, duration?: number): void {
    const now = this.opts.now?.() ?? new Date();
    const today = dayKey(now);
    if (this.seg && this.seg.day !== today) this.close(); // midnight: new day's segment
    const prev = this.lastPos;
    this.lastPos = pos;
    if (prev == null) return; // (re)anchoring — nothing to measure against yet
    const delta = pos - prev;
    if (delta <= 0 || delta > MAX_TICK_SECS) return; // rewind / seek: nothing played between ticks
    if (!this.seg) {
      this.seg = {
        id: newId(),
        episode_id: this.opts.episodeId,
        title: this.opts.title,
        kind: this.opts.kind,
        day: today,
        start: now.toISOString(),
        secs: 0,
        reached: pos,
        duration: null,
        played: [],
      };
    }
    // extend the open range when this tick continues it (prev is where the
    // last counted tick left off); a rewind or a seek — prev isn't the open
    // range's end — opens a new range from prev
    const ranges = (this.seg.played ??= []);
    const open = ranges[ranges.length - 1];
    if (open && Math.abs(open[1] - prev) < 1e-6) open[1] = pos;
    else ranges.push([prev, pos]);
    const secs = delta / (rate > 0 ? rate : 1);
    this.seg.secs += secs;
    const state = this.opts.state?.();
    if (state) {
      this.seg.modes = this.seg.modes ?? {};
      this.seg.modes[state] = (this.seg.modes[state] ?? 0) + secs;
    }
    if (pos > this.seg.reached) this.seg.reached = pos;
    if (duration != null && Number.isFinite(duration) && duration > 0) this.seg.duration = duration;
    this.playedSecs += secs;
    this.sinceCheckpoint += delta;
    if (this.sinceCheckpoint >= CHECKPOINT_SECS) this.checkpoint();
    // crossing the finished bar: hand the sitting over now so the queue row
    // flips while you're still here, not on the first tap in the next
    // episode. Once per player-open — a long rewatch doesn't re-split.
    const dur = this.seg?.duration;
    if (!this.handedOffFinished && dur && this.playedSecs / dur >= FINISHED_FRACTION) {
      this.handedOffFinished = true;
      this.split();
    }
  }

  /** A seek is underway: the next tick re-anchors instead of counting the jump. */
  reanchor(): void {
    this.lastPos = null;
  }

  /** Persist the open segment now (app going to background). */
  checkpoint(): void {
    this.sinceCheckpoint = 0;
    if (this.seg) setOpenViewSegment(this.seg);
  }

  /** End the sitting. Anything under a second of playback is noise. */
  close(): void {
    this.lastPos = null;
    this.record();
  }

  /** Hand the open segment to the log/outbox now and keep counting — unlike
      close() the playback anchor survives, so the next tick continues the
      sitting in a fresh segment instead of losing a beat. Segments are
      additive server-side (exposure is per played range, the finished marker
      is the summed seconds), so one sitting arriving as two is harmless —
      close() already splits at midnight. True when something was recorded
      (2026-09-20). */
  split(): boolean {
    const recorded = this.record();
    if (recorded) this.opts.onSplit?.();
    return recorded;
  }

  /** Write the open segment out (≥1 s of playback, rounded, ranges merged)
      and clear the slot. Shared by close() and split(). */
  private record(): boolean {
    const seg = this.seg;
    this.seg = null;
    this.sinceCheckpoint = 0;
    setOpenViewSegment(null);
    if (!seg || seg.secs < 1) return false;
    const modes = seg.modes &&
      Object.fromEntries(Object.entries(seg.modes).map(([k, v]) => [k, round1(v as number)]));
    const played = mergeRanges(seg.played ?? []);
    return recordViewSegment({ ...seg, secs: round1(seg.secs), reached: round1(seg.reached),
      ...(modes ? { modes } : {}), ...(played.length ? { played } : {}) });
  }

  /** The in-progress segment (tests / diagnostics). */
  get current(): ViewSegment | null {
    return this.seg;
  }
}

/** Tidy a sitting's played ranges for the wire: rounded to 0.1 s, and a
    range that merely continues the previous one (a pause, a stall, a
    sub-tick hiccup — its start within a beat of the last end) folds into
    it. Overlaps are kept apart on purpose: a rewound stretch was watched
    twice. Exported for tests. */
export function mergeRanges(ranges: [number, number][], joinGap = 0.5): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of ranges) {
    const last = out[out.length - 1];
    if (last && a >= last[1] - 1e-6 && a - last[1] <= joinGap) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out.map(([a, b]) => [round1(a), round1(b)]);
}

/** App start: a checkpointed segment still in the open slot means the
    process died mid-playback — keep what it had accrued. */
export function recoverOpenSegment(): boolean {
  const seg = getOpenViewSegment();
  if (!seg) return false;
  setOpenViewSegment(null);
  return seg.secs >= 1 && recordViewSegment(seg);
}

/** Pull the native service's closed listening segments into the local log
    (+ outbox), then ack them so the service drops its copies. `open` is the
    sitting still running in the service (display only — it lands in the
    log when the track closes). Best-effort: on the web build / with the
    plugin missing it's a no-op. */
export async function importListenLog(): Promise<{ added: number; open: ViewSegment | null }> {
  let entries: ViewSegment[];
  let open: ViewSegment | undefined;
  try {
    ({ entries, open } = await PassiveAudio.getListenLog());
  } catch {
    return { added: 0, open: null };
  }
  let added = 0;
  if (entries?.length) {
    // a service segment of kind "watch" is the player's 🎧 handoff: screen
    // off, no subtitles — its whole time is the `audio` state
    for (const e of entries) {
      const seg = e.kind === "watch" && !e.modes ? { ...e, modes: { audio: e.secs } } : e;
      if (recordViewSegment(seg)) added++;
    }
    try {
      await PassiveAudio.clearListenLog({ ids: entries.map((e) => e.id) });
    } catch {
      /* re-imported next time; recordViewSegment dedupes on id */
    }
  }
  return { added, open: open ?? null };
}

// --- page time: the Journal tab -----------------------------------------------

/** Persist the open sitting at most this often (accrued seconds). */
const WRITE_CHECKPOINT_SECS = 5;

export interface WriteRecorderOpts {
  episodeId?: string; // "journal"
  title?: string;
  /** "write" (the Journal tab) unless the page is one that is read — the
      front page's headline list records its wall-clock time as "read". */
  kind?: ViewKind;
  now?: () => Date;
}

/** Wall-clock time on a page as one sitting (ViewSegment, kind "write" —
    output, no episode, no played ranges). Every second the page is on
    screen with the app in the foreground counts — typing, rereading, going
    over the reviews alike; there is no idle cutoff, the screen lock is the
    stop. start() when the page comes on screen, pause()/resume() around the
    app going to the background, checkpoint() now and then (a process kill
    keeps what was accrued), close() when leaving. Tidy like the other
    recorders: under a second is noise, a sitting splits at midnight. */
export class WriteRecorder {
  private seg: ViewSegment | null = null;
  private since: number | null = null; // ms the current run started

  constructor(private readonly opts: WriteRecorderOpts = {}) {}

  private nowMs(): number {
    return (this.opts.now?.() ?? new Date()).getTime();
  }

  /** The page is on screen: the clock runs from now. */
  start(): void {
    if (this.since == null) this.since = this.nowMs();
  }

  /** Bank the current run into the sitting and restart the run (if `keep`). */
  private settle(keep: boolean): void {
    if (this.since == null) return;
    const now = this.opts.now?.() ?? new Date();
    const secs = Math.max(0, (now.getTime() - this.since) / 1000);
    this.since = keep ? now.getTime() : null;
    if (secs <= 0) return;
    if (this.seg && this.seg.day !== dayKey(now)) this.flush(); // midnight: a new day's sitting
    if (!this.seg) {
      this.seg = {
        id: newId(),
        episode_id: this.opts.episodeId ?? "journal",
        title: this.opts.title ?? "Journal",
        kind: this.opts.kind ?? "write",
        day: dayKey(now),
        start: now.toISOString(),
        secs: 0,
        reached: 0,
        duration: null,
      };
    }
    this.seg.secs += secs;
  }

  /** Persist what has accrued so far (called on a timer by the page). */
  checkpoint(): void {
    this.settle(true);
    if (this.seg && this.seg.secs >= WRITE_CHECKPOINT_SECS) setOpenViewSegment(this.seg);
  }

  /** The app left the foreground — stop the clock. */
  pause(): void {
    this.settle(false);
    if (this.seg) setOpenViewSegment(this.seg);
  }

  resume(): void {
    this.start();
  }

  private flush(): void {
    const seg = this.seg;
    this.seg = null;
    setOpenViewSegment(null);
    if (!seg || seg.secs < 1) return;
    recordViewSegment({ ...seg, secs: Math.round(seg.secs * 10) / 10 });
  }

  /** End the sitting: the open run is banked and the segment recorded. */
  close(): void {
    this.settle(false);
    this.flush();
  }

  /** The in-progress sitting (tests / diagnostics). */
  get current(): ViewSegment | null {
    return this.seg;
  }
}

// --- aggregation for the Progress tab ----------------------------------------

export interface EpisodeTime {
  episode_id: string;
  title: string;
  kind: ViewKind;
  secs: number;
  reached: number;
  duration: number | null;
  source: ViewSource;
  ids: string[]; // the sittings folded into this row (a manual row is one)
}

/** How a day's sittings fold into rows: app sittings by episode + kind;
    imported sheet rows by title + kind (one spreadsheet line = one show);
    hand-typed entries never merge, so each keeps its own ✕. */
function rowKey(s: ViewSegment): string {
  if (s.source === "manual") return `m:${s.id}`;
  if (s.source === "import") return `i:${s.kind}:${s.title}`;
  return `${s.episode_id}|${s.kind}`;
}

export interface DayTime {
  day: string;
  watch: number;
  listen: number;
  read: number; // the manga reader — active, kept apart from watching
  write: number; // the Journal tab — output, kept apart from all input
  game: number; // visual novels — active, tallied on their own
  episodes: EpisodeTime[]; // longest first
}

export interface WeekTime {
  start: string; // Sunday
  end: string; // Saturday
  watch: number;
  listen: number;
  read: number;
  write: number;
  game: number;
  days: DayTime[]; // newest first
}

/** Fold segments into weeks (Sun→Sat) → days → per-episode rows, newest
    first at every level. Only days/weeks with time appear. */
export function groupWeeks(segs: ViewSegment[]): WeekTime[] {
  const days = new Map<string, DayTime>();
  const rows = new Map<string, EpisodeTime>(); // `${day}#${rowKey}` → row
  for (const s of segs) {
    let d = days.get(s.day);
    if (!d) days.set(s.day, (d = { day: s.day, watch: 0, listen: 0, read: 0, write: 0, game: 0, episodes: [] }));
    d[s.kind ?? "watch"] += s.secs;
    const key = `${s.day}#${rowKey(s)}`;
    let e = rows.get(key);
    if (!e) {
      e = {
        episode_id: s.episode_id, title: s.title, kind: s.kind,
        secs: 0, reached: 0, duration: null, source: s.source ?? "app", ids: [],
      };
      rows.set(key, e);
      d.episodes.push(e);
    }
    e.ids.push(s.id);
    e.secs += s.secs;
    if (s.reached > e.reached) e.reached = s.reached;
    if (s.duration != null && (e.duration == null || s.duration > e.duration)) e.duration = s.duration;
    if (!e.title && s.title) e.title = s.title;
  }
  const weeks = new Map<string, WeekTime>();
  for (const d of days.values()) {
    d.episodes.sort((a, b) => b.secs - a.secs);
    const start = weekStart(d.day);
    let w = weeks.get(start);
    if (!w) weeks.set(start, (w = { start, end: addDays(start, 6), watch: 0, listen: 0, read: 0, write: 0, game: 0, days: [] }));
    w.watch += d.watch;
    w.listen += d.listen;
    w.read += d.read;
    w.write += d.write;
    w.game += d.game;
    w.days.push(d);
  }
  const out = [...weeks.values()];
  for (const w of out) w.days.sort((a, b) => (a.day < b.day ? 1 : -1));
  out.sort((a, b) => (a.start < b.start ? 1 : -1));
  return out;
}

/** Where the week stands against the goal. `openDays` counts today through
    Saturday (today is still open); `perDaySecs` is the even pace over them
    to land on the goal, 0 once it's met. */
export interface GoalStatus {
  goalSecs: number;
  doneSecs: number;
  leftSecs: number;
  openDays: number;
  perDaySecs: number;
  met: boolean;
}

export function goalStatus(doneSecs: number, goalHours: number, today: string): GoalStatus {
  const goalSecs = goalHours * 3600;
  const leftSecs = Math.max(0, goalSecs - doneSecs);
  const openDays = 7 - dayDate(today).getDay(); // Sun=0 → 7 … Sat=6 → 1
  return {
    goalSecs,
    doneSecs,
    leftSecs,
    openDays,
    perDaySecs: leftSecs > 0 ? leftSecs / openDays : 0,
    met: leftSecs <= 0,
  };
}

/** A hand-typed sitting (listening or watching done outside the app). */
export function manualSegment(
  day: string,
  minutes: number,
  kind: ViewKind,
  what = "",
): ViewSegment {
  return {
    id: newId(),
    episode_id: "manual",
    title: what.trim() || (kind === "listen" ? "listening outside the app" : kind === "read" ? "reading outside the app" : kind === "write" ? "writing outside the app" : "watching outside the app"),
    kind,
    day,
    start: new Date().toISOString(),
    secs: Math.round(minutes * 60),
    reached: 0,
    duration: null,
    source: "manual",
  };
}

/** Did the sitting(s) get to the end? Within the last 10 s counts (the same
    bar the player's resume position uses). null = length unknown. */
export function completion(e: { reached: number; duration: number | null }): number | null {
  if (e.duration == null || e.duration <= 0) return null;
  if (e.reached >= e.duration - 10) return 1;
  return Math.min(1, Math.max(0, e.reached / e.duration));
}

/** "0m" · "<1m" · "12m" · "1h 05m". */
export function fmtDur(secs: number): string {
  const m = Math.round(secs / 60);
  if (m === 0) return secs > 0 ? "<1m" : "0m";
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return h ? `${h}h ${String(mm).padStart(2, "0")}m` : `${mm}m`;
}
