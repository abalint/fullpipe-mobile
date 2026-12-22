import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheJobs } from "./store";
import type { Job, MangaLibrarySeries } from "./types";
import { mangaListView, mangaShowView } from "./views/pages";

const vol = (slug: string, n: number, extra: Partial<Job> = {}): Job =>
  ({
    episode_id: `manga_${slug}_v0${n}`, source: "s", kind: "manga", state: "staged", title: `${slug} Vol. ${n}`,
    series: slug, series_title: slug.toUpperCase(), ep_no: n, ...extra,
  }) as Job;
const read = { state: "watched" } as const;
const jobs = [
  vol("phone", 1, read), vol("phone", 2), vol("phone", 3),
  vol("fresh", 1), vol("half", 1, read), vol("half", 2), vol("loved", 1, { ...read, series_rating: 2 }),
  vol("nope", 1, { series_rating: -1 }), vol("raw", 1, { state: "queued" }),
  { episode_id: "ser_show_e01", source: "s", state: "staged", series: "show", series_title: "Show", ep_no: 1 } as Job,
];
const lib = (slug: string, ingested: boolean, states: (string | null)[]): MangaLibrarySeries =>
  ({ name: slug.toUpperCase(), slug, ingested, remote_dir: `/m/${slug}`,
     volumes: states.map((state, i) => ({ vol_no: i + 1, label: "", pages: 200, id: `manga_${slug}_v0${i + 1}`, state })) }) as MangaLibrarySeries;
const rec = (pages: number) => JSON.stringify({ pageCount: 10, pagesDownloaded: pages, docPath: "d", transcriptPath: "t" });

let posted: { url: string; body: unknown }[];
beforeEach(() => {
  localStorage.clear();
  posted = [];
  localStorage.setItem("fp.settings", JSON.stringify({ serverUrl: "http://pc", token: "t" }));
  localStorage.setItem("fp.manga.manga_phone_v02", rec(10));
  localStorage.setItem("fp.readpage.library", JSON.stringify([lib("fresh", true, ["staged", null, null]), lib("gto", false, [null, null])]));
  cacheJobs(jobs);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("offline"))));
});
afterEach(() => vi.unstubAllGlobals());

const shelves = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(".sp-shelf")].map((s) =>
    `${s.dataset.shelf}${s.classList.contains("collapsed") ? " (folded)" : ""}: ${[...s.querySelectorAll(".sp-title")].map((t) => t.textContent)}`);

describe("the Read tab", () => {
  it("shelves manga the way the Series page does, and nothing but manga", () => {
    const root = mangaListView();
    expect(shelves(root)).toEqual([
      "onphone: PHONE", "ready: FRESH", "started (folded): HALF", "watched: LOVED", "library: GTO",
      "disliked (folded): NOPE", "preparing (folded): RAW",
    ]);
    const row = root.querySelector(".sp-row")!;
    expect(row.textContent).toContain("1 on phone · 1/3 read");
    expect(row.querySelector(".btn")!.getAttribute("href")).toBe("#/manga/manga_phone_v02");
  });
  it("a half-pulled volume stays with the phone's, to be resumed", () => {
    localStorage.setItem("fp.manga.manga_fresh_v01", rec(4));
    expect(shelves(mangaListView())[0]).toBe("onphone: FRESH,PHONE");
  });
  it("search reaches the folded shelves and the library", () => {
    const root = mangaListView();
    const find = root.querySelector<HTMLInputElement>(".sp-search")!;
    for (const [q, want] of [["nope", ["disliked: NOPE"]], ["gt", ["library: GTO"]]] as const) {
      find.value = q;
      find.dispatchEvent(new Event("input"));
      expect(shelves(root)).toEqual(want);
    }
    find.value = "";
    find.dispatchEvent(new Event("input"));
  });
  it("a manga's page lists its volumes and queues the ones still in the library", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") posted.push({ url, body: JSON.parse(String(init.body)) });
      const body = url.endsWith("/jobs") ? jobs
        : url.includes("/manga/library") ? { root: "/m", scanning: false, series: JSON.parse(localStorage.getItem("fp.readpage.library")!) }
        : { enqueued: ["x"], already: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    const root = mangaShowView("fresh");
    document.body.appendChild(root);
    await vi.waitFor(() => expect(root.querySelectorAll(".sp-have button")).toHaveLength(2));
    expect([...root.querySelectorAll(".job-title")].map((t) => t.textContent)).toEqual(["Vol 1"]);
    expect(root.querySelector(".thumbs")).not.toBeNull();
    root.querySelector<HTMLButtonElement>(".sp-have button")!.click();
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({ url: "http://pc/manga/ingest", body: { remote_dir: "/m/fresh", volumes: [2] } });
    root.remove();
  });
  it("a folder of chapters is called that", () => {
    const magi = lib("magi", false, [null, null]);
    magi.volumes.forEach((v) => (v.pages = 20));
    localStorage.setItem("fp.readpage.library", JSON.stringify([magi]));
    expect(mangaListView().querySelector('[data-shelf="library"] .sp-facts')!.textContent).toBe("2 chapters");
    expect(mangaShowView("magi").querySelector(".sp-have-title")!.textContent).toBe("Ch 1");
  });
  it("one never set up has a page too, with only volumes to queue", () => {
    const root = mangaShowView("gto");
    expect(root.querySelector("h1")!.textContent).toBe("GTO");
    expect(root.querySelectorAll(".sp-have")).toHaveLength(2);
    expect(root.querySelector(".thumbs")).toBeNull();
  });
});
