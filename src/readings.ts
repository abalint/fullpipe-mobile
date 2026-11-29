// Which dictionary entry is the word on THIS line.
//
// /definitions answers per lemma, and a written form is often several words:
// 市 is し (a city) and いち (a market), 開く is あく and ひらく, 後 is あと /
// のち / ご / うしろ. The line's token carries how it is read here (the
// server's proofed reading — fullPipe tools/units.py), so the popup leads
// with the entry that agrees with it instead of the commonest homograph.
// Mirrors reading_fits in fullPipe tools/units.py — keep the two in step.
import type { DictEntry, Token } from "./types";

const HAS_KANJI = /[㐀-鿿々〆]/;
const IRREGULAR = new Set(["来る", "来れる", "する", "為る"]);

const hira = (s: string): string =>
  s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

/** Does a dictionary reading of `lemma` agree with how `surface` is read on
    the line? Uninflected: the same kana. Inflected (開い ← 開く): the line's
    reading runs along the dictionary reading up to its last kana (あい ~
    あく, not ひらく). */
export function readingFits(
  entryReading: string, lemma: string, surface: string, reading?: string | null,
): boolean {
  const R = hira(entryReading ?? "");
  const r = hira(reading ?? "");
  if (!R || !r) return false;
  if (surface === lemma) return R === r;
  if (IRREGULAR.has(lemma)) return false;
  let cp = 0;
  while (cp < R.length && cp < r.length && R[cp] === r[cp]) cp++;
  return cp >= Math.max(1, R.length - 1);
}

export interface InContext {
  /** the lemma's entries, the one met on this line first */
  entries: DictEntry[];
  /** the lemma's reading as this line reads it, when that can be told */
  reading?: string;
}

/** The lemma's entries re-ordered for the tapped token, and the dictionary-
    form reading that matches the line. Curate-authored (`ai`) entries keep
    their lead — they are already this episode's sense. With no token, or a
    kana word, nothing changes. */
export function inContext(entries: DictEntry[], lemma: string, tok?: Token): InContext {
  const fallback = entries[0]?.r[0];
  if (!tok || tok.l !== lemma || !tok.r || !HAS_KANJI.test(lemma))
    return { entries, reading: fallback };
  let reading: string | undefined;
  const fit: DictEntry[] = [];
  const rest: DictEntry[] = [];
  for (const e of entries) {
    const r = e.ai ? undefined : e.r.find((x) => readingFits(x, lemma, tok.s, tok.r));
    if (r !== undefined) {
      reading ??= hira(r);
      fit.push(e);
    } else rest.push(e);
  }
  const ai = rest.filter((e) => e.ai);
  const ordered = [...ai, ...fit, ...rest.filter((e) => !e.ai)];
  if (reading === undefined) {
    // no entry reads this way: a name, a word the dictionary lacks, or a
    // proofed reading it does not list — an uninflected token IS the lemma,
    // so the line's own reading is the answer
    reading = tok.s === lemma ? hira(tok.r) : fallback;
  }
  return { entries: ordered, reading };
}
