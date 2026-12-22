// The Series and Read pages' shelves: which one a show (or manga) sits on, and in what order.
// Pure — the page (views/series.ts) hands in what the phone knows.
//
//   onphone    at least one episode downloaded (or on its way) — always first
//   ready      curated, nothing on the phone, never started
//   started    some of it watched, nothing on the phone
//   watched    seen to the end; liked ones first
//   disliked   👎 / 👎👎, watched or not — kept, but out of sight
//   preparing  no episode curated yet
//
// Being on the phone beats everything, a 👎 included: what can be played now
// is never hidden.

import { isDone } from "./series";
import type { SeriesGroup } from "./series";
import type { Job, SeriesRating, ViewSegment } from "./types";

export type Shelf = "onphone" | "ready" | "started" | "watched" | "disliked" | "preparing";

export interface ShelfEntry {
  group: SeriesGroup;
  shelf: Shelf;
  rating: SeriesRating | null;
  watched: number; // episodes finished
  onPhone: number; // episodes downloaded
  lastPlayed: string; // ISO start of the last real sitting, "" = never
}

export interface PhoneState {
  hasVideo: (episodeId: string) => boolean;
  downloading: (episodeId: string) => boolean;
  rating: (g: SeriesGroup) => SeriesRating | null;
  finished: ReadonlySet<string>;
  log: ViewSegment[];
}

/** A day's sittings on a show count as watching it from here up. Below it is
    a glance, or an episode opened by mistake. */
const REAL_SITTING_SECS = 300;

/** series slug → start of its last real sitting. Clips plays (source "clip")
    and imports are not somebody sitting down to a show, so only the app's own
    watching counts. */
export function lastPlayedBySeries(jobs: Job[], log: ViewSegment[]): Map<string, string> {
  const seriesOf = new Map(jobs.filter((j) => j.series).map((j) => [j.episode_id, j.series!]));
  const days = new Map<string, { slug: string; secs: number; start: string }>();
  for (const s of log) {
    const slug = seriesOf.get(s.episode_id);
    if (!slug || (s.kind !== "watch" && s.kind !== "read") || (s.source && s.source !== "app")) continue;
    const key = `${slug} ${s.day}`;
    const d = days.get(key) ?? { slug, secs: 0, start: "" };
    d.secs += s.secs;
    if (s.start > d.start) d.start = s.start;
    days.set(key, d);
  }
  const last = new Map<string, string>();
  for (const { slug, secs, start } of days.values())
    if (secs >= REAL_SITTING_SECS && start > (last.get(slug) ?? "")) last.set(slug, start);
  return last;
}

const curated = (j: Job) => j.state === "staged" || j.state === "reconciled";

export function shelve(groups: SeriesGroup[], phone: PhoneState): ShelfEntry[] {
  const last = lastPlayedBySeries(groups.flatMap((g) => g.episodes), phone.log);
  return groups.map((group) => {
    const eps = group.episodes;
    const watched = eps.filter((j) => isDone(j, phone.finished)).length;
    const onPhone = eps.filter((j) => phone.hasVideo(j.episode_id)).length;
    const rating = phone.rating(group);
    const lastPlayed = last.get(group.slug) ?? "";
    const shelf: Shelf =
      onPhone || eps.some((j) => phone.downloading(j.episode_id)) ? "onphone"
      : rating != null && rating < 0 ? "disliked"
      : watched === eps.length ? "watched"
      : watched || lastPlayed ? "started"
      : eps.some(curated) ? "ready"
      : "preparing";
    return { group, shelf, rating, watched, onPhone, lastPlayed };
  });
}

export type ReadySort = "newest" | "easiest" | "shortest" | "title";
export const READY_SORTS: [ReadySort, string][] = [
  ["newest", "newest first"],
  ["easiest", "easiest first"],
  ["shortest", "shortest episodes"],
  ["title", "title A→Z"],
];

function mean(eps: Job[], get: (j: Job) => number | null | undefined): number | null {
  const v = eps.map(get).filter((x): x is number => x != null);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
export const episodeSecs = (g: SeriesGroup) => mean(g.episodes, (j) => j.duration);
export const comprehension = (g: SeriesGroup) => mean(g.episodes, (j) => j.comprehensibility);

/** One shelf's shows in order. `ready` follows the page's sort menu; watched
    puts the best liked first; the rest go by what was last played. */
export function onShelf(entries: ShelfEntry[], shelf: Shelf, sort: ReadySort = "newest"): ShelfEntry[] {
  const title = (a: ShelfEntry, b: ShelfEntry) => a.group.title.localeCompare(b.group.title, "ja");
  const recent = (a: ShelfEntry, b: ShelfEntry) => b.lastPlayed.localeCompare(a.lastPlayed) || title(a, b);
  const added = (e: ShelfEntry) =>
    e.group.episodes.reduce((max, j) => ((j.created_at ?? "") > max ? j.created_at! : max), "");
  const ready: Record<ReadySort, (a: ShelfEntry, b: ShelfEntry) => number> = {
    newest: (a, b) => added(b).localeCompare(added(a)) || title(a, b),
    easiest: (a, b) => (comprehension(b.group) ?? -1) - (comprehension(a.group) ?? -1) || title(a, b),
    shortest: (a, b) => (episodeSecs(a.group) ?? 1e9) - (episodeSecs(b.group) ?? 1e9) || title(a, b),
    title,
  };
  const cmp =
    shelf === "ready" || shelf === "preparing" ? ready[sort]
    : shelf === "watched" ? (a: ShelfEntry, b: ShelfEntry) => (b.rating ?? 0) - (a.rating ?? 0) || recent(a, b)
    : recent;
  return entries.filter((e) => e.shelf === shelf).sort(cmp);
}

export type SeriesKind = "anime" | "drama" | "movie" | "other";
export const KINDS: [SeriesKind, string][] = [
  ["anime", "Anime"],
  ["drama", "Drama"],
  ["movie", "Movies"],
  ["other", "Other"],
];
const FILM_SECS = 3600; // a single episode at least this long is a film

/** Anime, drama, a film or none of them, from the curation's `format` / `genre` labels as
    most of the episodes carry them (single episodes are labelled loosely). */
export function kindOf(g: SeriesGroup): SeriesKind {
  const votes = { anime: 0, drama: 0, other: 0 };
  const only = g.episodes.length === 1 ? g.episodes[0] : null;
  for (const j of g.episodes)
    votes[j.format === "animation" ? "anime" : j.format === "live-action" ? "drama" : "other"]++;
  if (only && !votes.other && (only.duration ?? 0) >= FILM_SECS) return "movie";
  return (["anime", "drama", "other"] as const).reduce((a, b) => (votes[b] > votes[a] ? b : a));
}

const bare = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Does a show of these names answer to what was typed? Spacing and punctuation don't
    count: "akaiito" finds Akai Ito. */
export function matches(query: string, ...names: string[]): boolean {
  const q = bare(query);
  return !q || names.some((n) => bare(n).includes(q));
}
