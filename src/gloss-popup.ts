// The any-word gloss popup, shared by the player's subtitle overlay and the
// page reader. One card in up to three layers: the PHRASE layer first, when
// the tapped token sits inside a multi-word expression (血が騒いだ — GRAMMAR.md:
// its own ledger item, with its own mark, reading and JMdict senses), the
// GRAMMAR layer when it sits inside a detected grammar unit (the てしまっ of
// 食べてしまった — GRAMMAR.md, token-anchored units: pattern, gloss, JLPT
// tier, the curate pass's note for this line, and its own mark), then
// the WORD layer — word + reading, the mark cycle (marks land in the shared
// tap store), inflection breakdown, compound hits, curated gloss/notes,
// JMdict senses — and, at the foot, the line's other curated phrases plus
// any grammar note the matcher could not place (never the line's other
// placed units: a word tap shows the grammar it sits in, not every
// particle on the line). The two marks are independent: every word in 血が騒ぐ can be known
// while the phrase itself is not, and the card makes that gap visible.
// Extracted from player.ts so the reader shows the exact same popup for the
// same tap.

import { compoundRunsAt } from "./compounds";
import type { CompoundRun } from "./compounds";
import { inflectionAt } from "./inflection";
import { grammarAt, phrasesAt } from "./paint";
import { listOf, lookupListOf, standingMark } from "./words";
import { rubyWord, segsNode } from "./prep-render";
import { inContext } from "./readings";
import { cycleTap, getTaps, grammarTapKey, phraseTapKey, recordLookup } from "./store";
import type {
  Definitions,
  DictEntry,
  EncounterMode,
  GlossEntry,
  GrammarPoint,
  Segs,
  SentenceGrammar,
  SentencePhrase,
  TapMark,
  Token,
} from "./types";

/** What the popup knows about a curated word: its glossary row + the focal
    point's "why", when the curate pass flagged it. */
export interface KeywordInfo {
  entry: GlossEntry;
  why?: Segs;
}

/** The tapped token's sentence context: tokens for the inflection/compound
    lookups, curated grammar/phrases for the line notes. The player passes the
    current cue; the reader passes the tapped sentence. */
export interface PopupSentence {
  idx?: number; // the sentence's idx in /transcript (the reader's voice track keys on it)
  tokens?: Token[];
  grammar?: SentenceGrammar[];
  phrases?: SentencePhrase[];
  gloss?: string; // the curate pass's meaning of the whole line, when authored
}

/** A pre-rendered reading of the tapped line (the manga voice track): who
    says it, and how to play it. */
export interface VoiceLine {
  speaker: string | null;
  play(): void;
}

export interface GlossPopupOptions {
  /** Gloss + JLPT tier per pattern (transcript `grammar_points`). */
  grammarPoints?: () => Record<string, GrammarPoint>;
  episodeId: string;
  /** Live getters — defs/keywords load async and refresh after the popup is
      built, so the popup reads them at show() time, never at create() time. */
  defs(): Definitions;
  keywords?(): Map<string, KeywordInfo>;
  /** Fired after the mark button cycles, so the host can repaint its spans. */
  onMarkChanged?(): void;
  /** Fired after an open is recorded, so the host can schedule the sync. */
  onLookup?(): void;
  /** Where the word is being met right now — the player's subtitle state
      (on / kw / off / audio), "page" in the reader. Stored with every
      lookup and mark. */
  mode?(): EncounterMode;
  /** Extra class on the card — "fixed" pins it to the bottom edge (the
      reader's scrolling page has no stage to anchor to). */
  extraClass?: string;
  /** The line's voice clip when the volume has a voice track (manga
      reader) — rendered as a ▶ row at the foot with the speaker's name. */
  voiceFor?(sentence?: PopupSentence): VoiceLine | null;
}

export interface GlossPopup {
  el: HTMLElement;
  show(lemma: string, ti?: number, sentence?: PopupSentence): void;
  hide(): void;
  readonly visible: boolean;
}

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

const markLabel = (m: TapMark | undefined) =>
  m === "k" ? "known ✓" : m === "h" ? "interest ★" : m === "u" ? "unknown ✗" : "mark";

/** The dictionary compounds a tap sits in, longest match wins: of the
    served runs (keys the server validated — compounds.ts), a run nested
    inside a wider served run or inside a curated phrase's span is the
    same expression seen shorter (桃山時代 inside 安土桃山時代, 端から
    inside 端から端まで) and is dropped; when a run's surface key and its
    dictionary-form key are both served (歩き始め / 歩き始める), the
    dictionary form is the word. Widest first, then left to right. */
