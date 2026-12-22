// Which phrase or grammar unit does a token sit in? (GRAMMAR.md) A phrase and
// a grammar pattern are ledger items of their own, on a list of their own
// (words.ts): 血が騒ぐ can be unknown while 血 / が / 騒ぐ are all known. So a
// span paints from its own list, never from its tokens'.

import { compoundRunsAt } from "./compounds";
import { grammarTapKey, phraseTapKey } from "./store";
import type { SentenceGrammar, SentencePhrase, TapMark, Token, WordList } from "./types";
import { listOf } from "./words";

export const phraseList = (p: SentencePhrase): WordList =>
  listOf(phraseTapKey(p.canonical), p.status === "known");
export const grammarList = (g: SentenceGrammar): WordList =>
  listOf(grammarTapKey(g.pattern), g.status === "known");

/** The grammar units whose token span covers token `ti` (placed units
    only — a curate-tagged pattern without a span is a line note). */
export function grammarAt(grammar: SentenceGrammar[] | undefined, ti: number): SentenceGrammar[] {
  return (grammar ?? []).filter((g) =>
    g.start != null && g.end != null && ti >= g.start && ti < g.end);
}

/** The phrases whose token span covers token `ti`. Phrases the server could
    not place (no span — old sidecars, or a surface the tokens don't spell)
    are included only when `unplaced` is set: the popup still offers them
    from any word on the line, the painter has nothing to underline. */
export function phrasesAt(
  phrases: SentencePhrase[] | undefined,
  ti: number,
  unplaced = false,
): SentencePhrase[] {
  return (phrases ?? []).filter((p) =>
    p.start != null && p.end != null ? ti >= p.start && ti < p.end : unplaced,
  );
}

/** The phrase to paint under token `ti`: a curated/tracked phrase whose span
    covers it, else a compound run (compounds.ts — a JMdict multi-token
    headword the dictionary pass found) that the user has marked or the
    ledger has on a list. Other compounds never paint: そういう / という on
    every line would be noise. Longest run wins. */
export function phraseToPaint(
  phrases: SentencePhrase[] | undefined,
  tokens: Token[] | undefined,
  ti: number,
  taps: Record<string, TapMark>,
): SentencePhrase | undefined {
  const placed = phrasesAt(phrases, ti)[0];
  if (placed) return placed;
  if (!tokens) return undefined;
  for (const r of compoundRunsAt(tokens, ti)) {
    const key = phraseTapKey(r.key);
    if (taps[key] || listOf(key) !== "unknown")
      return { canonical: r.key, start: r.start, end: r.end };
  }
  return undefined;
}
