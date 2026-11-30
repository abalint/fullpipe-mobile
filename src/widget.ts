// The home-screen widget's feed (android FullpipeWidget). Everything the
// widget shows lives in this webview's localStorage, which native code cannot
// read — so the app hands it a compact snapshot whenever it is used: the
// unread headlines of the latest edition, the audio content of the watch
// queue as a ready playlist (file paths — the play button works with the
// webview dead), the videos that are on the phone (with what a card needs
// for its picture) and the clips that are offline.
// Widget taps come back as routes ("#/clips", "#/player/<id>", …).

import { registerPlugin } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { broadcastChain } from "./broadcast";
import { localClipPaths } from "./clipstore";
import { getCachedEdition, isDismissed, openedNews } from "./news";
import { epLabel, finishedEpisodes, isDone } from "./series";
import { getCachedJobs, getSettings, getViewLog } from "./store";
import { isAudioContent, upNextChain } from "./upnext";
import { getPosition, getVideoRecord } from "./video";
import { dayKey } from "./viewtime";
import type { EditionItem, Job, ViewSegment } from "./types";

export interface WidgetHeadline {
  id: string;
  headline: string;
  desk: string;
  urgent: boolean;
  /** The server has a picture for it (GET /thumb/<id>); null = not known yet. */
  image: boolean | null;
}

export interface WidgetShow {
  id: string;
  title: string;
  sub: string;
  /** For the card's picture: the file on the phone (a frame is cut from it
      at `pos`), or better a ready-made thumbnail (YouTube's own). */
  path: string;
  thumb: string;
  pos: number; // resume point, seconds (0 = not started)
  audio: boolean; // audio content — for the ears (upnext.ts)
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
  /** What ▶ plays: the watch queue's audio content, as active listening. */
  audio: { tracks: WidgetTrack[]; speed: number };
  shows: WidgetShow[];
  clips: number;
  clipPath: string; // one offline clip, for the clips card's picture
}

const MAX_HEADLINES = 40;
const MAX_SHOWS = 24;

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
    .map((r) => ({
      id: r.id,
      headline: r.headline,
      desk: r.desk_label || r.desk,
      urgent: !!r.urgent,
      image: r.image ?? null,
    }));
}

const ytThumb = (ep: string): string =>
  /^yt_[A-Za-z0-9_-]{11}$/.test(ep) ? `https://i.ytimg.com/vi/${ep.slice(3)}/hqdefault.jpg` : "";

/** What there is to watch that is already on the phone: whatever is part-way
    first, then the box sets taking turns (one episode each), then the
    standalone videos in the up-next order — audio content last (▶ plays it). */
export function widgetShows(
  jobs: Job[],
  log: ViewSegment[],
  position: (ep: string) => number | null = getPosition,
  has: (ep: string) => boolean = (ep) => !!getVideoRecord(ep),
): WidgetShow[] {
  const finished = finishedEpisodes(jobs, log);
  const series = broadcastChain(jobs, {}, finished, has, 30);
  const firstPerShow = series.filter((j, i) => series.findIndex((k) => k.series === j.series) === i);
  const standalone = upNextChain(jobs, "", "audio").filter((j) => !isDone(j, finished));
  const forEyes = standalone.filter((j) => !isAudioContent(j));
  const forEars = standalone.filter((j) => isAudioContent(j));
  const pool = [...firstPerShow, ...forEyes, ...forEars];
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
      path: "",
      thumb: ytThumb(j.episode_id),
      pos: pos > 5 ? Math.floor(pos) : 0,
      audio: isAudioContent(j),
    };
  });
}

/** What ▶ plays with the app closed: the watch queue's audio content
    (podcasts, radio, anything last followed by ear) that is on the phone —
    the half-heard one first, then the up-next order. Active listening: the
    service logs it as watching, exactly like the player's 🎧 mode. */
