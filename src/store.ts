// Device-local state: settings, per-episode tap marks, the action outbox,
// the prep-doc cache, and the last queue snapshot. All in localStorage —
// persistent in the Capacitor webview, and small (the video is the only big
// artifact; it never goes here).
//
// Outbox semantics (MOBILE.md "Sync semantics"): every server write the app
// can make offline — tap batches, mark-watched, ratings, enqueues — is a
// typed action queued FIFO and flushed opportunistically. Each kind is
// replay-safe server-side (batch_id / review_id dedup, idempotent
// watched/enqueue), so a double-flush after a flaky connection is harmless.

import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import type {
  FollowState,
  Job,
  OutboxAction,
  PrepDoc,
  SeriesRating,
  Stats,
  TapBatch,
  TapEntry,
  TapKind,
  TapMark,
  LookupEntry,
  LookupList,
  EncounterMode,
  ViewSegment,
  JournalEntry,
} from "./types";

export interface Settings {
  serverUrl: string;
  token: string;
  /** Series playlists: when an episode ends, count down into the next one
      (series.ts). Absent = on. */
  autoplayNext?: boolean;
}

const K = {
  settings: "fp.settings",
  taps: (ep: string) => `fp.taps.${ep}`,
  lookups: (ep: string) => `fp.lookups.${ep}`,
  markctx: (ep: string) => `fp.markctx.${ep}`,
  submitted: (ep: string) => `fp.submitted.${ep}`,
  outbox: "fp.outbox",
  deleted: "fp.deleted",
  prep: (ep: string) => `fp.prep.${ep}`,
  prepIndex: "fp.prepIndex",
  jobs: "fp.jobsCache",
  stats: "fp.statsCache",
  viewlog: "fp.viewlog",
  viewopen: "fp.viewlog.open",
  viewdeleted: "fp.viewlog.deleted",
  viewgoal: "fp.viewgoal",
  journal: "fp.journal",
  journaldeleted: "fp.journal.deleted",
};

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value));
}

// ---- settings ----------------------------------------------------------------

export function getSettings(): Settings {
  return read<Settings>(K.settings, { serverUrl: "", token: "" });
}

export function autoplayNext(): boolean {
  return getSettings().autoplayNext !== false;
}

export function saveSettings(s: Settings): void {
  write(K.settings, s);
}

// ---- tap marks (live, per episode) --------------------------------------------
// One store per episode keyed by item: a word by its lemma, a phrase (the
// popup's phrase layer, GRAMMAR.md) by "p:" + headword — the prefix keeps a
// phrase mark off the word paint (blood 血 known ≠ 血が騒ぐ known) and tells
// submitTaps which entries to send with kind "phrase".

const PHRASE_TAP_PREFIX = "p:";
// A grammar point (the popup's grammar layer over a detected unit —
// 〜てしまう under a painted てしまっ) by "g:" + pattern, for the same reason.
const GRAMMAR_TAP_PREFIX = "g:";

export const phraseTapKey = (canonical: string): string => PHRASE_TAP_PREFIX + canonical;
export const isPhraseTapKey = (key: string): boolean => key.startsWith(PHRASE_TAP_PREFIX);
export const phraseFromTapKey = (key: string): string => key.slice(PHRASE_TAP_PREFIX.length);
export const grammarTapKey = (pattern: string): string => GRAMMAR_TAP_PREFIX + pattern;
export const isGrammarTapKey = (key: string): boolean => key.startsWith(GRAMMAR_TAP_PREFIX);
export const grammarFromTapKey = (key: string): string => key.slice(GRAMMAR_TAP_PREFIX.length);

export type TapKeyKind = "word" | "phrase" | "grammar";
/** Which item a tap-store key names, and the bare key (lemma / headword / pattern). */
export function splitTapKey(key: string): { kind: TapKeyKind; item: string } {
  if (isPhraseTapKey(key)) return { kind: "phrase", item: phraseFromTapKey(key) };
  if (isGrammarTapKey(key)) return { kind: "grammar", item: grammarFromTapKey(key) };
  return { kind: "word", item: key };
}

/** What a mark was made on: the item's paint at the time and where it was
    met (subtitle state / page / prep). */
export interface MarkContext {
  painted?: LookupList;
  mode?: EncounterMode;
}

