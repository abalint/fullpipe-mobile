// The home-screen widget's feed (android FullpipeWidget). Everything the
// widget shows lives in this webview's localStorage, which native code cannot
// read — so the app hands it a compact snapshot whenever it is used: the
// unread headlines of the latest edition, the Listen queue as a ready
// playlist (file paths — the play button works with the webview dead), the
// next videos that are on the phone, and how many clips are offline.
// Widget taps come back as routes ("#/clips", "#/player/<id>", …).

import { registerPlugin } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { broadcastChain } from "./broadcast";
import { localClips } from "./clipstore";
import { getCachedEdition, isDismissed, openedNews } from "./news";
import { epLabel, finishedEpisodes, isDone } from "./series";
import { getCachedJobs, getSettings, getViewLog, pendingPassive } from "./store";
import { upNextChain } from "./upnext";
import { getPosition, getVideoRecord } from "./video";
import { dayKey } from "./viewtime";
import { filterJobs, NO_FILTER, SORT_OPTIONS, sortJobs, type ListFilter, type QueueSort } from "./listfilter";
import type { EditionItem, Job, ViewSegment } from "./types";

export interface WidgetHeadline {
  id: string;
  headline: string;
  desk: string;
  urgent: boolean;
}

export interface WidgetShow {
  id: string;
  title: string;
  sub: string;
}

export interface WidgetTrack {
  path: string; // absolute filesystem path
  title: string;
  episodeId: string;
  startMs: number;
}

export interface WidgetSnapshot {
  at: string;
  day: string; // device-local day `todaySecs` belongs to
  todaySecs: number;
  server: { url: string; token: string };
  news: { date: string | null; items: WidgetHeadline[] };
  /** Headlines never to show: opened or swiped off on this phone. The
      widget refreshes the edition by itself and filters with this. */
  seen: string[];
  listen: { tracks: WidgetTrack[]; speed: number };
  shows: WidgetShow[];
  clips: number;
}

const MAX_HEADLINES = 15;
const MAX_SHOWS = 4;

const fmtMin = (secs: number): string => `${Math.max(1, Math.round(secs / 60))}分`;

/** Unread, undismissed headlines, the urgent ones first. */
export function widgetHeadlines(
  items: EditionItem[],
  opened: ReadonlySet<string>,
  dismissed: (row: EditionItem) => boolean,
): WidgetHeadline[] {
  const fresh = items.filter((r) => !r.read && !opened.has(r.id) && !dismissed(r));
  return [...fresh.filter((r) => r.urgent), ...fresh.filter((r) => !r.urgent)]
    .slice(0, MAX_HEADLINES)
    .map((r) => ({ id: r.id, headline: r.headline, desk: r.desk_label || r.desk, urgent: !!r.urgent }));
}

/** What to watch next that is already on the phone: whatever is part-way
    first, then the box sets taking turns (one episode each), then the
    standalone videos in the up-next order. */
export function widgetShows(
  jobs: Job[],
  log: ViewSegment[],
  position: (ep: string) => number | null = getPosition,
  has: (ep: string) => boolean = (ep) => !!getVideoRecord(ep),
): WidgetShow[] {
  const finished = finishedEpisodes(jobs, log);
  const series = broadcastChain(jobs, {}, finished, has, 30);
  const firstPerShow = series.filter((j, i) => series.findIndex((k) => k.series === j.series) === i);
  const standalone = upNextChain(jobs, "").filter((j) => !isDone(j, finished));
  const pool = [...firstPerShow, ...standalone];
  const partway = (j: Job) => (position(j.episode_id) ?? 0) > 5;
  const ordered = [...pool.filter(partway), ...pool.filter((j) => !partway(j))];
  return ordered.slice(0, MAX_SHOWS).map((j) => {
    const pos = position(j.episode_id) ?? 0;
    const left = j.duration && pos > 5 ? `残り${fmtMin(j.duration - pos)}` : j.duration ? fmtMin(j.duration) : "";
    const what = j.series ? epLabel(j) : j.channel || j.genre || "";
    return {
      id: j.episode_id,
      title: j.series ? j.series_title || j.title || j.episode_id : j.title || j.source || j.episode_id,
      sub: [what, left].filter(Boolean).join(" · "),
    };
  });
}

/** Seconds of immersion logged today (journal writing is output, not counted). */
export function todaySecs(log: ViewSegment[], day: string): number {
  return log.reduce((n, s) => (s.day === day && s.kind !== "write" ? n + s.secs : n), 0);
}

