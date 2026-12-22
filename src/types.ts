// Shapes shared with the PC side. Prep-doc fields mirror fullPipe/render
// (template.html DATA); job lifecycle mirrors MOBILE.md.

export type JobState =
  | "queued"
  | "downloading"
  | "transcribing"
  | "tokenizing"
  | "prepared"
  | "curating"
  | "staged"
  | "pushing"
  | "watched"
  | "reconciled"
  | "failed";

export interface Job {
  episode_id: string;
  source: string;
  title?: string;
  /** "page" rows (page_ id prefix server-side) and "manga" rows (manga_ —
      a volume from the PC library, tools.manga) live on the Read tab and are
      read, not played; absent (pre-pages server) means episode. Manga rows
      also carry series / series_title / ep_no (the volume number). */
  kind?: "episode" | "page" | "manga" | "game";
  state: JobState;
  passive?: boolean; // shelved into the passive-listening collection
  /** A short news clip paired with a front-page article (server tools.news
      attach): Stage 1 only, never curated. Reached from its article's video
      button; kept out of the main video lists (the Queue tab folds them into
      one collapsed section). */
  light?: boolean;
  progress?: number; // 0..1 within the current state, if the worker reports it
  progress_msg?: string | null; // live narration ("pushing card 3/12")
  rating?: number | null; // 1-5 overall star from the ledger; null/absent = unrated
  tags?: string[]; // taste chips on the latest review (RATING_TAGS slugs)
  axes?: Record<string, number>; // survey axes 1-5 (SURVEY.md): topic_pull, presenter, …
  follow?: FollowState | null; // per-channel intent, decoupled from the star
  /** /immerse's curation labels off the ledger's episode row (English,
      categorical: documentary · vlog · explainer · comedy · interview …).
      null/absent until the episode has been curated. */
  genre?: string | null;
  format?: string | null; // production style (talking-head · live-action · podcast …)
  channel?: string | null; // yt-dlp provenance
  /** Box-set episodes ingested on the PC (tools.series — MOBILE.md "Series"):
      the series slug, its display title, and this episode's playlist order.
      Absent on everything else. Grouped + ordered by series.ts; swipe-delete
      on these rows is phone-local (the PC keeps video + derived data). */
  series?: string | null;
  series_title?: string | null;
  ep_no?: number | null;
  /** The whole box set's thumbs verdict (2026-09-20; ledger series_taste):
      -2 👎👎 · -1 👎 · 1 👍 · 2 👍👍 · null unrated. Rides on every episode
      of the series; series episodes carry no per-episode survey. */
  series_rating?: SeriesRating | null;
  duration?: number | null; // runtime in seconds, once Stage 1 has artifacts
  comprehensibility?: number | null; // coverage's token_comprehensibility, 0..1
  error?: string | null;
  created_at?: string;
  updated_at?: string;
}

/** Annotated prose: [chunk, reading|null] pairs, pre-tokenized on the PC. */
export type Segs = [string, string | null][];

export interface Token {
  s: string; // surface
  r?: string | null; // reading (kana), only where furigana applies
  l?: string; // lemma
  c?: number | boolean; // content word (tappable)
  k?: number | boolean; // known per ledger
  f?: number; // corpus freq rank (absent = not in the corpus / old sidecar)
  t?: number; // ASR-aligned start time, absolute seconds (ASR episodes only)
}

export interface Sentence {
  start: number;
  end?: number;
  tokens: Token[];
}

/** A grammar point on one sentence (GRAMMAR.md — token-anchored units):
    a taxonomy pattern the server's matcher found, with the token span of
    the attachment (てしまっ under 食べ) and the ledger's status snapshot —
    its own item with its own mark, like a phrase. A curate-tagged pattern
    the matcher could not place rides along without a span (a line note). */
export interface SentenceGrammar {
  pattern: string;
  start?: number; // token span [start, end) — absent when unplaced / old sidecars
  end?: number;
  status?: "unknown" | "learning" | "known"; // ledger status when pulled
  note?: string; // curate form_note (or a proposal's gloss)
  proposed?: boolean; // novel pattern awaiting taxonomy review
}