/** The wire entry for one stored mark, with its MarkContext when known. */
export function tapEntry(key: string, mark: TapMark, ctx?: MarkContext): TapEntry {
  const { kind: k, item: lemma } = splitTapKey(key);
  const kind: TapKind = k === "word" ? "" : k;
  if (ctx?.mode) return [lemma, mark, kind, ctx.painted ?? "", ctx.mode];
  if (ctx?.painted) return [lemma, mark, kind, ctx.painted];
  return kind ? [lemma, mark, kind] : [lemma, mark];
}

/** Each marked item's context at its latest mark — the popup passes paint
    and state through cycleTap; the prep doc's plain taps say "prep". */
export function getMarkContext(episodeId: string): Record<string, MarkContext> {
  return read(K.markctx(episodeId), {});
}

export function getTaps(episodeId: string): Record<string, TapMark> {
  return read(K.taps(episodeId), {});
}

/** The mark cycle: (none) → ✓ known → ★ interest → ✗ unknown → (none).
    `from` = the mark the button is showing, when it isn't the stored one (a
    mark since overruled in another episode shows as none). */
export function cycleTap(
  episodeId: string,
  lemma: string,
  painted?: LookupList,
  mode?: EncounterMode,
  from: TapMark | "none" | "stored" = "stored",
): TapMark | undefined {
  const taps = getTaps(episodeId);
  if (from === "none") delete taps[lemma];
  else if (from !== "stored") taps[lemma] = from;
  if (painted || mode) {
    const ctx: MarkContext = {};
    if (painted) ctx.painted = painted;
    if (mode) ctx.mode = mode;
    write(K.markctx(episodeId), { ...getMarkContext(episodeId), [lemma]: ctx });
  }
  if (taps[lemma] === "k") taps[lemma] = "h";
  else if (taps[lemma] === "h") taps[lemma] = "u";
  else if (taps[lemma] === "u") delete taps[lemma];
  else taps[lemma] = "k";
  write(K.taps(episodeId), taps);
  // the latest mark anywhere; cycling back to no mark withdraws it (the
  // server keeps whatever was already submitted)
  const pending = { ...getPendingMarks() };
  if (taps[lemma]) pending[lemma] = { mark: taps[lemma], ep: episodeId };
  else delete pending[lemma];
  write(PENDING_KEY, pending);
  return taps[lemma];
}

// ---- marks the ledger doesn't have yet ------------------------------------------
// The latest mark on each item since the word table (words.ts) was pulled,
// whichever episode it was made in: words.ts lays these over the table, so a
// mark shows everywhere from the moment of the tap. Dropped once a table that
// includes them has arrived.
const PENDING_KEY = "fp.pending";

export interface PendingMark {
  mark: TapMark;
  ep: string;
}
let pendingRaw: string | null = null;
let pendingMarks: Record<string, PendingMark> = {};

export function getPendingMarks(): Readonly<Record<string, PendingMark>> {
  const raw = localStorage.getItem(PENDING_KEY);
  if (raw !== pendingRaw) {
    pendingRaw = raw;
    pendingMarks = read(PENDING_KEY, {});
  }
  return pendingMarks;
}

/** Drop the marks a fresh table covers, unless re-marked meanwhile. */
export function settlePendingMarks(settled: [string, PendingMark][]): void {
  const now = { ...getPendingMarks() };
  for (const [key, was] of settled)
    if (now[key]?.mark === was.mark && now[key].ep === was.ep) delete now[key];
  write(PENDING_KEY, now);
}

export function clearTaps(episodeId: string): void {
  localStorage.removeItem(K.taps(episodeId));
  localStorage.removeItem(K.lookups(episodeId));
  localStorage.removeItem(K.markctx(episodeId));
}

// ---- lookups (popup opens, per episode) ----------------------------------------
// Tapping a word to read it is not a mark: the word stays wherever it is. But
// how many times you look a word up before you ✓ it — and whether it was on a
// list at the time — is the ledger's best hint at when a listed word is really
// known, so every popup open is counted here (by item key, same keys as the
// taps store) and rides in the tap batch as `lookups` (cumulative, so a
// re-sent batch replaces rather than stacks on the server).

export interface LookupCount {
  n: number;
  lists: Partial<Record<LookupList, number>>;
  modes?: Partial<Record<EncounterMode, number>>; // where it was met at each open
}

export function getLookups(episodeId: string): Record<string, LookupCount> {
  return read(K.lookups(episodeId), {});
}

