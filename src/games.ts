// Visual novels (tools.game): the game itself runs in the app's own engine
// screen (GameActivity), with this app's word layer over it (game-overlay.ts).
// Here: the native launcher, and the per-day script bundles the layer needs —
// structure + tokenized sentences + dictionary — pulled once, read offline.

import { Capacitor, registerPlugin } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { api } from "./api";
import { getSettings } from "./store";
import { readLocalJson, SIDECAR_FORMAT } from "./video";
import { mergeRanges } from "./viewtime";
import type { Job, TranscriptDoc, ViewSegment } from "./types";

export interface GamePlugin {
  /** What this phone holds of a game; `engine` false = a build without it. */
  state(o: { slug: string }): Promise<{ engine: boolean; dir: string; files: { name: string; size: number }[] }>;
  launch(o: { slug: string }): Promise<void>;
}
export const Game = registerPlugin<GamePlugin>("Game");

export interface GameMessage { id: string; text: string; lead: number; voice: string | null; ruby: [number, number, string][] }
export interface GamePage {
  n: number;
  messages: GameMessage[];
  /** Sentence → the characters it owns: [message no, offset, length]. */
  sents: { idx: number; spans: [number, number, number][] }[];
}
/** GET /game/{id} — one scene script (an in-game day). */
export interface GameDoc {
  episode_id: string;
  slug: string;
  day: number;
  title: string;
  series_title: string;
  page_secs: number;
  page_count: number;
  built_at: string;
  pages: GamePage[];
}

/** One day's bundle on the phone. The urls are the files through the
    webview's file bridge: the game screen has no Capacitor of its own. */
export interface GameRecord {
  slug: string;
  title: string;
  docUrl: string;
  transcriptUrl: string;
  defsUrl?: string;
  curated: boolean;
  format: number;
  at: string;
}

const PREFIX = "fp.game.";

export function getGameRecord(ep: string): GameRecord | null {
  try {
    return JSON.parse(localStorage.getItem(PREFIX + ep) ?? "null") as GameRecord | null;
  } catch {
    return null;
  }
}

export function gameRecords(): { ep: string; rec: GameRecord }[] {
  const out: { ep: string; rec: GameRecord }[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k?.startsWith(PREFIX)) continue;
    const ep = k.slice(PREFIX.length);
    const rec = getGameRecord(ep);
    if (rec) out.push({ ep, rec });
  }
  return out.sort((a, b) => (a.ep < b.ep ? -1 : 1));
}

/** Pull a day's bundle. Everything lands under fresh names first and is
    swapped in whole, so a dropped connection never breaks a working day. */
export async function downloadGameDay(ep: string): Promise<GameRecord> {
  const base = `games/${ep}`;
  const { token } = getSettings();
  const get = (url: string, name: string) =>
    Filesystem.downloadFile({
      url,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      path: `${base}/${name}.fresh`,
      directory: Directory.Data,
      recursive: true,
    });
  try {
    await Filesystem.mkdir({ path: base, directory: Directory.Data, recursive: true });
  } catch {
    /* already there */
  }
  await get(api.gameUrl(ep), "game.json");
  await get(api.transcriptUrl(ep), "transcript.json");
  const doc = await readLocalJson<GameDoc>(`${base}/game.json.fresh`);
  const transcript = await readLocalJson<TranscriptDoc>(`${base}/transcript.json.fresh`);
  if (!doc?.pages?.length || !transcript?.sentences?.length) throw new Error("the game's script isn't ready on the server");
  let defs = true;
  try {
    await get(api.definitionsUrl(ep), "definitions.json");
  } catch {
    defs = false; // best-effort, as for every other bundle
  }
  const swap = async (name: string): Promise<string> => {
    const to = `${base}/${name}`;
    await Filesystem.rename({ from: `${to}.fresh`, to, directory: Directory.Data, toDirectory: Directory.Data });
    const { uri } = await Filesystem.getUri({ path: to, directory: Directory.Data });
    return Capacitor.convertFileSrc(uri);
  };
  const rec: GameRecord = {
    slug: doc.slug,
    title: `${doc.series_title} — ${doc.title}`,
    docUrl: await swap("game.json"),
    transcriptUrl: await swap("transcript.json"),
    defsUrl: defs ? await swap("definitions.json") : getGameRecord(ep)?.defsUrl,
    curated: transcript.curated ?? false,
    format: SIDECAR_FORMAT,
    at: new Date().toISOString(),
  };
  localStorage.setItem(PREFIX + ep, JSON.stringify(rec));
  return rec;
}

const READY = ["prepared", "curating", "staged", "reconciled", "watched"];

/** Does this day's bundle need a pull? Missing, from before its curation, or
    an older sidecar shape. */
export function needsPull(job: Job): boolean {
  if (job.kind !== "game" || !READY.includes(job.state)) return false;
  const rec = getGameRecord(job.episode_id);
  if (!rec || rec.format < SIDECAR_FORMAT) return true;
  return !rec.curated && ["staged", "reconciled", "watched"].includes(job.state);
}

/** Share of a day's script that has been on screen, 0–1, from the phone's own
    time log. Page clock, so the wall-clock seconds say nothing here. */
export function shareSeen(ep: string, log: ViewSegment[]): number {
  const ranges: [number, number][] = [];
  let dur = 0;
  for (const s of log) {
    if (s.episode_id !== ep || s.kind !== "game") continue;
    dur = Math.max(dur, s.duration ?? 0);
    ranges.push(...(s.played ?? []));
  }
  if (!dur) return 0;
  ranges.sort((a, b) => a[0] - b[0]);
  return Math.min(1, mergeRanges(ranges, 0).reduce((n, [a, b]) => n + b - a, 0) / dur);
}