/** Gloss + JLPT tier of a taxonomy pattern (transcript `grammar_points`). */
export interface GrammarPoint {
  gloss: string | null;
  level: number | null;
}

/** A multi-word expression on one sentence (GRAMMAR.md) — its own ledger
    item, independent of the words inside it: all of 血 / が / 騒ぐ can be
    known while 血が騒ぐ is not. The player paints the span as one unit and
    the popup gives it its own mark. */
export interface SentencePhrase {
  canonical: string; // JMdict headword = the ledger key
  surface?: string; // as it appears in the line
  start?: number; // token span [start, end) within the sentence — absent when
  end?: number; //   the server couldn't place it (or on old sidecars)
  status?: "unknown" | "learning" | "known"; // ledger status when pulled
}

/** One subtitle cue for the player: a prep-shaped sentence with timing. */
export interface TranscriptSentence {
  idx: number;
  start: number;
  end: number;
  cls?: string; // coverage classification (i_plus_1/…) — absent on old sidecars
  tokens: Token[];
  grammar?: SentenceGrammar[]; // curated line context — absent until curation
  phrases?: SentencePhrase[];
  /** The curate pass's plain-English meaning of the whole line (manga
      pass `lines`: hard / slangy bubbles) — the popup's foot. */
  gloss?: string;
}

/** GET /transcript/{id} — every sentence, unlike prep's i+1 subset. */
export interface TranscriptDoc {
  episode_id: string;
  /** The curate pass has run: grammar/phrase notes (and curate-authored
      definitions) are included. Absent/false → sidecar refresh will retry. */
  curated?: boolean;
  /** Gloss + level for every grammar pattern on any line (the popup's
      grammar layer) — absent on old sidecars. */
  grammar_points?: Record<string, GrammarPoint>;
  candidates?: string[]; // ranked high-value lemmas (absent on old sidecars)
  /** The ledger's "we think you know this" queue, narrowed to the lemmas
      that appear here (absent on old sidecars) — painted blue in the player
      and the page reader (src/lists.ts). */
  confirm?: string[];
  /** The standing "want to learn" set (★ in any episode), same narrowing —
      painted purple everywhere (paint.ts interestFor). */
  interest?: string[];
  /** "You should know this": the most frequent corpus words not yet known,
      same narrowing — painted green (absent on old sidecars). */
  should_know?: string[];
  sentences: TranscriptSentence[];
}

/** The one list a word / phrase / grammar pattern is on (words.ts). */
export type WordList = "known" | "confirm" | "interest" | "should_know" | "unknown";

/** GET /words — item → list; an item that is absent is unknown. */
export interface WordTable {
  rev: number;
  words: Record<string, WordList>;
  phrases: Record<string, WordList>;
  grammar: Record<string, WordList>;
}

/** One JMdict sense/entry, compact wire form (tools/jmdict.py). */
export interface DictSense {
  pos: string[];
  g: string[]; // english glosses
}
export interface DictEntry {
  k: string[]; // kanji forms
  r: string[]; // readings
  s: DictSense[];
  ai?: boolean; // curate-authored (no JMdict entry existed), not EDRDG
}

/** GET /definitions/{id} — lemma → JMdict entries for the episode's words. */
export type Definitions = Record<string, DictEntry[]>;

/** One block of a front-page item (server tools/news.py): the headline, the
    simple-Japanese summary, a "why this matters" note, a body paragraph or
    one reaction. `lines` are runs of sentence idxs into the transcript, as
    page posts are. A reaction says whose Japanese it is: `native` true =
    written in Japanese by its author, false = translated by the newsroom. */
export type NewsRole = "headline" | "summary" | "note" | "body" | "reaction";
export interface NewsBlock {
  role: NewsRole;
  lines: number[][];
  site?: string;
  native?: boolean;
  camp?: string;
  url?: string;
  author?: string;
}

