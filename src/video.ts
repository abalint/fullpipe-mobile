// Episode video: download-then-play (MOBILE.md decoupled pulls — the phone's
// transfers run in the native VideoDownloadService, see downloads.ts; the
// in-webview path here serves the web build). Files land in app-internal storage
// (videos/<episode>.mp4 + .srt sidecar) and play in the in-app player.
// Retained after mark-watched (for rewatch + passive listening) — deletion is
// manual only: swipe-delete on a queue/Listen row (deleteVideo), never
// automatic at close-out.

import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { api } from "./api";
// import cycle with audio.ts is fine — both sides only touch the other's
// exports inside function bodies, never at module init
import { PassiveAudio } from "./audio";
import { cachePrep, getSettings } from "./store";
import type { Definitions, TranscriptDoc } from "./types";

/** Sidecar wire-format generation. Bump when the server starts sending
    materially richer sidecars so refreshSidecars re-pulls episodes that are
    already `curated` (they'd otherwise cache the old shape forever).
    2: /definitions serves every lemma (any-word popup) + repair-gate names.
    3: /definitions adds compound keys (帝王切開, そういう — compounds.ts).
    4: /transcript carries `confirm`, the think-you-know queue for this
       episode (lists.ts) — without a re-pull an old sidecar never goes blue.
    5: phrases as units — /transcript phrases carry their token span + ledger
       status (paint.ts phraseClass), /definitions serves the phrase headwords
       (the popup's phrase layer).
    6: /transcript also places the ledger's tracked phrases live (a compound
       marked from the popup paints on the next open).
    7: one-token headwords (万が一) are no longer served as phrases.
    8: /definitions serves lexical compounds only — particle-led grammar
       patterns (に関して, という), word+glue (本当に) and homophones (し+ない
       as 市内) are gone; a cached sidecar would keep showing them.
    9: manga volumes are rebuilt by the AI read (tools.manga read-apply):
       new sentence track, new bubble line counts, bubble glosses — a
       cached volume must re-pull manga.json + transcript.
   10: manga bubbles carry a box per printed line (`line_boxes`) so the
       overlay sits on the glyphs — a cached volume must re-pull manga.json. */
export const SIDECAR_FORMAT = 10;

export interface VideoRecord {
  path: string;
  subsPath?: string;
  transcriptPath?: string; // tokenized sentence track (absent on old records)
  defsPath?: string; // per-episode JMdict definitions (absent on old records)
  curated?: boolean; // sidecars carry the curate pass (grammar/phrases/defs);
  // false/absent → refreshSidecars retries once curation lands
  format?: number; // SIDECAR_FORMAT at last pull (absent = 1)
  size: number;
  at: string;
}

const key = (ep: string) => `fp.video.${ep}`;
const posKey = (ep: string) => `fp.pos.${ep}`;

/** Resume position, seconds. Cleared with the video / at mark-watched. */
export function getPosition(ep: string): number | null {
  const raw = localStorage.getItem(posKey(ep));
  const n = raw == null ? NaN : Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function savePosition(ep: string, seconds: number): void {
  localStorage.setItem(posKey(ep), String(seconds));
  // mirror into the passive service's native resume store so video watching
  // and audio listening agree on "where you left off" (no-op on web)
  void PassiveAudio.setSavedPosition({
    episodeId: ep,
    positionMs: Math.floor(seconds * 1000),
  }).catch(() => {});
}

/** Save on this side only — for positions that come *from* the native
    service (audio mode's ticks), which keeps its own copy. */
export function savePositionLocal(ep: string, seconds: number): void {
  localStorage.setItem(posKey(ep), String(seconds));
}

/** Re-read the native resume store into ours. The service keeps playing (and
    saving) with the webview paused or dead, so after any stretch away its
    copy is the current one: every save here is mirrored there, never the
    other way round. Call on start and on each return to the foreground.
    Resolves quietly on web / with no plugin. */
export async function pullSavedPositions(): Promise<void> {
  let positions: Record<string, number>;
  try {
    ({ positions } = await PassiveAudio.getSavedPositions());
  } catch {
    return;
  }
  for (const [ep, ms] of Object.entries(positions ?? {})) {
    if (ep.startsWith("__") || typeof ms !== "number") continue;
    if (ms > 0) localStorage.setItem(posKey(ep), String(ms / 1000));
    else localStorage.removeItem(posKey(ep)); // finished in the background
  }
}

export function clearPosition(ep: string): void {
  localStorage.removeItem(posKey(ep));
  void PassiveAudio.setSavedPosition({ episodeId: ep, positionMs: 0 }).catch(() => {});
}

export function getVideoRecord(ep: string): VideoRecord | null {
  try {
    const raw = localStorage.getItem(key(ep));
    return raw ? (JSON.parse(raw) as VideoRecord) : null;
  } catch {
    return null;
  }
}

export function downloadedEpisodes(): { ep: string; rec: VideoRecord }[] {
  const out: { ep: string; rec: VideoRecord }[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)!;
    if (k.startsWith("fp.video.")) {
      const rec = getVideoRecord(k.slice("fp.video.".length));
      if (rec) out.push({ ep: k.slice("fp.video.".length), rec });
    }
  }
  return out;
}

