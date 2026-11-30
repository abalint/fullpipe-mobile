import { Capacitor } from "@capacitor/core";
// Front-page bundles: the newsroom's counterpart to pages.ts. An edition
// (GET /frontpage) is the day's ordered list of items; each item stages three
// small JSON artifacts (block structure, tokenized sentence track, per-item
// dictionary) that land in app-internal storage (news/<episode>.*), so an
// edition pulled over the morning wifi reads fully offline. The edition
// itself is cached in localStorage per day, plus which day was the latest.

import { Directory, Filesystem } from "@capacitor/filesystem";
import { api } from "./api";
import { getSettings } from "./store";
import { readLocalJson } from "./video";
import type {
  Definitions,
  Edition,
  EditionItem,
  NewsDoc,
  NewsForm,
  TranscriptDoc,
  ViewSegment,
} from "./types";

export interface NewsRecord {
  docPath: string;
  transcriptPath: string;
  defsPath?: string;
  at: string;
}

const key = (ep: string) => `fp.news.${ep}`;
const editionKey = (date: string) => `fp.frontpage.${date}`;
const LATEST_KEY = "fp.frontpage.latest";
const OPENED_KEY = "fp.news.opened";

export function getNewsRecord(ep: string): NewsRecord | null {
  try {
    const raw = localStorage.getItem(key(ep));
    return raw ? (JSON.parse(raw) as NewsRecord) : null;
  } catch {
    return null;
  }
}

async function download(url: string, path: string): Promise<void> {
  const { token } = getSettings();
  await Filesystem.downloadFile({
    url,
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    path,
    directory: Directory.Data,
    recursive: true,
  });
}

/** Pull one item's bundle. Structure + tokenized sentences are required;
    definitions are best-effort, as for pages. */
export async function downloadNews(ep: string): Promise<NewsRecord> {
  try {
    await Filesystem.mkdir({ path: "news", directory: Directory.Data, recursive: true });
  } catch {
    /* already exists */
  }
  const docPath = `news/${ep}.news.json`;
  const transcriptPath = `news/${ep}.transcript.json`;
  const defsPath = `news/${ep}.definitions.json`;
  await download(api.newsUrl(ep), docPath);
  await download(api.transcriptUrl(ep), transcriptPath);
  let gotDefs = false;
  try {
    await download(api.definitionsUrl(ep), defsPath);
    gotDefs = true;
  } catch {
    /* definitions are best-effort */
  }
  const rec: NewsRecord = {
    docPath,
    transcriptPath,
    defsPath: gotDefs ? defsPath : undefined,
    at: new Date().toISOString(),
  };
  localStorage.setItem(key(ep), JSON.stringify(rec));
  return rec;
}

// --- pictures ------------------------------------------------------------------
// An item the server has a picture for (`image`, tools.thumbs) shows it beside
// its headline. Kept on the phone like the bundle, so the page looks the same
// offline; until it is here the <img> reads it straight off the server.

const thumbKey = (ep: string) => `fp.news.thumb.${ep}`;

async function downloadThumb(ep: string): Promise<void> {
  const path = `news/${ep}.thumb.jpg`;
  await download(api.newsThumbUrl(ep), path);
  localStorage.setItem(thumbKey(ep), path);
}

/** The picture's address for an <img>, or null when the item has none. */
export async function newsThumbSrc(row: Pick<EditionItem, "id" | "image">): Promise<string | null> {
  if (!row.image) return null;
  const path = localStorage.getItem(thumbKey(row.id));
  if (path) {
    try {
      const { uri } = await Filesystem.getUri({ path, directory: Directory.Data });
      return Capacitor.convertFileSrc(uri);
    } catch {
      /* no native filesystem — fall through to the server */
    }
  }
  return api.newsThumbUrl(row.id);
}

export interface NewsBundle {
  doc: NewsDoc;
  transcript: TranscriptDoc;
  defs: Definitions;
}

/** The item's bundle from disk, downloading it first when it isn't there
    (or when `updatedAt` says the server re-published it since). */
export async function loadNews(ep: string, updatedAt?: string): Promise<NewsBundle> {
  let rec = getNewsRecord(ep);
  if (!rec || (updatedAt && updatedAt > rec.at)) {
    try {
      rec = await downloadNews(ep);
    } catch (e) {
      if (!rec) throw e; // nothing local to fall back on
    }
  }
  const doc = await readLocalJson<NewsDoc>(rec!.docPath);
  const transcript = await readLocalJson<TranscriptDoc>(rec!.transcriptPath);
  if (!doc?.blocks?.length || !transcript?.sentences?.length)
    throw new Error("item bundle incomplete — reopen when the server is reachable");
  const defs = (await readLocalJson<Definitions>(rec!.defsPath)) ?? {};
  return { doc, transcript, defs };
}

/** Pull every item of an edition that isn't on the phone yet, one at a
    time, quietly — so the page reads offline later. Returns how many landed. */