export interface NewsSource {
  title?: string;
  url: string;
  lang?: string;
}

export type NewsForm = "native" | "written" | "deep" | "digest";

/** GET /news/{id} — one item's reader structure; tokens ride in /transcript.
    Blocks sit on a pseudo-clock (`page_secs` each), as manga pages do, so a
    read sitting's `played` ranges are the blocks that were on screen. */
export interface NewsDoc {
  episode_id: string;
  date: string;
  desk: string;
  desk_label: string;
  form: NewsForm;
  headline: string;
  urgent: boolean;
  story: string | null;
  video: string | null;
  origin: { site?: string; url?: string } | null;
  sources: NewsSource[];
  page_secs: number;
  block_count: number;
  duration: number;
  published_at: string;
  blocks: NewsBlock[];
}

/** One row of an edition (GET /frontpage). */
export interface EditionItem {
  id: string;
  desk: string;
  desk_label?: string;
  form: NewsForm;
  headline: string;
  urgent: boolean;
  story?: string | null;
  video?: string | null;
  blocks: number;
  chars: number;
  known_share: number;
  /** The server has a picture for the item (GET /thumb/<id>, tools.thumbs):
      true · false · null/absent = not looked for yet. */
  image?: boolean | null;
  added_at: string;
  /** set when the server re-published the item (a correction) */
  updated_at?: string;
  /** the ledger's finished marker for the item */
  read?: boolean;
  /** swiped off the front page (reversible; files and ledger untouched) */
  dismissed?: boolean;
}

/** GET /frontpage — the newsroom's edition for a day. `status` is the
    nightly run's own line; `dates` every edition on the server, newest first. */
export interface Edition {
  date: string | null;
  status: string | null;
  built_at?: string;
  items: EditionItem[];
  dates?: string[];
}

/** One speech bubble (mokuro text block) on a manga page: its box in page
    pixels, writing direction, OCR font size, the character count of each
    printed line, and its sentences as a run of idxs into /transcript. The
    reader lays the transcript's tokens back into the lines, invisible,
    over the original art — colour washes + taps land on the printed words. */
export interface MangaBlock {
  box: [number, number, number, number]; // x1, y1, x2, y2
  vertical: boolean;
  font_size: number;
  lines: number[];
  sents: number[];
  /** mokuro's raw block index on the page — the voice track's clips key on
      (page, k); absent on old sidecars. */
  k?: number;
  /** One box per printed line (mokuro's line polygons), same order as
      `lines` — present when they pair one-to-one with the read; the
      reader then lays each line on its own glyphs (manga-layout lineStyle). */
  line_boxes?: [number, number, number, number][];
}

export interface MangaPage {
  n: number;
  file: string;
  w: number;
  h: number;
  blocks: MangaBlock[];
}

/** One pre-rendered bubble clip of a volume's voice track (tools/manga_voice.py
    index.json): the file under /manga/{id}/voice/{file}, the bubble's
    sentences (idxs into /transcript — the reader maps a tapped sentence
    back to its clip), who says it and how long it runs. */
export interface MangaVoiceClip {
  file: string;
  page: number;
  k: number;
  sents: number[];
  speaker: string | null;
  voice?: string | null;
  ms?: number | null;
  bytes?: number | null;
}

export interface MangaVoiceIndex {
  episode_id: string;
  built_at: string;
  model?: string;
  clips: MangaVoiceClip[];
  bytes?: number;
}

/** GET /manga/{id} — the reader structure of one volume (tools.manga). */
export interface MangaDoc {
  episode_id: string;
  slug: string;
  title: string;
  series_title: string;
  vol_no: number;
  label?: string;
  reading: "rtl" | "ltr";
  /** Pseudo-seconds per page: sentence.start = page index × page_secs, so a
      sitting's played ranges (viewtime) say which pages were read. */
  page_secs: number;
  page_count: number;
  pages: MangaPage[];
}

