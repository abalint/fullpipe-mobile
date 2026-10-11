// Journal tab: free-text entries, newest first, each a collapsible row.
// The top row is the new entry — it looks like every other row closed, and
// opens into an empty text box. Text autosaves as you type (phone-local at
// once, the server via the outbox); closing a row with text in it files the
// entry into the list and puts a fresh new row on top.
//
// /journal (a Claude Code skill on the Mac) reviews entries and writes the
// review onto the server's row; GET /journal brings it here and the open
// row shows it under the text: the entry as a native would say it to a
// friend, then plain-English notes on what changed. A ✓ on the closed row
// marks a reviewed entry — for good: one review per entry, the user
// rewrites once after reading it and is done, so once the text differs the
// block just says the review was "on your first draft".
//
// Time on this tab is recorded as a `write` sitting (viewtime.ts
// WriteRecorder — output, shown apart from watching / reading / listening
// on the Progress tab): every second the tab is on screen with the app in
// the foreground counts — typing, rereading, going over the reviews alike.

import { api } from "../api";
import {
  deleteJournalEntry,
  getJournal,
  mergeJournal,
  newId,
  requeueJournal,
  saveJournalEntry,
} from "../store";
import { flushOutbox, flushSoon } from "../sync";
import { WriteRecorder } from "../viewtime";
import type { JournalEntry } from "../types";

const AUTOSAVE_MS = 600;

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** "Oct 10, 2026 · 9:41 PM" in the device locale. */
export function entryDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return (
    d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) +
    " · " +
    d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  );
}

/** The first non-empty line, for the closed row. */
export function entryPreview(text: string): string {
  return text.split("\n").map((l) => l.trim()).find((l) => l) ?? "";
}

/** none = not reviewed yet · current = the review is for this very text ·
    rewritten = the entry was edited after its (one and only) review. */
export function reviewState(e: JournalEntry): "none" | "current" | "rewritten" {
  if (!e.review_text) return "none";
  return e.reviewed_text === e.text ? "current" : "rewritten";
}

/** The review block under the text (or nothing, when the entry has none). */
export function renderReview(box: HTMLElement, e: JournalEntry): void {
  box.textContent = "";
  const state = reviewState(e);
  box.hidden = state === "none";
  if (state === "none") return;
  const head = el("div", "review-head");
  head.appendChild(el("span", "", "Said to a friend"));
  head.appendChild(
    el("span", "review-when",
      state === "rewritten" ? "on your first draft" : e.reviewed_at ? entryDate(e.reviewed_at) : ""),
  );
  box.appendChild(head);
  box.appendChild(el("div", "review-text", e.review_text ?? ""));
  if (e.review_notes?.trim()) box.appendChild(el("div", "review-notes", e.review_notes));
}

/** Grow the box to its content (no inner scrollbar — the page scrolls). */
function autosize(ta: HTMLTextAreaElement): void {
  ta.style.height = "auto";
  ta.style.height = `${ta.scrollHeight}px`;
}

/** One row. `entry` null = the new-entry row: the id is minted on the first
    keystroke, and nothing is saved while the box stays empty. */
function entryRow(entry: JournalEntry | null, onFiled: () => void): HTMLElement {
  const det = el("details", `entry${entry ? "" : " new"}`) as HTMLDetailsElement;
  const sum = el("summary");
  const date = el("span", "entry-date", entry ? entryDate(entry.created_at) : "New entry");
  const preview = el("span", "entry-preview", entry ? entryPreview(entry.text) : "");
  const mark = el("span", "entry-mark");
  sum.appendChild(date);
  sum.appendChild(preview);
  sum.appendChild(mark);
  det.appendChild(sum);

  const body = el("div", "entry-body");
  const ta = el("textarea", "entry-text") as HTMLTextAreaElement;
  ta.rows = 4;
  ta.value = entry?.text ?? "";
  ta.placeholder = entry ? "" : "write…";
  ta.spellcheck = false;
  body.appendChild(ta);
  const review = el("div", "entry-review");
  body.appendChild(review);

  let current: JournalEntry | null = entry;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;

  const paintReview = () => {
    const state = current ? reviewState(current) : "none";
    mark.textContent = state === "none" ? "" : "✓"; // reviewed — for good
    if (current) renderReview(review, current);
    else review.hidden = true;
  };
  paintReview();

  const save = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!dirty) return;
    dirty = false;
    const text = ta.value;
    if (!current) {
      if (!text.trim()) return; // an empty new row is nothing yet
      const now = new Date().toISOString();
      current = { id: newId(), text, created_at: now, updated_at: now };
    } else {
      current = { ...current, text, updated_at: new Date().toISOString() };
    }
    saveJournalEntry(current);
    preview.textContent = entryPreview(text);
    paintReview(); // an edit after the review: the block now says "on your first draft"
    flushSoon();
  };

  ta.addEventListener("input", () => {
    dirty = true;
    autosize(ta);
    if (timer) clearTimeout(timer);
    timer = setTimeout(save, AUTOSAVE_MS);
  });
  ta.addEventListener("blur", save);

  if (entry) {
    const actions = el("div", "entry-actions");
    const del = el("button", "small", "delete") as HTMLButtonElement;
    del.type = "button";
    del.addEventListener("click", () => {
      if (!confirm(`Delete this entry (${entryDate(entry.created_at)})?`)) return;
      deleteJournalEntry(entry.id);
      det.remove();
      flushSoon();
    });
    actions.appendChild(del);
    body.appendChild(actions);
  }
  det.appendChild(body);

  det.addEventListener("toggle", () => {
    if (det.open) {
      autosize(ta);
      if (!entry) ta.focus();
      return;
    }
    save();
    // a new row closed with text in it is an entry now: rebuild the list
    // so it takes its place and a fresh new row appears on top
    if (!entry && current) onFiled();
  });
  return det;
}

export function journalView(): HTMLElement {
  const root = el("div", "view journal");
  root.appendChild(el("h1", "", "Journal"));
  const list = el("div", "entries");
  root.appendChild(list);

  // writing time: one sitting per visit to the tab, checkpointed every few
  // seconds against a process kill, closed on the way to another tab
  const recorder = new WriteRecorder();
  recorder.start();
  const ticker = setInterval(() => recorder.checkpoint(), 5000);
  const onVisibility = () => {
    if (document.hidden) recorder.pause();
    else recorder.resume();
  };
  document.addEventListener("visibilitychange", onVisibility);
  const cleanup = () => {
    clearInterval(ticker);
    recorder.close();
    document.removeEventListener("visibilitychange", onVisibility);
    void flushOutbox();
  };
  window.addEventListener("hashchange", cleanup, { once: true });

  const paint = () => {
    list.textContent = "";
    list.appendChild(entryRow(null, paint));
    for (const e of getJournal()) list.appendChild(entryRow(e, paint));
  };
  paint();

  // the server's copy: anything newer than ours comes in; anything the
  // server lacks goes back out through the outbox
  void api
    .getJournal()
    .then(({ entries }) => {
      if (mergeJournal(entries ?? []) && root.isConnected) paint();
      if (requeueJournal(new Set((entries ?? []).map((e) => e.id)))) void flushOutbox();
    })
    .catch(() => {});

  return root;
}