async function ensureVideosDir(): Promise<void> {
  try {
    await Filesystem.mkdir({ path: "videos", directory: Directory.Data, recursive: true });
  } catch {
    /* already exists */
  }
}

/** Where an episode's offline bundle lives (relative to Directory.Data). */
export function videoPaths(ep: string): { vPath: string; sPath: string; tPath: string; dPath: string } {
  return {
    vPath: `videos/${ep}.mp4`,
    sPath: `videos/${ep}.srt`,
    tPath: `videos/${ep}.transcript.json`,
    dPath: `videos/${ep}.definitions.json`,
  };
}

/** The video (and whichever sidecars landed) are on disk — pull the prep
    article into the offline bundle and write the VideoRecord that flips the
    row to ▶ play. Shared by the in-webview download below and the native
    background download (downloads.ts settle). */
export async function finalizeVideoRecord(
  ep: string,
  sidecars: { subsPath?: string; transcriptPath?: string; defsPath?: string },
): Promise<VideoRecord> {
  const { vPath } = videoPaths(ep);
  // prep article into the same offline bundle (localStorage cache — the prep
  // view reads it there). At `prepared` this is the uncurated doc; the queue
  // screen re-caches once curation lands (staged), and the prep view
  // refreshes it on any online open.
  try {
    cachePrep(await api.getPrep(ep));
  } catch {
    /* prep is best-effort */
  }
  const stat = await Filesystem.stat({ path: vPath, directory: Directory.Data });
  const { subsPath, transcriptPath, defsPath } = sidecars;
  const rec: VideoRecord = {
    path: vPath,
    subsPath,
    transcriptPath,
    defsPath,
    curated: transcriptPath
      ? ((await readLocalJson<TranscriptDoc>(transcriptPath))?.curated ?? false)
      : false,
    format: SIDECAR_FORMAT,
    size: stat.size,
    at: new Date().toISOString(),
  };
  localStorage.setItem(key(ep), JSON.stringify(rec));
  return rec;
}

/** In-webview download (web build / tests; the phone goes through the native
    VideoDownloadService via downloads.ts — this path dies with the webview
    when the app is backgrounded). Callers should not use it directly from a
    button: downloads.ts owns the shared progress state. */
export async function downloadVideo(
  ep: string,
  onProgress?: (fraction: number | null, bytes: number) => void,
): Promise<VideoRecord> {
  const { token } = getSettings();
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  const { vPath, sPath, tPath, dPath } = videoPaths(ep);
  // downloadFile doesn't create parent dirs despite recursive:true (ENOENT)
  await ensureVideosDir();

  const videoUrl = api.videoUrl(ep);
  // the progress event is global to the plugin — every download in flight
  // fires every listener — so keep only this file's events
  const listener = onProgress
    ? await Filesystem.addListener("progress", (p) => {
        if (p.url !== videoUrl) return;
        onProgress(p.contentLength ? p.bytes / p.contentLength : null, p.bytes);
      })
    : null;
  try {
    await Filesystem.downloadFile({
      url: videoUrl,
      headers,
      path: vPath,
      directory: Directory.Data,
      recursive: true,
      progress: !!onProgress,
    });
    const sidecar = async (url: string, path: string): Promise<string | undefined> => {
      try {
        await Filesystem.downloadFile({ url, headers, path, directory: Directory.Data, recursive: true });
        return path;
      } catch {
        return undefined; // subs / transcript / definitions are all best-effort
      }
    };
    return await finalizeVideoRecord(ep, {
      subsPath: await sidecar(api.subsUrl(ep), sPath),
      // tokenized sentence track for the in-app player (without it the
      // player falls back to plain SRT cues)
      transcriptPath: await sidecar(api.transcriptUrl(ep), tPath),
      // per-episode dictionary for the any-word popup ({} until the PC has
      // built jmdict.db)
      defsPath: await sidecar(api.definitionsUrl(ep), dPath),
    });
  } finally {
    void listener?.remove();
  }
}