/** GET /manga/library — the PC's manga folder, with queue state per volume. */
export interface MangaLibraryVolume {
  vol_no: number;
  label: string;
  pages: number;
  id: string;
  state: JobState | null;
}

export interface MangaLibrarySeries {
  name: string;
  slug: string; // the one it was ingested under, else from the folder's name
  ingested: boolean;
  remote_dir: string;
  /** Empty when the ingested volumes were put together from a folder of
      chapters: its own numbers are not volumes. */
  volumes: MangaLibraryVolume[];
}

export interface MangaLibrary {
  root: string;
  scanning: boolean; // the server is still walking the folders
  series: MangaLibrarySeries[];
}

export interface GlossEntry {
  lemma: string;
  reading?: string;
  gloss?: string;
  gloss_segs?: Segs;
  note_segs?: Segs;
  recurrence?: number;
}

export interface FocalPoint {
  word: string;
  why?: string;
  why_segs?: Segs;
}

export interface PrepDoc {
  episode: { id: string; title?: string };
  stats: {
    token_comprehensibility: number;
    total_sentences: number;
    i_plus_1: number;
    reinforcement: number;
    [k: string]: number;
  };
  curate?: {
    synopsis?: string;
    synopsis_segs?: Segs;
    focal_points?: FocalPoint[];
  };
  glossary: GlossEntry[];
  iplus1: { lemma: string; reading?: string; sentence_idx: number }[];
  reinforcement: number[];
  sentences_by_idx: Record<string, Sentence>;
}

/** One frequency band in the Stats view: of the `total` most common corpus
    lemmas (show-penetration rank), how many are known. */
export interface FreqBand {
  band: number;
  known: number;
  total: number;
}

/** The three tracked item kinds (GRAMMAR.md — one ledger, three item kinds). */
export type ItemKind = "word" | "phrase" | "grammar";

/** GET /stats — the Progress tab's ledger dashboard. `known`/`learning` and
    the freq bands stay words-only; phrases/grammar ride as sibling counts. */
export interface Stats {
  known: number;
  learning: number;
  episodes_watched: number;
  episodes_total: number;
  cards_minted: number;
  needs_review: number;
  confirm_candidates: number; // items to confirm, ALL kinds (banner count)
  words_encountered: number; // distinct lemmas ever exposed
  want_to_learn: number; // standing high-interest set not yet known
  should_know?: number; // the should-know window (100 most frequent unknowns) — absent on older servers
  freq_bands: FreqBand[];
  evidence_by_source: Record<string, number>;
  // sibling axes — absent on pre-grammar servers
  phrases_known?: number;
  phrases_learning?: number;
  phrases_confirm_candidates?: number;
  grammar_known?: number;
  grammar_learning?: number;
  grammar_confirm_candidates?: number;
  grammar_proposed?: number;
  media?: MediaStats; // watching / reading / listening side by side — absent on older servers
}

/** One medium's share of the immersion record (GET /stats → media): the
    time log, the word sightings credited to it, the popup opens and marks
    made there, and the status changes its evidence tipped. */
export interface MediumStats {
  sittings: number;
  hours: number;
  app_hours?: number; // …of which the app's own sittings (the ones that credit words)
  words_per_hour?: number | null; // density: words seen per app hour
  episodes: number; // distinct episodes the app recorded a sitting on
  // reading only (episodes.page_words × the reader's page spans)
  pages_read?: number; // distinct pages ever shown
  pages_turned?: number; // a page once per sitting it was shown in
  words_read?: number; // words on the pages each sitting showed
  chars_read?: number;
  words_per_minute?: number | null;
  chars_per_minute?: number | null;
  // writing only (the Journal tab — output, no words met)
  entries?: number; // journal entries
  chars_written?: number; // their text, whitespace dropped
  reviewed?: number; // entries /journal has reviewed at their current text
  words_seen: number; // token sightings credited to this medium
  unique_words: number; // distinct words met here
  only_here: number; // …met here and nowhere else
  unique_known: number; // …met here and known now
  first_met: number; // words whose first credited sighting was here
  first_met_known: number; // …of which known now
  lookups: number; // popup opens made here
  unique_looked_up: number;
  marked_known: number;
  marked_unknown: number;
  marked_interest: number;
  became_known: number; // status changes to known tipped by evidence made here
  became_learning: number;
  became_known_30d: number;
}

