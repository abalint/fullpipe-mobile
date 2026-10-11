// Journal tab: the store's save / merge / delete rules, the outbox round-
// trip to /journal, and the view's new-entry row (opens empty, autosaves,
// files itself into the list when closed with text).

import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import {
  deleteJournalEntry,
  deletedJournalIds,
  getJournal,
  getOutbox,
  mergeJournal,
  requeueJournal,
  saveJournalEntry,
  saveSettings,
} from "./store";
import { flushOutbox } from "./sync";
import type { JournalEntry } from "./types";
import { entryPreview, journalView, reviewState } from "./views/journal";

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

const entry = (over: Partial<JournalEntry>): JournalEntry => ({
  id: over.id ?? Math.random().toString(16).slice(2),
  text: "今日は雨。",
  created_at: "2026-10-10T09:00:00.000Z",
  updated_at: "2026-10-10T09:00:00.000Z",
  ...over,
});

describe("journal store", () => {
  it("saves newest first and keeps only the latest unsent save per entry", () => {
    saveJournalEntry(entry({ id: "a", created_at: "2026-10-09T09:00:00.000Z" }));
    saveJournalEntry(entry({ id: "b", text: "x" }));
    saveJournalEntry(entry({ id: "b", text: "xy", updated_at: "2026-10-10T09:00:01.000Z" }));
    expect(getJournal().map((e) => e.id)).toEqual(["b", "a"]);
    expect(getJournal()[0].text).toBe("xy");
    const q = getOutbox();
    expect(q.map((a) => a.kind)).toEqual(["journal", "journal"]);
    expect(q.flatMap((a) => (a.kind === "journal" ? [a.entry.text] : []))).toEqual(["今日は雨。", "xy"]);
  });

  it("delete tombstones the id, withdraws the unsent save, queues the server delete", () => {
    saveJournalEntry(entry({ id: "a" }));
    expect(deleteJournalEntry("a")).toBe(true);
    expect(deleteJournalEntry("a")).toBe(false);
    expect(getJournal()).toEqual([]);
    expect(deletedJournalIds()).toEqual(["a"]);
    expect(getOutbox().map((a) => a.kind)).toEqual(["journal_delete"]);
    // a stale server copy doesn't resurrect it
    expect(mergeJournal([entry({ id: "a" })])).toBe(0);
    expect(getJournal()).toEqual([]);
  });

  it("merge takes what's new or newer from the server, never the outbox", () => {
    saveJournalEntry(entry({ id: "a", text: "local newer", updated_at: "2026-10-10T10:00:00.000Z" }));
    saveJournalEntry(entry({ id: "b", text: "local older", updated_at: "2026-10-10T08:00:00.000Z" }));
    const n = mergeJournal([
      entry({ id: "a", text: "server older", updated_at: "2026-10-10T09:00:00.000Z" }),
      entry({ id: "b", text: "server newer", updated_at: "2026-10-10T09:00:00.000Z" }),
      entry({ id: "c", text: "server only", created_at: "2026-10-01T09:00:00.000Z" }),
    ]);
    expect(n).toBe(2);
    const by = Object.fromEntries(getJournal().map((e) => [e.id, e.text]));
    expect(by).toEqual({ a: "local newer", b: "server newer", c: "server only" });
    expect(getOutbox().length).toBe(2); // merge queued nothing
  });

  it("merge takes the server's review whichever side has the newer text", () => {
    // local text newer than the server's, but the server has the review
    saveJournalEntry(entry({ id: "a", text: "edited", updated_at: "2026-10-11T10:00:00.000Z" }));
    const n = mergeJournal([
      entry({
        id: "a", text: "original", updated_at: "2026-10-11T09:00:00.000Z",
        review_text: "元のまま", review_notes: "- n", reviewed_at: "2026-10-11T09:30:00.000Z",
        reviewed_text: "original",
      }),
    ]);
    expect(n).toBe(1);
    const a = getJournal()[0];
    expect(a.text).toBe("edited"); // ours kept
    expect(a.review_text).toBe("元のまま");
    expect(reviewState(a)).toBe("stale"); // reviewed an earlier draft
    // the same server copy again changes nothing
    expect(mergeJournal([{ ...a, text: "original", updated_at: "2026-10-11T09:00:00.000Z" }])).toBe(0);
    // a later review lands even when the text is unchanged on both sides
    expect(mergeJournal([{
      ...a, text: "original", updated_at: "2026-10-11T09:00:00.000Z",
      review_text: "二回目", reviewed_at: "2026-10-11T11:00:00.000Z", reviewed_text: "edited",
    }])).toBe(1);
    expect(getJournal()[0].review_text).toBe("二回目");
    expect(reviewState(getJournal()[0])).toBe("current");
    // the server text winning carries its review along
    expect(mergeJournal([entry({
      id: "b", text: "srv", review_text: "r", reviewed_at: "2026-10-11T09:00:00.000Z", reviewed_text: "srv",
    })])).toBe(1);
    expect(reviewState(getJournal().find((e) => e.id === "b")!)).toBe("current");
  });

  it("posts only the phone's own fields, never the review", async () => {
    saveSettings({ serverUrl: "http://pc.ts.net:8321", token: "tok" });
    saveJournalEntry(entry({ id: "a", review_text: "keep off the wire", reviewed_at: "x" }));
    let body = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        body = String(init.body);
        return new Response(JSON.stringify({ id: "a", updated: true }), { status: 200 });
      }),
    );
    await flushOutbox();
    expect(Object.keys(JSON.parse(body)).sort()).toEqual(["created_at", "id", "text", "updated_at"]);
    vi.unstubAllGlobals();
  });

  it("requeues entries the server lacks, skipping ones already waiting", () => {
    saveJournalEntry(entry({ id: "a" }));
    saveJournalEntry(entry({ id: "b" }));
    localStorage.setItem("fp.outbox", "[]"); // pretend both flushed… but the server lost "b"
    expect(requeueJournal(new Set(["a"]))).toBe(1);
    expect(requeueJournal(new Set(["a"]))).toBe(0);
    expect(getOutbox().map((a) => (a.kind === "journal" ? a.entry.id : ""))).toEqual(["b"]);
  });

  it("flushes saves and deletes to /journal", async () => {
    saveSettings({ serverUrl: "http://pc.ts.net:8321", token: "tok" });
    saveJournalEntry(entry({ id: "a" }));
    saveJournalEntry(entry({ id: "b" }));
    deleteJournalEntry("b");
    const calls: [string, string][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push([init.method ?? "GET", String(url)]);
        return new Response(JSON.stringify({ id: "a", updated: true }), { status: 200 });
      }),
    );
    const r = await flushOutbox();
    expect(r.sent).toBe(2);
    expect(calls).toEqual([
      ["POST", "http://pc.ts.net:8321/journal"],
      ["DELETE", "http://pc.ts.net:8321/journal/b"],
    ]);
    vi.unstubAllGlobals();
  });
});