export function servedCompoundsAt(
  tokens: Token[],
  ti: number | undefined,
  defs: Definitions,
  covering: { start?: number | null; end?: number | null }[] = [],
): CompoundRun[] {
  if (ti == null) return [];
  const spans = covering.filter((p) => p.start != null && p.end != null)
    .map((p) => ({ start: p.start as number, end: p.end as number }));
  const within = (r: CompoundRun, o: { start: number; end: number }) =>
    o.start <= r.start && r.end <= o.end && o.end - o.start > r.end - r.start;
  const kept: CompoundRun[] = [];
  for (const r of compoundRunsAt(tokens, ti)) {
    if (!defs[r.key]) continue;
    if (spans.some((o) => within(r, o)) || kept.some((o) => within(r, o))) continue;
    const twin = kept.findIndex((o) => o.start === r.start && o.end === r.end);
    if (twin >= 0) kept[twin] = r; // surface key came first; the dictionary form replaces it
    else kept.push(r);
  }
  return kept;
}

export function createGlossPopup(opts: GlossPopupOptions): GlossPopup {
  const pop = el("div", `gloss-pop${opts.extraClass ? ` ${opts.extraClass}` : ""}`);
  pop.style.display = "none";
  pop.addEventListener("click", (e) => e.stopPropagation()); // reading ≠ dismiss

  /** The mark button for one item (key = tap key, store.ts). It shows where
      the item is now: this episode's mark while it stands, else ★ when it is
      on the want-to-know list — the next tap is then the ✓ that ends it. */
  const markButton = (key: string): HTMLButtonElement => {
    const stands = () => standingMark(getTaps(opts.episodeId)[key], listOf(key));
    const painted = lookupListOf(key);
    const mark = el("button", "gp-mark",
      markLabel(stands() ?? (painted === "interest" ? "h" : undefined))) as HTMLButtonElement;
    mark.addEventListener("click", (e) => {
      e.stopPropagation();
      mark.textContent = markLabel(
        cycleTap(opts.episodeId, key, painted, opts.mode?.(), stands() ?? "none"));
      opts.onMarkChanged?.();
    });
    return mark;
  };

  /** Dictionary senses for one key (capped — this is a glance, not a
      dictionary page). `skipFirstReading`: the head already shows it. */
  const senses = (defs: Definitions, key: string, max: number,
    inLine?: DictEntry[]): HTMLElement[] => {
    // inLine: the key's entries ordered for the tapped token (readings.ts)
    const entries = inLine ?? defs[key] ?? [];
    return entries.slice(0, max).map((entry) => {
      const d = el("div", "gp-dict");
      // curate-authored definition (word JMdict lacks) — label the source
      if (entry.ai) d.appendChild(el("span", "gp-tag", "curated"));
      // header already shows the first entry's reading
      if (entry !== entries[0]) d.appendChild(el("span", "gp-reading", entry.r[0] ?? ""));
      for (const sense of entry.s.slice(0, 3)) {
        const line = el("div", "gp-sense");
        if (sense.pos.length) line.appendChild(el("span", "gp-pos", sense.pos[0]));
        line.appendChild(document.createTextNode(sense.g.slice(0, 4).join("; ")));
        d.appendChild(line);
      }
      return d;
    });
  };

  /** The phrase layer: the expression as its own item — head (tag, ruby
      headword, its own mark), how it surfaces on this line, its senses. */
  const phraseLayer = (p: SentencePhrase, defs: Definitions): HTMLElement => {
    const layer = el("div", "gp-layer gp-phrase");
    layer.dataset.phrase = p.canonical;
    const head = el("div", "gp-head");
    head.appendChild(el("span", "gp-tag", "phrase"));
    head.appendChild(rubyWord(p.canonical, defs[p.canonical]?.[0]?.r[0]));
    head.appendChild(markButton(phraseTapKey(p.canonical)));
    layer.appendChild(head);
    if (p.surface && p.surface !== p.canonical) {
      const row = el("div", "gp-inflect");
      row.appendChild(el("span", "gp-surface", p.surface));
      row.appendChild(document.createTextNode(" ＝ "));
      row.appendChild(el("span", "gp-part", p.canonical));
      layer.appendChild(row);
    }
    const dict = senses(defs, p.canonical, 2);
    if (dict.length) layer.append(...dict);
    else layer.appendChild(el("div", "gp-none", "no dictionary entry"));
    return layer;
  };

  /** The grammar layer: the pattern as its own item — head (tag, pattern,
      tier, its own mark), how it surfaces on this line, the curate pass's
      note for this line, the taxonomy gloss. */
  const grammarLayer = (g: SentenceGrammar, tokens: Token[]): HTMLElement => {
    const layer = el("div", "gp-layer gp-grammar");
    layer.dataset.grammar = g.pattern;
    const head = el("div", "gp-head");
    head.appendChild(el("span", "gp-tag", g.proposed ? "grammar?" : "grammar"));
    head.appendChild(el("span", "gp-pattern", g.pattern));
    const point = opts.grammarPoints?.()[g.pattern];
    if (point?.level != null) head.appendChild(el("span", "gp-level", `N${point.level}`));
    head.appendChild(markButton(grammarTapKey(g.pattern)));
    layer.appendChild(head);
    if (g.start != null && g.end != null) {
      const surface = tokens.slice(g.start, g.end).map((t) => t.s).join("");
      if (surface && surface !== g.pattern.replace(/^〜/, "")) {
        const row = el("div", "gp-inflect");
        row.appendChild(el("span", "gp-surface", surface));
        row.appendChild(document.createTextNode(" ＝ "));
        row.appendChild(el("span", "gp-part", g.pattern));
        layer.appendChild(row);
      }
    }
    if (g.note) layer.appendChild(el("div", "gp-note", g.note));
    if (point?.gloss) layer.appendChild(el("div", "gp-gloss", point.gloss));
    else if (!g.note) layer.appendChild(el("div", "gp-none", "no gloss"));
    return layer;
  };

  const show = (lemma: string, ti?: number, sentence?: PopupSentence) => {
    // a look-up is counted, never judged: the word keeps its lists and status;
    // the same paint rides on a mark made from this popup (cycleTap)
    const frozen = ti != null && !!sentence?.tokens?.[ti]?.k;
    recordLookup(opts.episodeId, lemma, lookupListOf(lemma, frozen), opts.mode?.());
    opts.onLookup?.();
    const info = opts.keywords?.().get(lemma);
    const defs = opts.defs();
    const entries = defs[lemma] ?? [];
    pop.textContent = "";
    // --- phrase layer(s): the expression the tapped token sits inside.
    // Phrases the painter couldn't place (no span) stay foot notes below,
    // with their own mark, so every phrase on the line is still markable.
    const covering = ti != null ? phrasesAt(sentence?.phrases, ti) : [];
    const inPhrase = new Set(covering.map((p) => p.canonical));
    // compounds/expressions this token is part of (帝王切開, そういう,
    // 百歩譲って) — the server pre-validated the runs as JMdict headwords
    // (tools/jmdict.py compound_entries), which makes each one a phrase key
    // in its own right (GRAMMAR.md), so it gets the same layer and mark
    const lineTokens = sentence?.tokens ?? [];
    for (const r of servedCompoundsAt(lineTokens, ti, defs, covering)) {
      if (r.key === lemma || inPhrase.has(r.key)) continue;
      if (covering.length >= 3) break; // a glance, not a dictionary page
      inPhrase.add(r.key);
      covering.push({
        canonical: r.key,
        surface: lineTokens.slice(r.start, r.end).map((t) => t.s).join(""),
        start: r.start,
        end: r.end,
      });
    }
    for (const p of covering) pop.appendChild(phraseLayer(p, defs));
    // --- grammar layer(s): the unit the tapped token sits inside
    const units = ti != null ? grammarAt(sentence?.grammar, ti) : [];
    for (const g of units) pop.appendChild(grammarLayer(g, lineTokens));

    // --- word layer
    const word = el("div", "gp-layer gp-word");
    const head = el("div", "gp-head");
    if (covering.length || units.length) head.appendChild(el("span", "gp-tag", "word"));
    // the word as THIS line reads it: the entry that agrees with the
    // token's reading leads (市 → し the city, not いち the market)
    const ctx = inContext(entries, lemma, ti != null ? lineTokens[ti] : undefined);
    head.appendChild(rubyWord(lemma, info?.entry.reading ?? ctx.reading));
    head.appendChild(markButton(lemma));
    word.appendChild(head);
    // how the tapped word is conjugated HERE — deterministic from the
    // token chain (inflection.ts), so it works on every line, not just
    // curated ones
    const infl = ti != null ? inflectionAt(lineTokens, ti) : null;
    if (infl && (infl.parts.length > 1 || infl.surface !== infl.lemma)) {
      const row = el("div", "gp-inflect");
      row.appendChild(el("span", "gp-surface", infl.surface));
      row.appendChild(document.createTextNode(" ＝ "));
      infl.parts.forEach((p, i) => {
        if (i) row.appendChild(document.createTextNode(" ＋ "));
        row.appendChild(el("span", "gp-part", p.text));
        if (p.label) row.appendChild(el("span", "gp-part-label", `〔${p.label}〕`));
      });
      word.appendChild(row);
    }
    // the curate pass's own gloss/note/why lead — they're episode-specific
    if (info?.entry.gloss) word.appendChild(el("div", "gp-gloss", info.entry.gloss));
    if (info?.entry.note_segs?.length) {
      const note = el("div", "gp-note");
      note.appendChild(segsNode(info.entry.note_segs));
      word.appendChild(note);
    }
    if (info?.why?.length) {
      const why = el("div", "gp-why");
      why.appendChild(segsNode(info.why));
      word.appendChild(why);
    }
    // dictionary senses
    word.append(...senses(defs, lemma, 2, ctx.entries));
    // the line's UNPLACED grammar (GRAMMAR.md) — a curate-only note or a
    // proposed pattern the matcher gave no span, so there is no token to
    // tap for it; it belongs to the sentence, so any word tap surfaces it
    // with its own mark. Placed units do NOT ride along: the pattern a
    // word sits in is its grammar layer above, and the rest of the line's
    // units (mostly bare particles — 〜が, 〜を, 〜て …) are reached by
    // tapping them, never listed under an unrelated word.
    const unplaced = (sentence?.grammar ?? []).filter((g) => g.start == null || g.end == null);
    for (const g of unplaced) {
      const row = el("div", "gp-line-note gp-line-grammar");
      row.appendChild(el("span", "gp-tag", g.proposed ? "grammar?" : "grammar"));
      // in the ledger's think-you-know queue → the same blue as a word there
      const ask = listOf(grammarTapKey(g.pattern)) === "confirm";
      row.appendChild(el("span", `gp-pattern${ask ? " know" : ""}`, g.pattern));
      if (ask) row.appendChild(el("span", "gp-ask", " · think you know this?"));
      if (g.note) row.appendChild(document.createTextNode(` — ${g.note}`));
      if (!g.proposed)
        row.appendChild(markButton(grammarTapKey(g.pattern)));
      word.appendChild(row);
    }
    // the phrases the tap is NOT inside — a phrase belongs to the
    // sentence, not one token, so any word tap surfaces it
    for (const p of sentence?.phrases ?? []) {
      if (inPhrase.has(p.canonical)) continue;
      const row = el("div", "gp-line-note gp-line-phrase");
      row.appendChild(el("span", "gp-tag", "phrase"));
      row.appendChild(el("span", "gp-pattern", p.canonical));
      if (p.surface && p.surface !== p.canonical)
        row.appendChild(document.createTextNode(` — here: ${p.surface}`));
      row.appendChild(markButton(phraseTapKey(p.canonical)));
      word.appendChild(row);
    }
    // the whole line, when the curate pass judged it needed saying (manga
    // bubbles in slang / contractions: word + grammar layers alone don't
    // add up to "what did they just say")
    if (sentence?.gloss) {
      const row = el("div", "gp-line-note gp-line-gloss");
      row.appendChild(el("span", "gp-tag", "line"));
      row.appendChild(el("span", "gp-gloss", sentence.gloss));
      word.appendChild(row);
    }
    // hear the bubble (the volume's voice track): ▶ + who says it
    const voice = opts.voiceFor?.(sentence) ?? null;
    if (voice) {
      const row = el("div", "gp-line-note gp-line-voice");
      const play = el("button", "gp-play", "▶") as HTMLButtonElement;
      play.title = "hear the bubble";
      play.addEventListener("click", (e) => {
        e.stopPropagation();
        voice.play();
      });
      row.appendChild(play);
      row.appendChild(el("span", "gp-speaker", voice.speaker ?? "hear the bubble"));
      word.appendChild(row);
    }
    if (!info && !entries.length && !infl && !covering.length &&
        !units.length && !unplaced.length && !sentence?.phrases?.length && !sentence?.gloss && !voice)
      word.appendChild(el("div", "gp-none", "no dictionary entry"));
    pop.appendChild(word);
    pop.style.display = "";
    pop.scrollTop = 0; // the card scrolls when clamped — don't inherit the last word's position
  };

  return {
    el: pop,
    show,
    hide: () => (pop.style.display = "none"),
    get visible() {
      return pop.style.display !== "none";
    },
  };
}