/** Marks / status changes made outside any medium: a list review, the
    confirm queue (with its own yes / not-yet counts), a bulk import. */
export interface OffMediumStats {
  marked_known: number;
  marked_unknown: number;
  marked_interest: number;
  became_known: number;
  became_learning: number;
  became_known_30d: number;
  confirmed?: number;
  deferred?: number;
}

/** One day (or one volume, or the all-time total) of reading: distinct pages
    shown, words / chars on them, wall-clock minutes, and the speed over the
    minutes whose pages had counts (a volume not yet stamped reads with no
    speed). `wpm` / `cpm` are null when nothing measured. */
export interface ReadingPoint {
  day?: string;
  episode_id?: string;
  title?: string | null;
  sittings: number;
  pages?: number;
  pages_read?: number;
  pages_turned?: number;
  page_count?: number | null;
  words: number;
  chars: number;
  minutes: number;
  minutes_measured: number;
  wpm: number | null;
  cpm: number | null;
}

export interface MediaStats {
  media: { watch: MediumStats; read: MediumStats; listen: MediumStats; write?: MediumStats; game?: MediumStats }; // write / game absent on older servers
  elsewhere: { list: OffMediumStats; confirm: OffMediumStats; import: OffMediumStats };
  since_days: number;
  reading?: { days: ReadingPoint[]; volumes: ReadingPoint[]; total: ReadingPoint }; // absent on older servers
}

/** One row in the confirm queue: an item whose watched exposures cleared the
    bar, awaiting a human "do you know this?" (GET /confirm). `lemma` is the
    typed key (word lemma / phrase headword / grammar pattern). */
export interface ConfirmCandidate {
  lemma: string;
  kind?: ItemKind; // absent on pre-grammar servers ⇒ word
  reading?: string | null;
  reading_segs?: Segs; // furigana over kanji only ([surface, reading|null] pairs)
  pos?: string | null;
  freq_rank?: number | null;
  exposure_count: number;
  episode_spread: number;
  seen_active?: number; // times seen: occurrences × player plays over watched episodes
  seen_passive?: number; // times heard on the Listen tab (counted apart, never feeds θ)
  seen_by_mode?: Partial<Record<EncounterMode | "read" | "unknown", number>> | null; // times seen split by subtitle state ("read" = the manga reader)
  lookups?: number; // popup opens with no mark, all episodes
  lookups_listed?: number; // …of which while the word sat on a list
  confirm_score?: number | null; // the adaptive scorer's P(known), once fitted
  episodes: string[]; // watched-episode titles it turned up in
  senses?: DictEntry[]; // JMdict glosses (word/phrase), when jmdict.db exists
  // grammar rows only:
  pattern?: string;
  level?: number | null; // JLPT tier 5=N5 … 1=N1
  gloss?: string | null;
}

/** The other two global word lists, reviewable like the confirm queue (GET
    /lists/{name}): `interest` = the standing ★ want-to-learn set, `should_know`
    = the most frequent words not yet known. Rows share the confirm-queue word
    shape so one card renders all three. */
export type ListName = "interest" | "should_know";
export type ListWord = ConfirmCandidate;

/** "k" = I know this (ledger evidence) · "h" = high interest (card priority).
    Unknown needs no mark — candidates are presumed unknown. */
/** ✓ known · ★ high interest · ✗ unknown ("I don't know this" — takes a word
    the ledger / sidecar calls known back out of the known set; everything
    else — blue if its exposures already qualify, green if it is frequent —
    follows from that on the server). */
export type TapMark = "k" | "h" | "u";