export function widgetAudio(
  jobs: Job[],
  log: ViewSegment[],
  position: (ep: string) => number | null = getPosition,
): Job[] {
  const finished = finishedEpisodes(jobs, log);
  const pool = upNextChain(jobs, "", "audio").filter((j) => isAudioContent(j) && !isDone(j, finished));
  const partway = (j: Job) => (position(j.episode_id) ?? 0) > 5;
  return [...pool.filter(partway), ...pool.filter((j) => !partway(j))];
}

/** Seconds of immersion logged today (journal writing is output, not counted). */
export function todaySecs(log: ViewSegment[], day: string): number {
  return log.reduce((n, s) => (s.day === day && s.kind !== "write" ? n + s.secs : n), 0);
}

/** A file in the app's data directory as an absolute path ("" on the web build). */
async function absPath(path: string): Promise<string> {
  try {
    const { uri } = await Filesystem.getUri({ path, directory: Directory.Data });
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return "";
  }
}

async function audioTracks(jobs: Job[], log: ViewSegment[]): Promise<WidgetTrack[]> {
  const out: WidgetTrack[] = [];
  for (const j of widgetAudio(jobs, log)) {
    const rec = getVideoRecord(j.episode_id);
    const path = rec ? await absPath(rec.path) : "";
    if (!path) continue;
    const pos = getPosition(j.episode_id);
    out.push({
      path,
      title: j.title || j.source || j.episode_id,
      episodeId: j.episode_id,
      startMs: pos != null ? Math.floor(pos * 1000) : 0,
    });
  }
  return out;
}

/** One offline clip for the clips card — a different one each day. */
async function clipOfTheDay(paths: string[], day: string): Promise<string> {
  if (!paths.length) return "";
  const n = [...day].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  return absPath(paths[n % paths.length]);
}

export async function buildWidgetSnapshot(): Promise<WidgetSnapshot> {
  const jobs = getCachedJobs()?.jobs ?? [];
  const log = getViewLog();
  const edition = getCachedEdition();
  const opened = openedNews();
  const items = edition?.items ?? [];
  const day = dayKey();
  const { serverUrl, token } = getSettings();
  const shows = widgetShows(jobs, log);
  for (const s of shows) {
    const rec = getVideoRecord(s.id);
    if (rec) s.path = await absPath(rec.path);
  }
  const clipPaths = localClipPaths();
  return {
    at: new Date().toISOString(),
    day,
    todaySecs: todaySecs(log, day),
    server: { url: (serverUrl ?? "").trim().replace(/\/+$/, ""), token: token ?? "" },
    news: { date: edition?.date ?? null, items: widgetHeadlines(items, opened, isDismissed) },
    seen: [...new Set([...opened, ...items.filter(isDismissed).map((r) => r.id)])].slice(-400),
    audio: { tracks: await audioTracks(jobs, log), speed: 1 },
    shows,
    clips: clipPaths.length,
    clipPath: await clipOfTheDay(clipPaths, day),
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

/** Where the article a widget headline asked for waits for the front page. */
export const WIDGET_ARTICLE_KEY = "fp.front.open";
const ARTICLE_WANTED_MS = 10_000;

/** The article a widget headline just asked for, or null. It stays wanted
    for a few seconds instead of being handed over once: the front page can
    be built twice for one tap (the route arrives, then the hash change it
    caused), and the view that took a one-shot request was the one thrown
    away — the article was marked read and the page left closed. */
export function wantedArticle(now = Date.now()): string | null {
  const raw = sessionStorage.getItem(WIDGET_ARTICLE_KEY);
  if (!raw) return null;
  const cut = raw.indexOf("|");
  const at = Number(raw.slice(0, cut));
  if (cut < 0 || !(now - at < ARTICLE_WANTED_MS)) {
    sessionStorage.removeItem(WIDGET_ARTICLE_KEY);
    return null;
  }
  return raw.slice(cut + 1);
}

/** A widget route: "#/front/~/<id>" opens that article on the latest
    edition; anything else is a plain hash. */
export function applyWidgetRoute(route: string, rerender: () => void): void {
  const m = route.match(/^#\/front\/~\/(.+)$/);
  if (m) sessionStorage.setItem(WIDGET_ARTICLE_KEY, `${Date.now()}|${decodeURIComponent(m[1])}`);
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
