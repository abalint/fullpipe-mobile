// Thin client for the fullPipe sync server (MOBILE.md "Server API" table).
// Plain HTTP inside the tailnet; bearer token as belt-and-suspenders.

import type {
  ClipFeed,
  ClipSet,
  BehaviorEvent,
  ConfirmCandidate,
  Definitions,
  Edition,
  EditionItem,
  FollowState,
  ItemKind,
  Job,
  ListName,
  ListWord,
  MangaDoc,
  MangaLibrary,
  MangaVoiceIndex,
  WordTable,
  PrepDoc,
  SeriesRating,
  SeriesLibrary,
  Stats,
  TapBatch,
  TapMark,
  TranscriptDoc,
  UpNext,
  ViewSegment,
  JournalEntry,
  ChatAbout,
  ChatConversation,
  ChatSummary,
} from "./types";
import { getSettings, withoutDeleted } from "./store";
import type { AmbienceCatalog } from "./ambience";

export class ApiError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

function base(): string {
  const url = getSettings().serverUrl.trim().replace(/\/+$/, "");
  if (!url) throw new ApiError("No server URL configured — set it in Settings");
  return url;
}

function withToken(url: string): string {
  const { token } = getSettings();
  return token ? `${url}?t=${encodeURIComponent(token)}` : url;
}

// Every JSON call gets a hard deadline. The server lives on the tailnet and
// answers in well under a second when it's up (the slow work — curation, card
// push, clip cutting — all runs off the request thread server-side), so if a
// call hasn't returned in a few seconds the host is off or unreachable. Without
// this, a dead server means fetch hangs on the OS connect timeout (30–120s on
// Android) and the queue screen sits behind "loading…" the whole time.
// Video downloads don't come through here (they go via Capacitor Filesystem in
// video.ts), so they're never cut off by this deadline.
const REQUEST_TIMEOUT_MS = 6000;

/** fetch() with a timeout. Aborts the request after `ms`; the abort surfaces as
    a network throw (no HTTP status), which callers treat as "unreachable". */