/** One mark: [lemma, mark] for a word, [headword, mark, "phrase"] for a
    multi-word expression marked from the popup's phrase layer (the server
    records it on the phrase item, never on the words inside it). A fourth
    element carries what the item was painted as when the mark was made
    ("" kind = word) — the ledger stores it with the claim's snapshot. */
export type TapKind = "phrase" | "grammar" | "";
export type TapEntry =
  | [string, TapMark]
  | [string, TapMark, "phrase" | "grammar"]
  | [string, TapMark, TapKind, LookupList]
  | [string, TapMark, TapKind, LookupList | "", EncounterMode];

/** What a word was painted as when its popup opened: a list (blue
    think-you-know / ★ interest / green should-know), plain known, or nothing. */
export type LookupList = "confirm" | "interest" | "should_know" | "known" | "none";

/** The player's subtitle state: full subs, keyword lines only, hidden, or the
    🎧 audio handoff (screen off). Seconds per state ride on a sitting. */
export type SubState = "on" | "kw" | "off" | "audio";

/** Where a word was met when it was looked up or marked: a player state,
    the Listen tab, a 5ch page, the prep doc. */
export type EncounterMode = SubState | "listen" | "page" | "prep" | "manga" | "game";

/** One item's popup opens in an episode, cumulative: [key, n, {list: n}] for
    a word, with a trailing "phrase" for a phrase-layer headword. Sent whole
    with every batch; the server replaces the row rather than stacking. */
export type LookupEntry =
  | [string, number, Partial<Record<LookupList, number>>]
  | [string, number, Partial<Record<LookupList, number>>, "phrase" | "grammar"]
  | [string, number, Partial<Record<LookupList, number>>, TapKind,
     Partial<Record<EncounterMode, number>>];

export interface TapBatch {
  episode_id: string;
  batch_id: string;
  taps: TapEntry[];
  /** Popup opens without a mark — a "what was that?" is tracked, never judged. */
  lookups?: LookupEntry[];
  /** [item, kind] of the marks in `taps` made since the last batch — the rest
      are the episode's earlier ones, re-sent. */
  changed?: [string, TapKind][];
}

/** Channel follow intent (SURVEY.md §4a) — a per-channel signal, not a video
    verdict. `block` is a hard veto; `more` keeps a channel a strong recommender
    seed even when the video that earned it was mediocre. */
export type FollowState = "block" | "less" | "neutral" | "more";

/** Where playback time was spent: the in-app player (active watching) or
    the background passive-audio service (passive listening). Kept apart —
    they are different kinds of exposure. */
/** watch = the player (active) · listen = background audio (passive) ·
    read = the manga reader (active, tallied on its own). */
/** watch = the player · listen = the background service · read = the manga
    reader · write = the Journal tab (2026-10-11: output time, wall-clock on
    the page while the tab is on screen, no episode, credits nothing). */
/** … · game = a visual novel in the app's own engine (active, its own tally). */
export type ViewKind = "watch" | "listen" | "read" | "write" | "game";

/** Where a sitting came from: recorded by the app (absent = app), typed in
    by hand on the Progress tab, or imported from the pre-app spreadsheet
    on the PC. Only manual entries can be deleted from the phone. */
export type ViewSource = "app" | "manual" | "import" | "clip";
// "clip" = a Clips-feed play (views/clips.ts): time watched and lines heard
// again, but never progress through the source episode.

/** One recorded playback session (MOBILE.md — viewing time). `secs` is
    wall-clock seconds spent actually playing: a rewound stretch counts
    again, a pause counts nothing. `reached` (furthest media position seen)
    against `duration` says whether the episode was finished. `day` is the
    device-local calendar day the time belongs to; a session that crosses
    midnight is split. Client-minted `id` makes the server POST replay-safe. */
/** One Journal-tab entry: free text, nothing else. Client-minted id;
    `updated_at` decides who wins when the phone and the server disagree
    (the phone autosaves while typing, so the same id is sent many times). */