/** Re-download the transcript + definitions sidecars. Videos are usually
    downloaded at `prepared`, before /immerse has curated — so the sidecars
    lack grammar/phrase notes and the curate-authored definitions until this
    runs. Called once curation lands (queue refresh / player open); a no-op
    when the record is already curated AND on the current sidecar format.
    Returns the fresh transcript, or null when nothing was refreshed (no
    record, offline, still uncurated). */
export async function refreshSidecars(ep: string): Promise<TranscriptDoc | null> {
  const rec = getVideoRecord(ep);
  if (!rec || (rec.curated && (rec.format ?? 1) >= SIDECAR_FORMAT)) return null;
  const { token } = getSettings();
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  // stage into .fresh then swap, so a failed download can't truncate the
  // sidecar the player is falling back on
  const tPath = `videos/${ep}.transcript.json`;
  try {
    await Filesystem.downloadFile({
      url: api.transcriptUrl(ep),
      headers,
      path: `${tPath}.fresh`,
      directory: Directory.Data,
      recursive: true,
    });
  } catch {
    return null; // offline / purged server-side — retry on a later trigger
  }
  const doc = await readLocalJson<TranscriptDoc>(`${tPath}.fresh`);
  if (!doc?.sentences?.length) return null;
  await Filesystem.rename({
    from: `${tPath}.fresh`,
    to: tPath,
    directory: Directory.Data,
    toDirectory: Directory.Data,
  });
  const dPath = `videos/${ep}.definitions.json`;
  try {
    await Filesystem.downloadFile({
      url: api.definitionsUrl(ep),
      headers,
      path: dPath,
      directory: Directory.Data,
      recursive: true,
    });
  } catch {
    /* definitions are best-effort, same as at download time */
  }
  localStorage.setItem(
    key(ep),
    JSON.stringify({
      ...rec,
      transcriptPath: tPath,
      defsPath: dPath,
      curated: doc.curated ?? false,
      format: SIDECAR_FORMAT,
    }),
  );
  return doc;
}

/** True when the episode's sidecars predate the current wire format —
    the player should refresh even though the record says `curated`. */
export function sidecarsOutdated(ep: string): boolean {
  const rec = getVideoRecord(ep);
  return !!rec?.transcriptPath && (rec.format ?? 1) < SIDECAR_FORMAT;
}

export async function deleteVideo(ep: string): Promise<void> {
  const rec = getVideoRecord(ep);
  if (rec) {
    // `.part` is the native downloader's in-progress file — clear it too so a
    // deleted episode doesn't resume from stale bytes on a re-download
    for (const p of [rec.path, `${rec.path}.part`, rec.subsPath, rec.transcriptPath, rec.defsPath]) {
      if (!p) continue;
      try {
        await Filesystem.deleteFile({ path: p, directory: Directory.Data });
      } catch {
        /* already gone */
      }
    }
  }
  localStorage.removeItem(key(ep));
  clearPosition(ep);
}

export async function readLocalJson<T>(path: string | undefined): Promise<T | null> {
  if (!path) return null;
  try {
    const { data } = await Filesystem.readFile({
      path,
      directory: Directory.Data,
      encoding: Encoding.UTF8,
    });
    return JSON.parse(data as string) as T;
  } catch {
    return null;
  }
}

/** The downloaded tokenized track, or null when absent/unreadable (older
    download, endpoint missing) — the player then falls back to SRT. */
export function loadLocalTranscript(ep: string): Promise<TranscriptDoc | null> {
  return readLocalJson<TranscriptDoc>(getVideoRecord(ep)?.transcriptPath);
}

/** The downloaded per-episode dictionary, or null (older download / no db). */
export function loadLocalDefinitions(ep: string): Promise<Definitions | null> {
  return readLocalJson<Definitions>(getVideoRecord(ep)?.defsPath);
}

export function fmtSize(bytes: number): string {
  if (bytes > 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes > 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.round(bytes / 1e3)} kB`;
}
