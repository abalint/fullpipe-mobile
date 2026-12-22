// Which list is this word on? The one answer every surface colours from.
//
// The ledger keeps one list value on each word's row (server GET /words):
//   known · confirm (think you know, blue) · interest (want to know ★,
//   purple) · should_know (green) · unknown
// The phone holds that table whole — not per episode, because a word is on
// one list everywhere — and looks words up by key. Marks made here sit on top
// from the moment of the tap until the ledger has them, so a tap shows in
// every episode at once, offline included. Nothing saved with an episode
// (its tokens' `k`, its list snapshots) decides a colour; `k` is read only
// when the phone has never had a table at all.
//
// Keys are tap keys (store.ts): a word's lemma, "p:" + phrase headword,
// "g:" + grammar pattern.

import { api } from "./api";
import { getOutbox, getPendingMarks, getSubmitted, getTaps, settlePendingMarks, splitTapKey } from "./store";
import type { LookupList, TapMark, Token, WordList, WordTable } from "./types";

const TABLE = "fp.words";
const STAMP = "fp.words.at"; // small, so checking for a newer table is cheap

let table: WordTable | null = null;
let stamp: string | null = null;

/** The stored table, re-read when another page (game-overlay.ts) or this one
    has written a newer one. */
function current(): WordTable | null {
  const at = localStorage.getItem(STAMP);
  if (at !== stamp || at === null) {
    stamp = at;
    try {
      table = at === null ? null : (JSON.parse(localStorage.getItem(TABLE) || "null") as WordTable | null);
    } catch {
      table = null;
    }
  }
  return table;
}

const LIST_OF_MARK: Record<TapMark, WordList> = { k: "known", h: "interest", u: "unknown" };

/** The list an item is on. `frozenKnown` is used only before the first table. */
export function listOf(key: string, frozenKnown = false): WordList {
  const mark = getPendingMarks()[key]?.mark;
  if (mark) return LIST_OF_MARK[mark];
  const t = current();
  if (!t) return frozenKnown ? "known" : "unknown";
  const { kind, item } = splitTapKey(key);
  const lists = kind === "phrase" ? t.phrases : kind === "grammar" ? t.grammar : t.words;
  return Object.prototype.hasOwnProperty.call(lists, item) ? lists[item] : "unknown";
}

export const listOfToken = (t: Token): WordList => (t.l ? listOf(t.l, !!t.k) : "known");

/** The list as the ledger's lookup rows name it. */
export function lookupListOf(key: string, frozenKnown = false): LookupList {
  const l = listOf(key, frozenKnown);
  return l === "unknown" ? "none" : l;
}

/** An episode's own mark on an item, if it still says where the item is: a ✓
    here and a ✗ made since in another episode means this one is history. */
export function standingMark(mark: TapMark | undefined, list: WordList): TapMark | undefined {
  if (mark === "k") return list === "known" ? mark : undefined;
  if (mark === "h") return list === "interest" ? mark : undefined;
  if (mark === "u") return list === "known" || list === "interest" ? undefined : mark;
  return undefined;
}

// --- keeping the table current ---------------------------------------------------

const listeners = new Set<() => void>();

/** Called whenever the table changed, to repaint. The view passes its root
    and is forgotten once that has left the page. */
export function onWords(root: HTMLElement, fn: () => void): void {
  let seen = false;
  const call = () => {
    if (root.isConnected) {
      seen = true;
      fn();
    } else if (seen) listeners.delete(call);
  };
  listeners.add(call);
}

let running: Promise<void> | null = null;
let again = false;

/** Bring the table up to date with the ledger; quiet when out of reach. The
    server answers "same" when nothing moved. A call made while one is in
    flight runs once more after it. */
export function refreshWords(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await pull();
    } while (again);
  })().finally(() => (running = null));
  return running;
}

async function pull(): Promise<void> {
  // the marks the ledger already has when this answer is made: not waiting in
  // the outbox, nor in the episode's store for the next batch (a close-out
  // empties that store, its marks being in a batch by then)
  const waiting = new Set(getOutbox().flatMap((a) => (a.kind === "taps" ? [a.batch.episode_id] : [])));
  const settled = Object.entries(getPendingMarks())
    .filter(([key, m]) => !waiting.has(m.ep) &&
      (getTaps(m.ep)[key] !== m.mark || getSubmitted(m.ep)[key] === m.mark));
  try {
    const got = await api.getWords(current()?.rev);
    if (!("same" in got)) {
      if (!got.words || !got.phrases || !got.grammar) return; // not a table
      localStorage.setItem(TABLE, JSON.stringify(got));
      table = got;
      stamp = `${got.rev}.${Date.now()}`;
      localStorage.setItem(STAMP, stamp);
    }
    settlePendingMarks(settled);
    if (!("same" in got) || settled.length) [...listeners].forEach((fn) => fn());
  } catch {
    /* offline: the table and the marks on top of it stand */
  }
}

/** The per-episode colour caches this table replaced. */
export function dropOldPaintCaches(): void {
  for (const k of Object.keys(localStorage))
    if (k.startsWith("fp.paint.") || k === "fp.marks") localStorage.removeItem(k);
}
