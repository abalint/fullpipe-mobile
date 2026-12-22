// The word layer over a running game (game.html, in GameActivity's transparent
// webview). Same origin as the app, so marks, lookups, paint and the outbox
// are the app's own; the popup is the shared one. The engine reports the
// characters on screen; this answers with their colours and the words' boxes.

import "./style.css";
import { GameMap } from "./game-map";
import type { GameDay, Glyph, WordBox } from "./game-map";
import { gameRecords } from "./games";
import type { GameDoc } from "./games";
import { createGlossPopup } from "./gloss-popup";
import type { GlossPopup } from "./gloss-popup";
import { getSubTier, paintWordSpans } from "./highlight";
import { onTapSync, scheduleTapSync, syncTapsNow } from "./livesync";
import { ReadRecorder } from "./manga";
import {
  applyPaintKnown, fetchPaint, getCachedPaint, grammarListsFor, listsFor, lookupListOf, NO_LISTS, phraseListsFor,
} from "./paint";
import type { ListSnapshot, PaintLists } from "./paint";
import { NO_LOOKUP } from "./prep-render";
import { getSubmitted, pendingTapCount } from "./store";
import { flushOutbox } from "./sync";
import type { Definitions, TranscriptDoc } from "./types";

interface Host {
  ready(): void;
  colors(c: string): void;
  words(json: string): void;
  popup(open: boolean): void;
}
export type GameText =
  | { visible: false }
  | { visible: true; serial: number; rect: [number, number, number, number]; glyphs: Glyph[] };

interface Day extends GameDay {
  title: string;
  snapshot: ListSnapshot & Pick<TranscriptDoc, "grammar_points" | "candidates">;
  defs: Definitions;
  lists: PaintLists;
  popup: GlossPopup;
}

const OWN = "1000000"; // "the game's own colour" to the engine
const SCRIPTS_MS = 3_000; // how often to look for days the app has pulled since
const QUIET_MS = 60_000; // no text this long (a menu left open) stops the clock
/** The subtitle overlay's hues, strongest claim first. */
const HUES: [string, string][] = [
  ["tap-k", OWN], ["tap-h", "c58fff"], ["tap-u", "ffa040"],
  ["hl-know", "6fd0ff"], ["hl-int", "c58fff"], ["hl-sk", "7ee787"],
  ["kw", "ff7ab8"], ["hl-hv", "ff7ab8"], ["hl-target", "ffa040"], ["hl-unk", "ffa040"],
];
export const hueOf = (classes: DOMTokenList): string => HUES.find(([c]) => classes.contains(c))?.[1] ?? OWN;