export function recordLookup(
  episodeId: string,
  key: string,
  list: LookupList,
  mode?: EncounterMode,
): void {
  const all = getLookups(episodeId);
  const cur = all[key] ?? { n: 0, lists: {} };
  cur.n += 1;
  cur.lists[list] = (cur.lists[list] ?? 0) + 1;
  if (mode) {
    cur.modes = cur.modes ?? {};
    cur.modes[mode] = (cur.modes[mode] ?? 0) + 1;
  }
  all[key] = cur;
  write(K.lookups(episodeId), all);
}

/** The wire form of the episode's lookups (empty when nothing was opened). */
export function lookupEntries(episodeId: string): LookupEntry[] {
  return Object.entries(getLookups(episodeId)).map(([k, c]) => {
    const { kind: kk, item: lemma } = splitTapKey(k);
    const kind: TapKind = kk === "word" ? "" : kk;
    if (c.modes) return [lemma, c.n, c.lists, kind, c.modes];
    return kind ? [lemma, c.n, c.lists, kind] : [lemma, c.n, c.lists];
  });
}

// ---- submitted baseline (what the last submit froze) --------------------------
// Kept so a reopened prep doc still shows the marks you sent, styled as
// "already submitted", instead of reverting to the un-marked original. It also
// lets the submit button count only *unsent* changes rather than every mark.

export function getSubmitted(episodeId: string): Record<string, TapMark> {
  return read(K.submitted(episodeId), {});
}

export function clearSubmitted(episodeId: string): void {
  localStorage.removeItem(K.submitted(episodeId));
}

/** Marks whose current value differs from what was last submitted — including
    marks cleared since submit. Zero once the current taps == the baseline. */
export function pendingTapCount(episodeId: string): number {
  const taps = getTaps(episodeId);
  const submitted = getSubmitted(episodeId);
  const lemmas = new Set([...Object.keys(taps), ...Object.keys(submitted)]);
  let n = 0;
  lemmas.forEach((l) => {
    if (taps[l] !== submitted[l]) n++;
  });
  return n;
}

// ---- outbox --------------------------------------------------------------------

export function newId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The FIFO action queue. Pre-typed-outbox installs stored bare TapBatch[]
    here — migrate those entries in place on first read. */
export function getOutbox(): OutboxAction[] {
  const raw = read<(OutboxAction | TapBatch)[]>(K.outbox, []);
  if (!raw.some((a) => !("kind" in a))) return raw as OutboxAction[];
  const migrated = raw.map((a) =>
    "kind" in a ? a : ({ id: newId(), kind: "taps", batch: a } as OutboxAction),
  );
  write(K.outbox, migrated);
  return migrated;
}

export function pushAction(action: OutboxAction): void {
  write(K.outbox, [...getOutbox(), action]);
}

/** The episode an action belongs to ("" for enqueues — no episode yet). */
export function actionEpisode(a: OutboxAction): string {
  if (a.kind === "taps") return a.batch.episode_id;
  if (a.kind === "enqueue") return "";
  if (a.kind === "series_rating") return "";
  if (a.kind === "viewtime") return a.segment.episode_id;
  if (a.kind === "viewtime_delete") return "";
  if (a.kind === "journal" || a.kind === "journal_delete") return "";
  // a behaviour event is not the episode's own state: no "pending sync"
  // chip, and deleting the row must not drop the record of having picked it
  if (a.kind === "event") return "";
  return a.episode_id;
}

/** Freeze the episode's current taps into the outbox. The batch is the
    episode's *whole* mark set (the server dedupes per word, so re-sending
    is free), which means an unsent batch for the same episode is strictly
    superseded — it is replaced in place, keeping its FIFO slot ahead of any
    close-out queued after it. An empty batch is still meaningful feedback
    ("no corrections — default selection"). */