export async function prefetchEdition(items: EditionItem[]): Promise<number> {
  let n = 0;
  for (const it of items) {
    const rec = getNewsRecord(it.id);
    if (isDismissed(it)) continue; // swiped away — not worth the bytes
    if (it.image && !localStorage.getItem(thumbKey(it.id))) {
      try {
        await downloadThumb(it.id);
      } catch {
        /* best-effort: the row falls back to the server's copy */
      }
    }
    if (rec && !(it.updated_at && it.updated_at > rec.at)) continue;
    try {
      await downloadNews(it.id);
      n++;
    } catch {
      return n; // unreachable — stop, the next open tries again
    }
  }
  return n;
}

export function cacheEdition(edition: Edition, isLatest: boolean): void {
  if (!edition.date) return;
  localStorage.setItem(editionKey(edition.date), JSON.stringify(edition));
  if (isLatest) localStorage.setItem(LATEST_KEY, edition.date);
}

export function getCachedEdition(date?: string): Edition | null {
  const day = date ?? localStorage.getItem(LATEST_KEY);
  if (!day) return null;
  try {
    const raw = localStorage.getItem(editionKey(day));
    return raw ? (JSON.parse(raw) as Edition) : null;
  } catch {
    return null;
  }
}

/** Items this phone has opened — the visited-link dimming on the list. Local
    and immediate; the server's `read` (the ledger's finished marker) is the
    record that counts. */
export function openedNews(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(OPENED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

export function markNewsOpened(ep: string): void {
  const s = openedNews();
  if (s.has(ep)) return;
  s.add(ep);
  // newest 600 only: a month of editions, not an ever-growing key
  localStorage.setItem(OPENED_KEY, JSON.stringify([...s].slice(-600)));
}

export const FORM_LABEL: Record<NewsForm, string> = {
  native: "原文",
  written: "作成",
  deep: "特集",
  digest: "意見",
};

// --- swiped-away items -----------------------------------------------------------
// A dismissal is a flag on the edition row (server) mirrored here so it is
// instant and works offline. This phone's own decisions win over the cached
// row; syncDismissals pushes whatever the server has not heard yet.

const DISMISS_KEY = "fp.news.dismissed"; // {id: boolean} — decisions made here

function getDismissals(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(DISMISS_KEY) ?? "{}") as Record<string, boolean>;
  } catch {
    return {};
  }
}

export function isDismissed(row: EditionItem): boolean {
  const local = getDismissals()[row.id];
  return local !== undefined ? local : !!row.dismissed;
}

/** Hide (or restore) an item now; tell the server when it can be reached. */
export function setDismissed(ep: string, dismissed: boolean): void {
  const d = getDismissals();
  d[ep] = dismissed;
  // newest 600 decisions only, like the opened list
  const keys = Object.keys(d);
  for (const k of keys.slice(0, Math.max(0, keys.length - 600))) delete d[k];
  localStorage.setItem(DISMISS_KEY, JSON.stringify(d));
  void api.dismissNews(ep, dismissed).catch(() => {
    /* offline — syncDismissals retries on the next load */
  });
}

/** Push decisions the server's edition does not reflect yet. */
export async function syncDismissals(items: EditionItem[]): Promise<void> {
  const d = getDismissals();
  for (const it of items) {
    const local = d[it.id];
    if (local === undefined || local === !!it.dismissed) continue;
    try {
      await api.dismissNews(it.id, local);
    } catch {
      return; // unreachable — next load
    }
  }
}

// --- how much was read ------------------------------------------------------------
// From this phone's own read sittings (the same records the ledger credits
// from): an item's blocks sit on a pseudo-clock, a sitting's `played` ranges
// are the blocks that were on screen.

const BLOCK_SECS = 30; // tools/news.py BLOCK_SECS

export interface ReadProgress {
  /** item id → how many of its blocks have been on screen */
  blocks: Map<string, number>;
  /** seconds of reading across the given items */
  secs: number;
}

export function readProgress(items: EditionItem[], log: ViewSegment[]): ReadProgress {
  const total = new Map(items.map((it) => [it.id, it.blocks]));
  const seen = new Map<string, Set<number>>();
  let secs = 0;
  for (const seg of log) {
    const n = total.get(seg.episode_id);
    if (n === undefined || seg.kind !== "read") continue;
    secs += seg.secs;
    const set = seen.get(seg.episode_id) ?? new Set<number>();
    for (const [a, b] of seg.played ?? []) {
      const first = Math.floor(a / BLOCK_SECS);
      const last = Math.floor(Math.max(a, b - 0.001) / BLOCK_SECS);
      for (let i = first; i <= last && i < n; i++) set.add(i);
    }
    seen.set(seg.episode_id, set);
  }
  return { blocks: new Map([...seen].map(([id, s]) => [id, s.size])), secs };
}
