// From a character on the game's screen to a word of the transcript. The
// engine names each character by script message + offset; game.json says which
// characters each sentence owns; the transcript says where its tokens lie.

import type { GameDoc } from "./games";
import type { TranscriptSentence } from "./types";

/** [message id, offset, characters covered, x, y, w, h] — fractions of the picture. */
export type Glyph = [string, number, number, number, number, number, number];

/** One day's script, loaded. */
export interface GameDay {
  ep: string;
  doc: GameDoc;
  sentences: TranscriptSentence[];
}

export interface Place { ep: string; page: number; si: number; ti: number }

/** A token's characters on one printed line. */
export interface WordBox extends Place { glyphs: number[]; x: number; y: number; w: number; h: number }

export class GameMap {
  private readonly at = new Map<string, { lead: number; chars: (Place | undefined)[] }>();

  constructor(days: GameDay[]) {
    for (const { ep, doc, sentences } of days) {
      for (const p of doc.pages) {
        const chars = p.messages.map((m) => new Array<Place | undefined>(Array.from(m.text).length));
        for (const s of p.sents) {
          const owner: number[] = []; // character of the sentence → token
          (sentences[s.idx]?.tokens ?? []).forEach((t, ti) => {
            for (const _ of Array.from(t.s)) owner.push(ti);
          });
          let c = 0;
          for (const [m, off, len] of s.spans)
            for (let k = 0; k < len; k++, c++)
              chars[m][off + k] = { ep, page: p.n, si: s.idx, ti: owner[c] ?? -1 };
        }
        p.messages.forEach((m, i) => this.at.set(m.id, { lead: m.lead, chars: chars[i] }));
      }
    }
  }

  place(msg: string, off: number): Place | undefined {
    const m = this.at.get(msg);
    return m?.chars[off - m.lead];
  }

  /** The screen's words, in reading order; a word broken over two lines gives
      two boxes. Characters outside the loaded script give none. */
  words(glyphs: Glyph[]): WordBox[] {
    const out: WordBox[] = [];
    glyphs.forEach(([msg, off, , x, y, w, h], i) => {
      const p = this.place(msg, off);
      if (!p || p.ti < 0) return;
      const last = out[out.length - 1];
      if (last && last.ep === p.ep && last.si === p.si && last.ti === p.ti && last.y === y) {
        last.glyphs.push(i);
        last.w = x + w - last.x;
      } else out.push({ ...p, glyphs: [i], x, y, w, h });
    });
    return out;
  }

  /** The newest text on screen: its page, and the last sentence shown there. */
  latest(glyphs: Glyph[]): Place | undefined {
    for (let i = glyphs.length - 1; i >= 0; i--) {
      const p = this.place(glyphs[i][0], glyphs[i][1]);
      if (p) return p;
    }
    return undefined;
  }
}