export function submitTaps(episodeId: string): TapBatch {
  const taps = getTaps(episodeId);
  const painted = getMarkContext(episodeId);
  const entries = Object.entries(taps).map(([k, m]) => tapEntry(k, m, painted[k]));
  const batch: TapBatch = { episode_id: episodeId, batch_id: newId(), taps: entries };
  const before = getSubmitted(episodeId);
  const changed = new Set(Object.keys(taps).filter((k) => taps[k] !== before[k]));
  const lookups = lookupEntries(episodeId);
  if (lookups.length) batch.lookups = lookups;
  const action: OutboxAction = { id: newId(), kind: "taps", batch };
  const outbox = getOutbox();
  const stale = outbox.findIndex((a) => a.kind === "taps" && a.batch.episode_id === episodeId);
  // the batch being replaced never arrived: what was new in it still is
  const unsent = outbox[stale];
  for (const [item, kind] of (unsent?.kind === "taps" && unsent.batch.changed) || []) {
    const key = kind === "phrase" ? phraseTapKey(item) : kind === "grammar" ? grammarTapKey(item) : item;
    if (taps[key]) changed.add(key);
  }
  if (changed.size) batch.changed = [...changed].map((k): [string, TapKind] => {
    const { kind, item } = splitTapKey(k);
    return [item, kind === "word" ? "" : kind];
  });
  if (stale >= 0) {
    outbox[stale] = action;
    write(K.outbox, outbox);
  } else pushAction(action);
  // Snapshot the sent marks as the new baseline, but DON'T clear the live taps:
  // they stay as the display source of truth so reopening the doc shows what you
  // submitted (styled "committed") instead of a blank, un-marked article.
  write(K.submitted(episodeId), { ...taps });
  return batch;
}

/** Queue a mark-watched for later flush (server unreachable at watch time).
    Replaces a pending one for the episode — the latest cards choice wins. */
export function queueWatched(episodeId: string, cards: boolean): void {
  write(
    K.outbox,
    getOutbox().filter((a) => !(a.kind === "watched" && a.episode_id === episodeId)),
  );
  pushAction({ id: newId(), kind: "watched", episode_id: episodeId, cards });
}

/** Queue a rating review. Replaces a pending unsent review for the episode —
    offline re-rates are UI fiddling, not taste drift; only the last one goes.
    The client-minted review_id makes the eventual POST replay-safe. */
export function queueRating(
  episodeId: string,
  rating: number | null,
  tags: string[],
  axes: Record<string, number> = {},
  follow: FollowState | null = null,
  note = "",
): void {
  write(
    K.outbox,
    getOutbox().filter((a) => !(a.kind === "rating" && a.episode_id === episodeId)),
  );
  pushAction({
    id: newId(),
    kind: "rating",
    episode_id: episodeId,
    rating,
    tags,
    axes,
    follow,
    note,
    review_id: newId(),
  });
}

/** Queue a whole-series thumbs verdict (2026-09-20). Replaces a pending
    unsent one for the series — the taps cycle 👍 ⇄ 👍👍, only the last
    state matters. The client-minted review_id makes the POST replay-safe. */
export function queueSeriesRating(series: string, rating: SeriesRating | null): void {
  write(
    K.outbox,
    getOutbox().filter((a) => !(a.kind === "series_rating" && a.series === series)),
  );
  pushAction({ id: newId(), kind: "series_rating", series, rating, review_id: newId() });
}

/** Queue a passive shelve/un-shelve for later flush (server unreachable at
    watch time). Replaces a pending one for the episode — the latest flag wins.
    Enqueued after the watched action so FIFO lands it once the server has moved
    the row to `watched` (the /passive route 409s otherwise). */
export function queuePassive(episodeId: string, passive: boolean): void {
  write(
    K.outbox,
    getOutbox().filter((a) => !(a.kind === "passive" && a.episode_id === episodeId)),
  );
  pushAction({ id: newId(), kind: "passive", episode_id: episodeId, passive });
}

/** Queue a source for enqueueing (share-sheet/queue box while offline).
    POST /jobs is idempotent by source, so duplicates are dropped here too. */
export function queueEnqueue(source: string): void {
  if (getOutbox().some((a) => a.kind === "enqueue" && a.source === source)) return;
  pushAction({ id: newId(), kind: "enqueue", source });
}

export function removeFromOutbox(actionId: string): void {
  write(
    K.outbox,
    getOutbox().filter((a) => a.id !== actionId),
  );
}

/** Drop an episode's pending actions — a deleted episode must not flush.
    Time entries stay: the minutes were spent whether or not the row
    survives, and the server keeps them without the episode. */
export function removeEpisodeActions(episodeId: string): void {
  write(
    K.outbox,
    getOutbox().filter((a) => a.kind === "viewtime" || actionEpisode(a) !== episodeId),
  );
}

// ---- deletes: local first, the server hears later --------------------------------