describe("journalView", () => {
  it("shows the first line as the closed row's preview", () => {
    expect(entryPreview("\n\n  first line  \nsecond")).toBe("first line");
    expect(entryPreview("   ")).toBe("");
  });

  it("new row on top opens empty, autosaves, and files itself when closed", async () => {
    vi.useFakeTimers();
    vi.spyOn(api, "getJournal").mockResolvedValue({ entries: [] });
    saveJournalEntry(entry({ id: "old", text: "yesterday" }));
    localStorage.setItem("fp.outbox", "[]");
    const view = journalView();
    document.body.appendChild(view);
    let rows = view.querySelectorAll<HTMLDetailsElement>("details.entry");
    expect(rows.length).toBe(2);
    expect(rows[0].classList.contains("new")).toBe(true);
    expect(rows[0].querySelector(".entry-date")!.textContent).toBe("New entry");
    expect(rows[1].querySelector(".entry-preview")!.textContent).toBe("yesterday");

    const ta = rows[0].querySelector("textarea")!;
    expect(ta.value).toBe("");
    rows[0].open = true;
    rows[0].dispatchEvent(new Event("toggle"));
    ta.value = "今日は\n雨。";
    ta.dispatchEvent(new Event("input"));
    expect(getJournal().length).toBe(1); // not yet — debounce
    vi.advanceTimersByTime(700);
    expect(getJournal().length).toBe(2);
    expect(getJournal()[0].text).toBe("今日は\n雨。");
    expect(getOutbox().map((a) => a.kind)).toEqual(["journal"]);

    // keep typing: the same entry, one outbox action
    ta.value = "今日は\n雨。寒い。";
    ta.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(700);
    expect(getJournal().length).toBe(2);
    expect(getOutbox().length).toBe(1);

    // closing files it: the list rebuilds with a fresh new row on top
    rows[0].open = false;
    rows[0].dispatchEvent(new Event("toggle"));
    rows = view.querySelectorAll<HTMLDetailsElement>("details.entry");
    expect(rows.length).toBe(3);
    expect(rows[0].classList.contains("new")).toBe(true);
    expect(rows[0].querySelector("textarea")!.value).toBe("");
    expect(rows[1].querySelector(".entry-preview")!.textContent).toBe("今日は");
    expect(rows[1].querySelector("textarea")!.value).toBe("今日は\n雨。寒い。");
    expect(rows[2].querySelector(".entry-preview")!.textContent).toBe("yesterday");
    vi.useRealTimers();
    view.remove();
  });

  it("shows the review under a reviewed entry and marks the closed row", () => {
    vi.useFakeTimers();
    vi.spyOn(api, "getJournal").mockResolvedValue({ entries: [] });
    saveJournalEntry(entry({
      id: "r", text: "今日は雨。", review_text: "今日雨だね。", review_notes: "- は dropped",
      reviewed_at: "2026-10-11T10:00:00.000Z", reviewed_text: "今日は雨。",
    }));
    saveJournalEntry(entry({ id: "plain", text: "nothing yet", created_at: "2026-10-09T09:00:00.000Z" }));
    const view = journalView();
    document.body.appendChild(view);
    const rows = view.querySelectorAll<HTMLDetailsElement>("details.entry");
    const reviewed = rows[1];
    const plain = rows[2];
    expect(reviewed.querySelector(".entry-mark")!.textContent).toBe("✓");
    expect(reviewed.querySelector(".entry-mark")!.classList.contains("stale")).toBe(false);
    expect(plain.querySelector(".entry-mark")!.textContent).toBe("");
    expect((plain.querySelector(".entry-review") as HTMLElement).hidden).toBe(true);
    const box = reviewed.querySelector(".entry-review") as HTMLElement;
    expect(box.hidden).toBe(false);
    expect(box.querySelector(".review-text")!.textContent).toBe("今日雨だね。");
    expect(box.querySelector(".review-notes")!.textContent).toBe("- は dropped");
    expect(box.querySelector(".review-when")!.textContent).not.toBe("for an earlier draft");

    // editing the entry after the review: ✓ greys, block says it's for an earlier draft
    const ta = reviewed.querySelector("textarea")!;
    ta.value = "今日は雨。寒い。";
    ta.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(700);
    expect(reviewed.querySelector(".entry-mark")!.classList.contains("stale")).toBe(true);
    expect(box.classList.contains("stale")).toBe(true);
    expect(box.querySelector(".review-when")!.textContent).toBe("for an earlier draft");
    expect(getJournal().find((e) => e.id === "r")!.review_text).toBe("今日雨だね。"); // kept locally
    vi.useRealTimers();
    view.remove();
  });

  it("an empty new row closed again saves nothing", () => {
    vi.spyOn(api, "getJournal").mockResolvedValue({ entries: [] });
    const view = journalView();
    const row = view.querySelector<HTMLDetailsElement>("details.entry.new")!;
    row.open = true;
    row.dispatchEvent(new Event("toggle"));
    row.open = false;
    row.dispatchEvent(new Event("toggle"));
    expect(getJournal()).toEqual([]);
    expect(getOutbox()).toEqual([]);
    expect(view.querySelectorAll("details.entry").length).toBe(1);
  });
});