/** The Listen tab's own order: its remembered sort and filter (fp.listen.*). */
function listenJobs(jobs: Job[]): Job[] {
  const savedSort = localStorage.getItem("fp.listen.sort") as QueueSort | null;
  const sort: QueueSort = savedSort && SORT_OPTIONS.some(([v]) => v === savedSort) ? savedSort : "newest";
  let filter: ListFilter = { ...NO_FILTER };
  try {
    const saved = JSON.parse(localStorage.getItem("fp.listen.filter") || "null");
    if (saved && typeof saved === "object") filter = { ...NO_FILTER, ...saved, status: "all" };
  } catch {
    /* corrupt → defaults */
  }
  const passive = jobs.filter((j) => pendingPassive(j.episode_id) ?? !!j.passive);
  return sortJobs(filterJobs(passive, filter), sort);
}

async function listenTracks(jobs: Job[]): Promise<WidgetTrack[]> {
  const out: WidgetTrack[] = [];
  for (const j of listenJobs(jobs)) {
    const rec = getVideoRecord(j.episode_id);
    if (!rec) continue;
    try {
      const { uri } = await Filesystem.getUri({ path: rec.path, directory: Directory.Data });
      const pos = getPosition(j.episode_id);
      out.push({
        path: decodeURIComponent(new URL(uri).pathname),
        title: j.title || j.source || j.episode_id,
        episodeId: j.episode_id,
        startMs: pos != null ? Math.floor(pos * 1000) : 0,
      });
    } catch {
      /* no native filesystem (web build) */
    }
  }
  return out;
}

export async function buildWidgetSnapshot(): Promise<WidgetSnapshot> {
  const jobs = getCachedJobs()?.jobs ?? [];
  const log = getViewLog();
  const edition = getCachedEdition();
  const opened = openedNews();
  const items = edition?.items ?? [];
  const day = dayKey();
  const { serverUrl, token } = getSettings();
  return {
    at: new Date().toISOString(),
    day,
    todaySecs: todaySecs(log, day),
    server: { url: (serverUrl ?? "").trim().replace(/\/+$/, ""), token: token ?? "" },
    news: { date: edition?.date ?? null, items: widgetHeadlines(items, opened, isDismissed) },
    seen: [...new Set([...opened, ...items.filter(isDismissed).map((r) => r.id)])].slice(-400),
    listen: {
      tracks: await listenTracks(jobs),
      speed: Number(localStorage.getItem("fp.listen.speed")) || 1,
    },
    shows: widgetShows(jobs, log),
    clips: localClips().count,
  };
}

interface WidgetPlugin {
  update(opts: { snapshot: string }): Promise<void>;
  getPendingRoute(): Promise<{ route?: string | null }>;
  addListener(event: "route", cb: (data: { route: string }) => void): Promise<unknown>;
}

const Widget = registerPlugin<WidgetPlugin>("Widget");

let timer: ReturnType<typeof setTimeout> | undefined;

/** Hand the widget a fresh snapshot (debounced; inert on the web build). */
export function pushWidget(delayMs = 1500): void {
  clearTimeout(timer);
  timer = setTimeout(() => {
    void buildWidgetSnapshot()
      .then((s) => Widget.update({ snapshot: JSON.stringify(s) }))
      .catch(() => {});
  }, delayMs);
}

/** Key the front page reads once: the article a widget headline asked for. */
export const WIDGET_ARTICLE_KEY = "fp.front.open";

/** A widget route: "#/front/~/<id>" opens that article on the latest
    edition; anything else is a plain hash. */
export function applyWidgetRoute(route: string, rerender: () => void): void {
  const m = route.match(/^#\/front\/~\/(.+)$/);
  if (m) sessionStorage.setItem(WIDGET_ARTICLE_KEY, decodeURIComponent(m[1]));
  const hash = m ? "#/front" : route;
  if (location.hash === hash) rerender();
  else location.hash = hash;
}

export function installWidget(rerender: () => void): void {
  const go = (route?: string | null) => {
    if (route && route.startsWith("#/")) applyWidgetRoute(route, rerender);
  };
  void Widget.addListener("route", (d) => go(d.route)).catch(() => {});
  void Widget.getPendingRoute()
    .then((d) => go(d.route))
    .catch(() => {});
  // keep the widget current: at start, on every change of view, and when the
  // app is left (that is the state the home screen should show)
  pushWidget(3000);
  window.addEventListener("hashchange", () => pushWidget());
  document.addEventListener("visibilitychange", () => pushWidget(document.visibilityState === "hidden" ? 0 : 1500));
}