/** Delete an episode on the phone's side at once and queue the server's half.
    The row disappears from every list straight away (a tombstone hides it
    from server answers and the cached snapshot until the server has let go
    of it); the outbox carries the DELETE whenever the server is reachable.
    Pending taps / watched / shelf moves for the episode are dropped — a
    deleted episode must not flush them — but a pending rating stays and goes
    first (rate-then-discard keeps the rating server-side). `keepMarks`
    keeps the pending taps too, ahead of the DELETE in the FIFO — a video
    deleted because it was watched (a news clip rolling on, newsclips.ts)
    still counts every ✓ / ★ made in it. */
export function queueDelete(episodeId: string, opts: { keepMarks?: boolean } = {}): void {
  write(
    K.outbox,
    getOutbox().filter(
      (a) =>
        !(
          (!opts.keepMarks && a.kind === "taps" && a.batch.episode_id === episodeId) ||
          ((a.kind === "watched" || a.kind === "passive" || a.kind === "delete") &&
            a.episode_id === episodeId)
        ),
    ),
  );
  pushAction({ id: newId(), kind: "delete", episode_id: episodeId });
  const t = deletedEpisodes();
  t[episodeId] = new Date().toISOString();
  write(K.deleted, t);
}

/** Tombstones: episode id → when it was deleted on the phone. */
export function deletedEpisodes(): Record<string, string> {
  return read<Record<string, string>>(K.deleted, {});
}

/** Bring a row back (the server refused the delete for good). */
export function undoTombstone(episodeId: string): void {
  const t = deletedEpisodes();
  if (!(episodeId in t)) return;
  delete t[episodeId];
  write(K.deleted, t);
}

/** Drop deleted rows from a job list. Given a fresh server answer
    (`fromServer`), tombstones whose row the server no longer has — and whose
    DELETE is no longer pending — are done and forgotten. */
export function withoutDeleted(jobs: Job[], fromServer = false): Job[] {
  const t = deletedEpisodes();
  const ids = Object.keys(t);
  if (!ids.length) return jobs;
  if (fromServer) {
    const present = new Set(jobs.map((j) => j.episode_id));
    const pending = new Set(
      getOutbox().filter((a) => a.kind === "delete").map((a) => (a as { episode_id: string }).episode_id),
    );
    let changed = false;
    for (const id of ids)
      if (!present.has(id) && !pending.has(id)) {
        delete t[id];
        changed = true;
      }
    if (changed) write(K.deleted, t);
  }
  return jobs.filter((j) => !(j.episode_id in t));
}

// ---- pending-action reads (what the UI overlays while unsynced) ----------------

export function pendingWatched(episodeId: string): { cards: boolean } | null {
  const a = getOutbox().find((x) => x.kind === "watched" && x.episode_id === episodeId);
  return a && a.kind === "watched" ? { cards: a.cards } : null;
}

export function pendingPassive(episodeId: string): boolean | null {
  const a = getOutbox().find((x) => x.kind === "passive" && x.episode_id === episodeId);
  return a && a.kind === "passive" ? a.passive : null;
}

export function pendingRating(episodeId: string): {
  rating: number | null;
  tags: string[];
  axes: Record<string, number>;
  follow: FollowState | null;
  note: string;
} | null {
  const a = getOutbox().find((x) => x.kind === "rating" && x.episode_id === episodeId);
  return a && a.kind === "rating"
    ? { rating: a.rating, tags: a.tags, axes: a.axes, follow: a.follow, note: a.note }
    : null;
}

/** The series' unsent thumbs verdict, if one is queued: {rating} (rating
    null = a queued clear), else null when nothing is pending. */
export function pendingSeriesRating(series: string): { rating: SeriesRating | null } | null {
  const a = getOutbox().find((x) => x.kind === "series_rating" && x.series === series);
  return a && a.kind === "series_rating" ? { rating: a.rating } : null;
}

export function pendingEnqueues(): string[] {
  return getOutbox().flatMap((a) => (a.kind === "enqueue" ? [a.source] : []));
}

/** Unsynced workflow actions for the row's "⇪ pending sync" chip. Time
    entries don't count — they're bookkeeping, not a step the row is waiting on. */
export function hasPendingActions(episodeId: string): boolean {
  return getOutbox().some((a) => a.kind !== "viewtime" && actionEpisode(a) === episodeId);
}