async function fetchWithTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { token } = getSettings();
  const headers: Record<string, string> = {
    ...(init.body ? { "Content-Type": "application/json" } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  let res: Response;
  try {
    res = await fetchWithTimeout(base() + path, { ...init, headers }, REQUEST_TIMEOUT_MS);
  } catch (e) {
    const msg = (e as Error).name === "AbortError"
      ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
      : (e as Error).message;
    throw new ApiError(`Server unreachable (${msg})`);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new ApiError(`${res.status} ${res.statusText}: ${body.slice(0, 200)}`, res.status);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const api = {
  health: () => request<{ ok: boolean }>("/health"),
  // rows deleted on the phone stay hidden until the server has let go of them
  listJobs: () => request<Job[]>("/jobs").then((jobs) => withoutDeleted(jobs, true)),
  getJob: (id: string) => request<Job>(`/jobs/${encodeURIComponent(id)}`),
  enqueue: (source: string) =>
    request<Job>("/jobs", { method: "POST", body: JSON.stringify({ source }) }),
  curate: (id: string) =>
    request<Job>(`/jobs/${encodeURIComponent(id)}/curate`, { method: "POST" }),
  // re-queue a failed Stage-1 job (the Retry button); the worker picks it up
  retryJob: (id: string) =>
    request<Job>(`/jobs/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  // progress dashboard (known counts, freq-band coverage) for the Stats tab
  getStats: () => request<Stats>("/stats"),
  // the exposure-confirmation queue ("we think you know this — do you?")
  getConfirmQueue: () => request<{ candidates: ConfirmCandidate[] }>("/confirm"),
  // answer one: known:true promotes it, known:false snoozes it. The key is
  // typed (word lemma / phrase headword / grammar pattern) — GRAMMAR.md.
  confirmWord: (kind: ItemKind, key: string, known: boolean) =>
    request<{ kind: ItemKind; key: string; known: boolean; status: string | null }>(
      "/confirm", { method: "POST", body: JSON.stringify({ kind, key, known }) }),
  // the ★ want-to-learn list / the should-know window, as review rows
  getWordList: (name: ListName) =>
    request<{ list: ListName; words: ListWord[] }>(`/lists/${name}`),
  // a mark made from a list review (no episode): "k" → known, "h" → ★
  markListWord: (lemma: string, mark: TapMark) =>
    request<{ lemma: string; mark: "k" | "h"; status: string | null; interest: boolean }>(
      "/lists/mark", { method: "POST", body: JSON.stringify({ lemma, mark }) }),
  // shelve a watched episode into the passive-listening collection (or pull
  // it back out) — server-side flag only, artifacts stay put
  setPassive: (id: string, passive: boolean) =>
    request<Job>(`/jobs/${encodeURIComponent(id)}/passive`,
      { method: "POST", body: JSON.stringify({ passive }) }),
  deleteJob: (id: string) =>
    request<{ deleted: string; files_removed: number }>(
      `/jobs/${encodeURIComponent(id)}`, { method: "DELETE" }),
  // several rows in one call (the queue's select mode); a 404 row is "ok"
  deleteJobs: (ids: string[]) =>
    request<{ results: { id: string; ok: boolean; status: number; detail?: string }[] }>(
      "/jobs/delete", { method: "POST", body: JSON.stringify({ ids }) }),
  getPrep: (id: string) => request<PrepDoc>(`/prep/${encodeURIComponent(id)}`),
  postTaps: (batch: TapBatch) =>
    request<{ applied: number; cards_selected?: number | null; duplicate: boolean }>(
      "/taps", { method: "POST", body: JSON.stringify(batch) }),
  // Post-watch survey (SURVEY.md): overall star (null clears) + chips + graded
  // axes + per-channel follow + free note — appended to the taste_events log
  // server-side (re-POST appends a new review; on-read verdict takes the latest).
  // review_id makes the POST replay-safe for outbox re-flushes.
  rate: (
    id: string,
    rating: number | null,
    tags: string[] = [],
    reviewId?: string,
    axes: Record<string, number> = {},
    follow: FollowState | null = null,
    note = "",
  ) =>
    request<{ episode_id: string; rating: number | null; tags: string[] }>(
      `/episodes/${encodeURIComponent(id)}/rating`,
      {
        method: "POST",
        body: JSON.stringify({ rating, tags, axes, follow, note, review_id: reviewId }),
      }),
  // Whole-series thumbs verdict (2026-09-20): -2 👎👎 · -1 👎 · 1 👍 · 2 👍👍 ·
  // null clears. Appended to the ledger's series_taste log; review_id makes
  // outbox replays idempotent. Rides back as `series_rating` on GET /jobs.
  rateSeries: (slug: string, rating: SeriesRating | null, reviewId?: string) =>
    request<{ series: string; rating: SeriesRating | null; duplicate?: boolean }>(
      `/series/${encodeURIComponent(slug)}/rating`,
      { method: "POST", body: JSON.stringify({ rating, review_id: reviewId }) }),
  // cards:false is the disliked-it branch — exposures still activate, deck stays clean.
  // The push itself runs server-side in the background: the response says how many
  // cards were queued; progress/errors land on the queue row (`pushing` → `watched`)
  markWatched: (id: string, cards = true) =>
    request<{
      watched: boolean;
      cards?: { queued?: number; note?: string; pushed?: number; error?: string; deck?: string };
    }>(`/watched/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ cards }) }),
  // immersion-time log (MOBILE.md — viewing time): one closed playback
  // segment per POST, idempotent on the client-minted id; GET hands the
  // whole history back so a reinstalled app can rebuild its local log
  postViewtime: (segment: ViewSegment) =>
    request<{ id: string; duplicate: boolean }>(
      "/viewtime", { method: "POST", body: JSON.stringify(segment) }),
  getViewtime: () => request<{ sessions: ViewSegment[] }>("/viewtime"),
  // drop one sitting (a hand-typed entry removed on the phone); idempotent
  deleteViewtime: (id: string) =>
    request<{ id: string; deleted: boolean }>(`/viewtime/${encodeURIComponent(id)}`,
      { method: "DELETE" }),
  // journal (Journal tab): one entry per POST, an upsert on the client id
  // (autosave re-sends the same id with more text); GET hands the whole
  // journal back so a reinstalled app can rebuild its local copy
  postJournal: ({ id, text, created_at, updated_at }: JournalEntry) =>
    request<{ id: string; updated: boolean }>(
      "/journal", { method: "POST", body: JSON.stringify({ id, text, created_at, updated_at }) }),
  getJournal: () => request<{ entries: JournalEntry[] }>("/journal"),
  // chat (Chat tab): the server hands each message to the conversation's
  // agent session; the answer arrives on getChat (poll `rev` while `busy`)
  listChats: () => request<{ conversations: ChatSummary[] }>("/chat"),
  getChat: (id: string) => request<ChatConversation>(`/chat/${encodeURIComponent(id)}`),
  // `about` on a conversation's first message: what it was opened from
  postChatMessage: (
    chatId: string,
    msg: { id: string; text: string; at: string; about?: ChatAbout },
  ) =>
    request<ChatConversation>(`/chat/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      body: JSON.stringify(msg),
    }),
  deleteJournal: (id: string) =>
    request<{ id: string; deleted: boolean }>(`/journal/${encodeURIComponent(id)}`,
      { method: "DELETE" }),
  // media/artifact URLs carry the token as ?t= too: Filesystem.downloadFile
  // can't always send headers (server media_auth accepts either;
  // tailnet-only traffic, so a query token is fine)
  videoUrl: (id: string) => withToken(`${base()}/video/${encodeURIComponent(id)}`),
  subsUrl: (id: string) => withToken(`${base()}/video/${encodeURIComponent(id)}/subs`),
  transcriptUrl: (id: string) => `${base()}/transcript/${encodeURIComponent(id)}`,
  // full tokenized sentence track (every sentence, start/end + tokens) for the
  // in-app player's subtitle overlay — /prep only ships the i+1 subset
  getTranscript: (id: string) =>
    request<TranscriptDoc>(`/transcript/${encodeURIComponent(id)}`),
  // the list every word is on (words.ts); `rev` = the copy we hold
  getWords: (rev?: number) =>
    request<WordTable | { rev: number; same: true }>(`/words${rev != null ? `?rev=${rev}` : ""}`),
  definitionsUrl: (id: string) => `${base()}/definitions/${encodeURIComponent(id)}`,
  // the newsroom's edition for a day (latest when no date) and one item's
  // block structure (tokens ride in /transcript, like a page)
  getFrontpage: (date?: string) =>
    request<Edition>(`/frontpage${date ? `?date=${encodeURIComponent(date)}` : ""}`),
  newsUrl: (id: string) => `${base()}/news/${encodeURIComponent(id)}`,
  // the item's picture (tools.thumbs; media auth — it is an <img> src too)
  newsThumbUrl: (id: string) => withToken(`${base()}/thumb/${encodeURIComponent(id)}`),
  // what the media server holds that was never ingested (tools.holdings)
  getSeriesLibrary: () => request<SeriesLibrary>("/series/library"),
  // a box set's picture (tools.posters), pulled to a file by posters.ts
  seriesPosterUrl: (slug: string) => withToken(`${base()}/series/${encodeURIComponent(slug)}/poster`),
  // the order autoplay / skip roll through the ready standalone videos in
  getUpNext: () => request<UpNext>("/upnext"),
  // one behaviour event (what was picked, and what else was on offer)
  postEvent: (event: BehaviorEvent) =>
    request<{ id: string; duplicate: boolean }>("/events", {
      method: "POST",
      body: JSON.stringify(event),
    }),
  // the Clips feed: the next clips to swipe through, and one clip's video
  getClips: (limit = 12) => request<ClipFeed>(`/clips?limit=${limit}`),
  // the set the phone should hold, given what it holds unshown (clipstore.ts)
  syncClips: (have: string[], limit: number) =>
    request<ClipSet>("/clips/sync", { method: "POST", body: JSON.stringify({ have, limit }) }),
  // …and the bundles of the ones it lacks, at most 50 a call
  clipBundles: (ids: string[]) =>
    request<ClipFeed>("/clips/bundles", { method: "POST", body: JSON.stringify({ ids }) }),
  clipVideoUrl: (c: { episode_id: string; sentence_idx: number }) =>
    withToken(`${base()}/clips/${encodeURIComponent(c.episode_id)}/${c.sentence_idx}.mp4`),
  // swipe an item off the front page / bring it back (a flag, nothing deleted)
  dismissNews: (id: string, dismissed: boolean) =>
    request<EditionItem>(`/news/${encodeURIComponent(id)}/dismiss`, {
      method: "POST",
      body: JSON.stringify({ dismissed }),
    }),
  // manga volume structure (pages + bubbles as sentence-idx runs; tokens ride
  // in /transcript) and the page scans (media auth — ?t= for downloadFile)
  gameUrl: (id: string) => `${base()}/game/${encodeURIComponent(id)}`,
  mangaUrl: (id: string) => `${base()}/manga/${encodeURIComponent(id)}`,
  getManga: (id: string) => request<MangaDoc>(`/manga/${encodeURIComponent(id)}`),
  mangaPageUrl: (id: string, file: string) =>
    withToken(`${base()}/manga/${encodeURIComponent(id)}/page/${encodeURIComponent(file)}`),
  // the volume's voice track (one ElevenLabs clip per bubble, pre-rendered on
  // the PC — tools/manga_voice.py): the index (404 = no track yet) and the clips
  mangaVoiceUrl: (id: string) => `${base()}/manga/${encodeURIComponent(id)}/voice`,
  getMangaVoice: (id: string) => request<MangaVoiceIndex>(`/manga/${encodeURIComponent(id)}/voice`),
  mangaVoiceClipUrl: (id: string, file: string) =>
    withToken(`${base()}/manga/${encodeURIComponent(id)}/voice/${encodeURIComponent(file)}`),
  // a manga's cover, ingested or only in the library (pulled to a file by posters.ts)
  mangaCoverUrl: (slug: string) => withToken(`${base()}/manga/cover/${encodeURIComponent(slug)}`),
  // the PC's manga library (series → volumes, with queue state) and the
  // picker's "queue these volumes" — the server scans the folder over ssh
  getMangaLibrary: (refresh = false) =>
    request<MangaLibrary>(`/manga/library${refresh ? "?refresh=true" : ""}`),
  ingestManga: (remoteDir: string, volumes: number[]) =>
    request<{ slug: string; title: string; enqueued: string[]; already: string[] }>(
      "/manga/ingest", { method: "POST", body: JSON.stringify({ remote_dir: remoteDir, volumes }) }),
  // background sound for reading (tools/ambience.py): the catalog of loops
  // + mood playlists, and its files by their catalog-relative path
  getAmbience: () => request<AmbienceCatalog>("/ambience"),
  ambienceFileUrl: (file: string) =>
    withToken(`${base()}/ambience/${file.split("/").map(encodeURIComponent).join("/")}`),
  // JMdict entries for every content lemma in the episode (any-word popup);
  // {} until the PC has run `tools.jmdict build`
  getDefinitions: (id: string) =>
    request<Definitions>(`/definitions/${encodeURIComponent(id)}`),
  fetchSubs: async (id: string): Promise<string> => {
    const { token } = getSettings();
    let res: Response;
    try {
      res = await fetchWithTimeout(
        api.subsUrl(id),
        { headers: token ? { Authorization: `Bearer ${token}` } : {} },
        REQUEST_TIMEOUT_MS,
      );
    } catch (e) {
      const msg = (e as Error).name === "AbortError"
        ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
        : (e as Error).message;
      throw new ApiError(`subs unreachable (${msg})`);
    }
    if (!res.ok) throw new ApiError(`subs: ${res.status}`, res.status);
    return res.text();
  },
};