export interface JournalEntry {
  id: string;
  text: string;
  created_at: string; // ISO, first keystroke
  updated_at: string; // ISO, last edit
  // /journal's review, written on the Mac and read back through GET
  // /journal: the entry as a native would say it to a friend, plus notes.
  // `reviewed_text` is the text the review was written for — while it
  // equals `text` the review is current; after an edit it is shown as
  // "for an earlier draft" until /journal runs again.
  review_text?: string | null;
  review_notes?: string | null;
  reviewed_at?: string | null;
  reviewed_text?: string | null;
}

export interface ViewSegment {
  id: string;
  episode_id: string;
  title: string;
  kind: ViewKind;
  day: string; // YYYY-MM-DD, device-local
  start: string; // ISO wall-clock start
  secs: number;
  reached: number;
  duration: number | null;
  source?: ViewSource;
  /** Seconds per subtitle state within the sitting (player sittings; the
      🎧 handoff's service segments are stamped `audio` on import). */
  modes?: Partial<Record<SubState, number>>;
  /** The media ranges actually played, in media seconds: contiguous
      playback extends the open range, a seek/rewind opens a new one (so a
      rewatched stretch appears twice). This is what credits word
      exposures on the server — a word was seen when its line played. */
  played?: [number, number][];
}

/** GET /series/library: a show or film on the media server that has never
    been ingested, and whether the server is still reading the shelves. */
export interface LibraryItem {
  title: string;
  year: number | null;
  episodes: number;
  kind: "anime" | "drama" | "movie";
}
export interface SeriesLibrary {
  items: LibraryItem[];
  scanning: boolean;
}

/** A series' thumbs verdict: double / single thumbs down, single / double
    thumbs up (series.ts nextThumb cycles them). */
export type SeriesRating = -2 | -1 | 1 | 2;

/** One queued offline action. The outbox is FIFO (an episode's taps flush
    before its watched), and every kind is replay-safe server-side: taps
    dedupe on batch_id, ratings on review_id, watched/enqueue are idempotent. */
export type OutboxAction =
  | { id: string; kind: "taps"; batch: TapBatch }
  | { id: string; kind: "watched"; episode_id: string; cards: boolean }
  | {
      id: string;
      kind: "rating";
      episode_id: string;
      rating: number | null;
      tags: string[];
      axes: Record<string, number>;
      follow: FollowState | null;
      note: string;
      review_id: string;
    }
  | { id: string; kind: "series_rating"; series: string; rating: SeriesRating | null; review_id: string }
  | { id: string; kind: "enqueue"; source: string }
  | { id: string; kind: "passive"; episode_id: string; passive: boolean }
  | { id: string; kind: "viewtime"; segment: ViewSegment }
  | { id: string; kind: "viewtime_delete"; segment_id: string }
  | { id: string; kind: "journal"; entry: JournalEntry }
  | { id: string; kind: "journal_delete"; entry_id: string }
  | { id: string; kind: "event"; event: BehaviorEvent }
  | { id: string; kind: "delete"; episode_id: string };

/** A video was started: `offered` is every ready, unwatched video that was
    on offer at that moment (server behavior_events — what was passed over is
    the informative half). Recorded silently; nothing is ever asked. */
export type ChoiceEvent = Extract<BehaviorEvent, { kind: "choice" }>;
export type BehaviorEvent =
  | {
      id: string;
      kind: "choice";
      episode_id: string;
      at: string;
      /** which list the pick was made from */
      surface: string | null;
      offered: { id: string; on_phone: boolean }[];
      /** a box-set episode: "next in the series" is not a pick among alternatives */
      series: boolean;
      /** picked by hand from a list, or arrived at by the player rolling on
          (autoplay) / by skipping the one before — only "list" is a choice */
      via: "list" | "auto" | "skip";
    }
  | {
      id: string;
      kind: "skip";
      episode_id: string;
      at: string;
      /** how far in the skip button was pressed, 0..1 */
      fraction: number | null;
      secs: number;
      /** what the player moved on to (null: nothing was next) */
      to: string | null;
      series: boolean;
    }
  | {
      /** a clip left the screen in the Clips feed */
      id: string;
      kind: "clip";
      episode_id: string;
      at: string;
      clip: string;
      /** seconds it actually played, and whole loops completed */
      secs: number;
      loops: number;
      dur: number;
      /** the meaning was revealed */
      opened: boolean;
    }
  | {
      /** 👎 on a clip: take it out of the rotation for good */
      id: string;
      kind: "clip_flag";
      episode_id: string;
      at: string;
      clip: string;
    };