/** Human summary for Settings: "2 tap batches · 1 watched · 1 rating". */
export function outboxSummary(): string {
  const counts = new Map<string, number>();
  for (const a of getOutbox()) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
  const label: Record<string, [string, string]> = {
    taps: ["tap batch", "tap batches"],
    watched: ["watched", "watched"],
    rating: ["rating", "ratings"],
    series_rating: ["series rating", "series ratings"],
    enqueue: ["enqueue", "enqueues"],
    passive: ["shelve", "shelves"],
    viewtime: ["time entry", "time entries"],
    viewtime_delete: ["time removal", "time removals"],
    journal: ["journal entry", "journal entries"],
    journal_delete: ["journal removal", "journal removals"],
  };
  return [...counts]
    .map(([k, n]) => `${n} ${label[k][n > 1 ? 1 : 0]}`)
    .join(" · ");
}

// ---- queue snapshot (offline queue screen) --------------------------------------

export function cacheJobs(jobs: Job[]): void {
  write(K.jobs, { at: new Date().toISOString(), jobs });
}

export function getCachedJobs(): { at: string; jobs: Job[] } | null {
  const snap = read<{ at: string; jobs: Job[] } | null>(K.jobs, null);
  return snap && { ...snap, jobs: withoutDeleted(snap.jobs) };
}

// ---- stats snapshot (offline Progress screen) -----------------------------------

export function cacheStats(stats: Stats): void {
  write(K.stats, { at: new Date().toISOString(), stats });
}

export function getCachedStats(): { at: string; stats: Stats } | null {
  return read<{ at: string; stats: Stats } | null>(K.stats, null);
}

// ---- immersion-time log (Progress tab; MOBILE.md — viewing time) ---------------
// Closed playback segments, phone-local for instant display; each one also
// rides the outbox to POST /viewtime so the ledger keeps the history. The
// "open" slot is the in-progress segment's checkpoint — a process kill mid-
// playback loses at most a few seconds (viewtime.ts recovers it on start).

export function getViewLog(): ViewSegment[] {
  return read<ViewSegment[]>(K.viewlog, []);
}

/** Append one closed segment (no-op on a repeated id) and queue it for the
    server. Returns whether it was new. */
export function recordViewSegment(seg: ViewSegment): boolean {
  const log = getViewLog();
  if (log.some((s) => s.id === seg.id)) return false;
  write(K.viewlog, [...log, seg]);
  pushAction({ id: newId(), kind: "viewtime", segment: seg });
  return true;
}

/** Fold in segments the server already holds (GET /viewtime — reinstall
    backfill, the PC's spreadsheet import). No outbox: they came *from* the
    server. Entries deleted here but not yet deleted there stay gone.
    Returns how many were new. */
export function mergeViewSegments(segs: ViewSegment[]): number {
  const log = getViewLog();
  const have = new Set(log.map((s) => s.id));
  const gone = new Set(deletedViewIds());
  const add = segs.filter((s) => !have.has(s.id) && !gone.has(s.id));
  if (add.length) write(K.viewlog, [...log, ...add]);
  return add.length;
}

/** Ids of hand-typed entries removed on this phone — tombstones, so a
    server copy that hasn't caught up yet doesn't resurrect them. */
export function deletedViewIds(): string[] {
  return read<string[]>(K.viewdeleted, []);
}

/** Remove a sitting (the Progress tab's ✕ on a manual entry): drop it from
    the log, withdraw any unsent add for it, tombstone the id, and queue the
    server delete (idempotent there). Returns whether it existed. */
export function deleteViewSegment(id: string): boolean {
  const log = getViewLog();
  if (!log.some((s) => s.id === id)) return false;
  write(K.viewlog, log.filter((s) => s.id !== id));
  write(K.viewdeleted, [...new Set([...deletedViewIds(), id])]);
  write(
    K.outbox,
    getOutbox().filter((a) => !(a.kind === "viewtime" && a.segment.id === id)),
  );
  pushAction({ id: newId(), kind: "viewtime_delete", segment_id: id });
  return true;
}

/** Re-queue local segments the server turned out not to hold (GET /viewtime
    listed `serverIds`) and that aren't already waiting in the outbox — a
    sitting whose POST was dropped as a permanent rejection (e.g. a 404 from
    a server predating the route) gets a second chance rather than staying
    phone-only forever. Returns how many were re-queued. */
export function requeueViewSegments(serverIds: ReadonlySet<string>): number {
  const pending = new Set(
    getOutbox().flatMap((a) => (a.kind === "viewtime" ? [a.segment.id] : [])),
  );
  let n = 0;
  for (const seg of getViewLog()) {
    if (serverIds.has(seg.id) || pending.has(seg.id)) continue;
    pushAction({ id: newId(), kind: "viewtime", segment: seg });
    n++;
  }
  return n;
}