export async function startGameLayer(root: HTMLElement, host: Host) {
  const layer = document.createElement("div");
  layer.className = "game-layer";
  root.appendChild(layer);

  const days = new Map<string, Day>();
  let map = new GameMap([]);
  let text: GameText = { visible: false };
  let words: WordBox[] = [];
  let recorder: { ep: string; rec: ReadRecorder } | null = null;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let away = false;
  let loadedRecs = "";
  let loading = false;
  const recsNow = () => gameRecords().map(({ ep, rec }) => `${ep}@${rec.at}`).join();

  const openPopup = () => [...days.values()].find((d) => d.popup.visible)?.popup;
  const closePopup = () => {
    openPopup()?.hide();
    host.popup(false);
  };

  async function load(): Promise<void> {
    loadedRecs = recsNow();
    const json = async <T>(url?: string): Promise<T | null> => {
      if (!url) return null;
      try {
        const r = await fetch(url);
        return r.ok ? ((await r.json()) as T) : null;
      } catch {
        return null;
      }
    };
    const loaded = await Promise.all(gameRecords().map(async ({ ep, rec }) => {
      const [doc, tr, defs] = await Promise.all([
        json<GameDoc>(rec.docUrl), json<TranscriptDoc>(rec.transcriptUrl), json<Definitions>(rec.defsUrl)]);
      return doc && tr ? { ep, doc, tr, defs: defs ?? {}, title: rec.title } : null;
    }));
    closePopup();
    for (const d of days.values()) d.popup.el.remove();
    days.clear();
    for (const l of loaded) {
      if (!l) continue;
      applyPaintKnown(l.tr.sentences, getCachedPaint(l.ep));
      const day: Day = {
        ep: l.ep, doc: l.doc, sentences: l.tr.sentences, title: l.title, snapshot: l.tr, defs: l.defs,
        lists: NO_LISTS,
        popup: createGlossPopup({
          episodeId: l.ep,
          defs: () => day.defs,
          interest: () => day.lists.interest,
          grammarPoints: () => day.snapshot.grammar_points ?? {},
          grammar: () => grammarListsFor(getCachedPaint(l.ep)),
          phrases: () => phraseListsFor(getCachedPaint(l.ep)),
          onMarkChanged: () => {
            paint();
            scheduleTapSync(l.ep);
          },
          listOf: (lemma, ti, s) => lookupListOf(lemma, day.lists, !!(ti != null && s?.tokens?.[ti]?.k)),
          onLookup: () => scheduleTapSync(l.ep),
          mode: () => "game",
          extraClass: "fixed game-pop",
        }),
      };
      root.appendChild(day.popup.el);
      days.set(l.ep, day);
    }
    map = new GameMap([...days.values()]);
  }

  /** Lay the screen's words out as (invisible) spans, for the shared painter
      and for the underlines; the engine draws the letters itself. */
  function render(): void {
    layer.textContent = "";
    words = [];
    if (!text.visible) {
      host.words("[]");
      return;
    }
    const [rx, ry, rw, rh] = text.rect;
    words = map.words(text.glyphs);
    const boxes: number[][] = [];
    words.forEach((b) => {
      const t = days.get(b.ep)!.sentences[b.si].tokens[b.ti];
      const n = document.createElement("span");
      n.className = "w";
      n.dataset.ep = b.ep;
      n.dataset.si = String(b.si);
      n.dataset.ti = String(b.ti);
      n.dataset.lemma = t.l ?? "";
      const [x, y, w, h] = [rx + b.x * rw, ry + b.y * rh, b.w * rw, b.h * rh];
      n.style.cssText = `left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%`;
      layer.appendChild(n);
      if (t.l && !NO_LOOKUP.test(t.l)) boxes.push([x, y, x + w, y + h]);
    });
    host.words(JSON.stringify(boxes));
    paint();
  }

  function paint(): void {
    if (!text.visible) return;
    const seen = new Set(words.map((w) => w.ep));
    for (const ep of seen) {
      const d = days.get(ep)!;
      const st = getCachedPaint(ep);
      d.lists = listsFor(st, d.snapshot);
      const scope = { querySelectorAll: () => layer.querySelectorAll(`.w[data-ep="${ep}"]`) } as unknown as ParentNode;
      paintWordSpans(scope, (w) => d.sentences[Number(w.dataset.si)], {
        episodeId: ep, tier: getSubTier(), lists: d.lists,
        phraseLists: phraseListsFor(st), grammarLists: grammarListsFor(st),
        highValue: new Set(d.snapshot.candidates ?? []), submitted: getSubmitted(ep),
      });
    }
    const out: string[] = [];
    words.forEach((b, i) => {
      const hue = hueOf(layer.children[i].classList);
      for (const g of b.glyphs) out.push(`${g}:${hue}`);
    });
    host.colors(`${text.serial};${out.join(",")}`);
  }

  // --- time and exposure -------------------------------------------------------
  const closeSitting = () => {
    recorder?.rec.close();
    recorder = null;
  };

  function clock(): void {
    clearTimeout(quiet);
    if (away) return;
    if (!text.visible) {
      quiet = setTimeout(() => recorder?.rec.pause(), QUIET_MS);
      return;
    }
    const p = map.latest(text.glyphs);
    if (!p) return void closeSitting(); // a scene this phone has no script for
    const day = days.get(p.ep)!;
    if (recorder?.ep !== p.ep) {
      closeSitting();
      recorder = {
        ep: p.ep,
        rec: new ReadRecorder({
          episodeId: p.ep, title: day.title, pageSecs: day.doc.page_secs, pageCount: day.doc.page_count, kind: "game",
        }),
      };
      void live(p.ep);
    }
    const sents = day.doc.pages[p.page].sents;
    // only the lines that have appeared count; the last one completes the page
    const whole = p.si === sents[sents.length - 1].idx;
    recorder.rec.resume(); // after a quiet spell, the same page goes on
    // (a whole page stops short of the next one's first line, which shares its edge)
    const end = (p.page + 1) * day.doc.page_secs - 0.1;
    recorder.rec.show(p.page, whole ? end : day.sentences[p.si].start);
  }

  async function live(ep: string): Promise<void> {
    const fresh = await fetchPaint(ep).catch(() => null);
    const d = days.get(ep);
    if (!fresh || !d) return;
    applyPaintKnown(d.sentences, fresh);
    paint();
  }
  onTapSync((ep, result) => {
    paint();
    if (result?.sent) void live(ep);
  });

  const api = {
    /** The engine: what is on screen now. */
    text(t: GameText): void {
      text = t;
      closePopup();
      render();
      clock();
    },
    /** A tap landed on a word's box (fractions of the screen). */
    tap(fx: number, fy: number): void {
      if (!text.visible) return;
      const [rx, ry, rw, rh] = text.rect;
      const x = (fx - rx) / rw;
      const y = (fy - ry) / rh;
      const b = words.find((w) => x >= w.x && x <= w.x + w.w && y >= w.y && y <= w.y + w.h);
      if (!b) return;
      const d = days.get(b.ep)!;
      const s = d.sentences[b.si];
      closePopup();
      d.popup.el.classList.toggle("top", fy > 0.5); // never over the word itself
      d.popup.show(s.tokens[b.ti].l!, b.ti, s);
      host.popup(d.popup.visible);
    },
    closePopup,
    /** Back to the app, or the screen went off: hand the sitting over. */
    pause(): void {
      away = true;
      clearTimeout(quiet);
      closePopup();
      closeSitting();
      void (async () => {
        for (const ep of days.keys()) if (pendingTapCount(ep)) await syncTapsNow(ep);
        await flushOutbox();
      })().catch(() => {});
    },
    resume(): void {
      away = false;
      paint(); // marks made in the app meanwhile
      clock();
    },
    /** Opened again from the app: it may have pulled newer scripts. */
    async reload(): Promise<void> {
      await load();
      render();
      clock();
    },
  };

  root.addEventListener("pointerup", (e) => {
    const p = openPopup();
    if (p && !p.el.contains(e.target as Node)) closePopup();
    else host.popup(!!p);
  });
  await load();
  // The game can be opened while the app is still pulling the scripts (or a
  // newer, curated one): take them up as they land, but never under a popup.
  setInterval(() => {
    if (away || loading || openPopup() || recsNow() === loadedRecs) return;
    loading = true;
    void api.reload().finally(() => (loading = false));
  }, SCRIPTS_MS);
  return api;
}

const host = (window as unknown as { FpGameHost?: Host }).FpGameHost;
if (host) {
  document.documentElement.classList.add("game-doc");
  void startGameLayer(document.body, host).then((api) => {
    (window as unknown as { fpGame: typeof api }).fpGame = api;
    host.ready(); // now that fpGame is there: ask the engine for the screen
  });
}