/** One clip of the Clips feed (server tools/clips.py): ~30 s of an episode
    around a line worth hearing again, with that window's tokenized lines
    (`start`/`end` clip-relative, `at` episode time). */
export interface Clip {
  id: string; // "<episode_id>:<sentence_idx>"
  episode_id: string;
  sentence_idx: number;
  title?: string | null;
  series_title?: string | null;
  start: number; // episode time the clip starts at
  secs: number;
  /** the word this clip is on screen for, and why */
  focus: string;
  why: "interest" | "should_know" | "pick" | "fade";
  /** a fade-out held on the phone ahead of its day: not shown before this */
  due_at?: string | null;
  pick: {
    lemma: string;
    reading?: string | null;
    english?: string | null;
    notes?: string | null;
    context?: string | null;
  };
  sentences: (TranscriptSentence & { at: number })[];
  grammar_points?: Record<string, GrammarPoint>;
  defs: Definitions;
}

/** A clip by name, as POST /clips/sync lists the set the phone holds. */
export type ClipRef = Pick<Clip, "id" | "episode_id" | "sentence_idx" | "focus" | "why" | "due_at">;

/** POST /clips/sync — the phone's set (clipstore.ts). */
export interface ClipSet extends Omit<ClipFeed, "clips"> {
  clips: ClipRef[];
}

/** GET /clips */
export interface ClipFeed {
  clips: Clip[];
  pool: number;
  lists: { interest: string[]; confirm: string[]; should_know: string[] };
  at: string;
}

/** GET /upnext — the order the player rolls through the ready standalone
    videos in (server tools.engage.upnext): a randomised ranking, better bets
    earlier, reshuffled daily. */
export interface UpNext {
  order: string[];
  scores: Record<string, number>;
  policy: { name: string; tau: number; day: string };
}

// ---- chat (the Chat tab — fullPipe tools/chat.py, server/chat.py) ----------------

/** One block of what the agent wrote: the user's message as a native would
    write it ("fix"), or the reply. `index` is its slot on the conversation's
    pseudo-clock (× page_secs); `lines` are runs of sentence idxs into the
    conversation's /transcript, as a news block's are. */
export interface ChatBlock {
  role: "fix" | "reply";
  index: number;
  lines: number[][];
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  /** user messages: waiting for the agent · answered · the turn failed */
  state?: "pending" | "answered" | "failed";
  error?: string;
  /** assistant messages */
  fix?: string | null;
  blocks?: ChatBlock[];
  reply_to?: string[];
}

/** What a conversation was opened from (the 💬 on a video, a manga volume, a
    news item, a clip — chat-about.ts). `at` = where you were in it: seconds
    of a video, a manga page's pseudo-time (page × page_secs). The server
    hands the agent the thing's text and that position. */
export interface ChatAbout {
  episode_id: string;
  kind?: "video" | "manga" | "news" | "page" | "game";
  title?: string;
  at?: number;
}

/** GET /chat/{id}. `busy` = the agent still owes an answer; `rev` moves on
    every change. Tokens ride in /transcript/<episode_id>. */
export interface ChatConversation {
  id: string;
  episode_id: string;
  title: string;
  about?: ChatAbout;
  created_at: string;
  updated_at: string;
  rev: number;
  busy: boolean;
  page_secs: number;
  block_count: number;
  messages: ChatMessage[];
}

export interface ChatSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  messages: number;
  busy: boolean;
  /** the title of what it was opened from, if anything */
  about?: string | null;
}