// ---- journal (Journal tab) ------------------------------------------------------
// Free-text entries, phone-local for instant display; every save also rides
// the outbox to POST /journal (an upsert on the id) so the ledger db holds
// the copy that gets backed up. Newest first.

export function getJournal(): JournalEntry[] {
  return read<JournalEntry[]>(K.journal, []).sort((a, b) =>
    b.created_at < a.created_at ? -1 : b.created_at > a.created_at ? 1 : 0,
  );
}

/** Insert or replace one entry and queue it for the server. An unsent save
    of the same entry is withdrawn first — the autosave fires on every
    pause in typing, and only the latest text matters. */
export function saveJournalEntry(entry: JournalEntry): void {
  const log = getJournal().filter((e) => e.id !== entry.id);
  write(K.journal, [...log, entry]);
  write(
    K.outbox,
    getOutbox().filter((a) => !(a.kind === "journal" && a.entry.id === entry.id)),
  );
  pushAction({ id: newId(), kind: "journal", entry });
}

/** Ids of entries removed on this phone — tombstones, so a server copy that
    hasn't caught up yet doesn't resurrect them on the next merge. */
export function deletedJournalIds(): string[] {
  return read<string[]>(K.journaldeleted, []);
}

/** Remove an entry: drop it locally, withdraw any unsent save, tombstone
    the id, queue the server delete. Returns whether it existed. */
export function deleteJournalEntry(id: string): boolean {
  const log = getJournal();
  if (!log.some((e) => e.id === id)) return false;
  write(K.journal, log.filter((e) => e.id !== id));
  write(K.journaldeleted, [...new Set([...deletedJournalIds(), id])]);
  write(
    K.outbox,
    getOutbox().filter((a) => !(a.kind === "journal" && a.entry.id === id)),
  );
  pushAction({ id: newId(), kind: "journal_delete", entry_id: id });
  return true;
}

const REVIEW_KEYS = ["review_text", "review_notes", "reviewed_at", "reviewed_text"] as const;

/** Fold in the server's copy (GET /journal — reinstall backfill): an entry
    we don't have is added, one the server has a newer `updated_at` for is
    replaced; tombstoned ids stay gone, and a local entry with an edit still
    waiting in the outbox is always newer than the server, so it keeps.
    The review is the server's to give (only /journal on the Mac writes
    it), so a newer `reviewed_at` always comes across, whichever side has
    the newer text. No outbox: these came *from* the server. Returns how
    many changed. */
export function mergeJournal(entries: JournalEntry[]): number {
  const log = getJournal();
  const gone = new Set(deletedJournalIds());
  const byId = new Map(log.map((e) => [e.id, e]));
  let n = 0;
  for (const e of entries) {
    if (gone.has(e.id)) continue;
    const have = byId.get(e.id);
    if (!have || have.updated_at < e.updated_at) {
      // server text wins; keep our review if ours is somehow the newer one
      const review = have && (have.reviewed_at ?? "") > (e.reviewed_at ?? "") ? have : e;
      byId.set(e.id, { ...e, ...Object.fromEntries(REVIEW_KEYS.map((k) => [k, review[k] ?? null])) });
      n++;
    } else if ((e.reviewed_at ?? "") > (have.reviewed_at ?? "")) {
      byId.set(e.id, { ...have, ...Object.fromEntries(REVIEW_KEYS.map((k) => [k, e[k] ?? null])) });
      n++;
    }
  }
  if (n) write(K.journal, [...byId.values()]);
  return n;
}

/** Re-queue entries the server turned out not to hold (GET /journal listed
    `serverIds`) and that aren't already waiting in the outbox — a save
    dropped as a permanent rejection gets a second chance instead of staying
    phone-only forever. Returns how many were re-queued. */
export function requeueJournal(serverIds: ReadonlySet<string>): number {
  const pending = new Set(
    getOutbox().flatMap((a) => (a.kind === "journal" ? [a.entry.id] : [])),
  );
  let n = 0;
  for (const e of getJournal()) {
    if (serverIds.has(e.id) || pending.has(e.id)) continue;
    pushAction({ id: newId(), kind: "journal", entry: e });
    n++;
  }
  return n;
}

/** Weekly immersion goal (Progress tab). Hours of ACTIVE watching per
    Sunday→Saturday week — passive listening never counts. Sticks until
    changed. */
export interface ViewGoal {
  hours: number;
}

export const DEFAULT_VIEW_GOAL: ViewGoal = { hours: 40 };

export function getViewGoal(): ViewGoal {
  const g = read<Partial<ViewGoal>>(K.viewgoal, {});
  const hours = Number(g.hours);
  return { hours: Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_VIEW_GOAL.hours };
}

export function saveViewGoal(goal: ViewGoal): void {
  write(K.viewgoal, goal);
}

export function getOpenViewSegment(): ViewSegment | null {
  return read<ViewSegment | null>(K.viewopen, null);
}

export function setOpenViewSegment(seg: ViewSegment | null): void {
  if (seg) write(K.viewopen, seg);
  else localStorage.removeItem(K.viewopen);
}

// ---- prep-doc cache -------------------------------------------------------------
// Prep docs run 80–130 KB of JSON each and localStorage holds ~5 MB of UTF-16
// per origin, so the cache overflowed at ~40 episodes ("Failed to execute
// 'setItem' on 'Storage': … exceeded the quota", 2026-09-06 morning sync).
// Bodies now live on the filesystem (prep/<id>.json, Directory.Data, next to
// the video sidecars); the small index stays in localStorage, and an in-memory
// map keeps getCachedPrep synchronous for the views. hydratePrepCache() loads
// the bodies once at startup; a legacy localStorage body is migrated out (and
// its quota freed) the first time it is read.

const prepMem = new Map<string, PrepDoc>();
const prepPath = (id: string) => `prep/${id}.json`;

async function writePrepFile(doc: PrepDoc): Promise<void> {
  try {
    await Filesystem.writeFile({
      path: prepPath(doc.episode.id),
      directory: Directory.Data,
      data: JSON.stringify(doc),
      encoding: Encoding.UTF8,
      recursive: true,
    });
  } catch {
    /* best-effort — the doc stays in memory for this session and is refetched
       from the server on the next open if it is gone */
  }
}

async function readPrepFile(id: string): Promise<PrepDoc | null> {
  try {
    const { data } = await Filesystem.readFile({
      path: prepPath(id),
      directory: Directory.Data,
      encoding: Encoding.UTF8,
    });
    return JSON.parse(data as string) as PrepDoc;
  } catch {
    return null;
  }
}

/** A body cached by the pre-2026-09-06 build (localStorage). Moves it to the
    filesystem and frees the quota; returns it, or null when none. */
function migrateLegacyPrep(id: string): PrepDoc | null {
  const legacy = read<PrepDoc | null>(K.prep(id), null);
  if (!legacy) return null;
  prepMem.set(id, legacy);
  localStorage.removeItem(K.prep(id));
  void writePrepFile(legacy);
  return legacy;
}

export function cachePrep(doc: PrepDoc): void {
  const id = doc.episode.id;
  prepMem.set(id, doc);
  const idx = read<string[]>(K.prepIndex, []);
  if (!idx.includes(id)) write(K.prepIndex, [...idx, id]);
  localStorage.removeItem(K.prep(id)); // legacy body, if any
  void writePrepFile(doc);
}

export function getCachedPrep(episodeId: string): PrepDoc | null {
  // the index is the source of truth (clearing localStorage forgets the cache)
  if (!cachedPrepIds().includes(episodeId)) return null;
  return prepMem.get(episodeId) ?? migrateLegacyPrep(episodeId);
}

export function cachedPrepIds(): string[] {
  return read<string[]>(K.prepIndex, []);
}

export function deleteCachedPrep(episodeId: string): void {
  prepMem.delete(episodeId);
  localStorage.removeItem(K.prep(episodeId));
  write(
    K.prepIndex,
    cachedPrepIds().filter((id) => id !== episodeId),
  );
  void Filesystem.deleteFile({ path: prepPath(episodeId), directory: Directory.Data }).catch(
    () => {},
  );
}

/** Load every indexed prep body into memory (filesystem, or a legacy
    localStorage body). Call once at startup before the first route so the
    synchronous readers see the offline cache. Missing bodies are simply
    absent — the prep view refetches them online. */
export async function hydratePrepCache(): Promise<void> {
  await Promise.all(
    cachedPrepIds().map(async (id) => {
      if (prepMem.has(id) || migrateLegacyPrep(id)) return;
      const doc = await readPrepFile(id);
      if (doc) prepMem.set(id, doc);
    }),
  );
}
