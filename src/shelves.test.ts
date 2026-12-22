import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupSeries } from "./series";
import { kindOf, lastPlayedBySeries, matches, onShelf, shelve } from "./shelves";
import type { PhoneState } from "./shelves";
import { cacheJobs } from "./store";
import type { Job, SeriesRating, ViewSegment } from "./types";
import { queueView } from "./views/queue";
import { seriesListView, seriesShowView } from "./views/series";

const ep = (slug: string, n: number, extra: Partial<Job> = {}): Job =>
  ({
    episode_id: `ser_${slug}_e0${n}`, source: "s", state: "staged", title: `${slug} EP0${n}`,
    series: slug, series_title: slug.toUpperCase(), ep_no: n, format: "live-action", ...extra,
  }) as Job;
const seen = { state: "watched" } as const;
const down = { series_rating: -1 as SeriesRating };
const seg = (id: string, day: string, secs: number, extra: Partial<ViewSegment> = {}): ViewSegment =>
  ({ id: id + day + secs, episode_id: id, title: "", kind: "watch", day, start: `${day}T10:00:00Z`, secs, reached: 0, duration: 3000, source: "app", ...extra });

const jobs = [
  ep("fresh", 1), ep("fresh", 2),
  ep("half", 1, seen), ep("half", 2),
  ep("loved", 1, { ...seen, series_rating: 2 }),
  ep("fine", 1, seen),
  ep("nope", 1, { ...seen, ...down }), ep("nope", 2, down),
  ep("bad", 1, { ...seen, ...down }), ep("bad", 2, down),
  ep("raw", 1, { state: "queued" }),
];
const phone = (over: Partial<PhoneState> = {}): PhoneState => ({
  hasVideo: (id) => id === "ser_bad_e02",
  downloading: () => false,
  rating: (g) => g.episodes[0].series_rating ?? null,
  finished: new Set(),
  log: [],
  ...over,
});
const shelves = (p = phone()) =>
  Object.fromEntries(shelve(groupSeries(jobs).series, p).map((e) => [e.group.slug, e.shelf]));

describe("shelve", () => {
  it("puts each show on one shelf; being on the phone beats a thumbs down", () => {
    expect(shelves()).toEqual({
      bad: "onphone", fresh: "ready", half: "started", loved: "watched", fine: "watched",
      nope: "disliked", raw: "preparing",
    });
  });
  it("a show moves up as soon as its download starts", () => {
    expect(shelves(phone({ downloading: (id) => id === "ser_nope_e02" })).nope).toBe("onphone");
  });
  it("watched lists the liked first", () => {
    const all = shelve(groupSeries(jobs).series, phone());
    expect(onShelf(all, "watched").map((e) => e.group.slug)).toEqual(["loved", "fine"]);
  });
  it("a clip or a glance is not a sitting: it neither starts a show nor reorders it", () => {
    const log = [
      seg("ser_fresh_e01", "2026-12-01", 30, { source: "clip" }),
      seg("ser_fresh_e01", "2026-12-02", 900, { source: "clip" }),
      seg("ser_fresh_e01", "2026-12-03", 40),
      seg("ser_half_e01", "2026-11-01", 200),
      seg("ser_half_e02", "2026-11-01", 200),
    ];
    expect([...lastPlayedBySeries(jobs, log)]).toEqual([["half", "2026-11-01T10:00:00Z"]]);
    expect(shelves(phone({ log })).fresh).toBe("ready");
  });
  it("sorts the ready shelf by the menu", () => {
    const g = groupSeries([
      ep("a", 1, { created_at: "2026-01-01", duration: 1400, comprehensibility: 0.7 }),
      ep("b", 1, { created_at: "2026-02-01", duration: 3000, comprehensibility: 0.9 }),
    ]).series;
    const all = shelve(g, phone());
    const by = (s: "newest" | "easiest" | "shortest" | "title") => onShelf(all, "ready", s).map((e) => e.group.slug);
    expect([by("newest"), by("easiest"), by("shortest"), by("title")]).toEqual([["b", "a"], ["b", "a"], ["a", "b"], ["a", "b"]]);
  });
  it("kind goes by most episodes; search ignores spacing", () => {
    const [g] = groupSeries([ep("akaiito", 1, { series_title: "Akai Ito" })]).series;
    expect(kindOf(g)).toBe("drama");
    expect(matches("akaiito", g.title) && matches("akai i", g.title) && !matches("akagi", g.title)).toBe(true);
    const film = (format: string, duration: number) =>
      kindOf(groupSeries([ep("f", 1, { format, duration })]).series[0]);
    expect([film("animation", 7200), film("animation", 1500), film("talking-head", 7200)]).toEqual(["movie", "anime", "other"]);
  });
});

describe("the pages", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("fp.settings", JSON.stringify({ serverUrl: "http://pc", token: "t" }));
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("offline"))));
    localStorage.setItem("fp.video.ser_bad_e02", JSON.stringify({ path: "x", bytes: 1 }));
    cacheJobs(jobs);
  });
  afterEach(() => vi.unstubAllGlobals());

  const shelfNames = (root: HTMLElement) =>
    [...root.querySelectorAll<HTMLElement>(".sp-shelf")].map((s) => s.dataset.shelf + (s.classList.contains("collapsed") ? " (folded)" : ""));

  it("lists on-phone first and folds the thumbs-down away", () => {
    const root = seriesListView();
    expect(shelfNames(root)).toEqual(["onphone", "ready", "started (folded)", "watched", "disliked (folded)", "preparing (folded)"]);
    const row = root.querySelector(".sp-row")!;
    expect(row.textContent).toContain("1 on phone · 1/2 watched");
    expect(row.querySelector(".btn")!.getAttribute("href")).toBe("#/player/ser_bad_e02");
    expect(root.querySelector(".sp-card")!.getAttribute("href")).toBe("#/series/fresh");
  });
  it("search reaches the folded shelves", () => {
    const root = seriesListView();
    const find = root.querySelector<HTMLInputElement>(".sp-search")!;
    find.value = "nope";
    find.dispatchEvent(new Event("input"));
    expect(shelfNames(root)).toEqual(["disliked"]);
    find.value = "";
    find.dispatchEvent(new Event("input"));
  });
  it("tabs keep the kinds apart, uncurated library shows included", () => {
    localStorage.setItem("fp.seriespage.library", JSON.stringify([
      { title: "Frieren", year: null, episodes: 28, kind: "anime" },
      { title: "Akira", year: 1988, episodes: 1, kind: "movie" },
      { title: "Gokusen", year: 2002, episodes: 12, kind: "drama" },
    ]));
    const root = seriesListView();
    const tabs = () => [...root.querySelectorAll<HTMLButtonElement>(".sp-tabs button")];
    const held = () => [...root.querySelectorAll(".sp-have")].map((r) => r.textContent);
    expect(tabs().map((b) => b.textContent)).toEqual(["All", "Anime", "Drama", "Movies"]);
    expect(shelfNames(root)).toEqual(["onphone", "ready", "started (folded)", "watched", "library", "disliked (folded)", "preparing (folded)"]);
    tabs()[1].click();
    expect(held()).toEqual(["Frieren28 videos"]);
    expect(root.querySelector(".sp-row")).toBeNull(); // the dramas on the phone are under Drama
    tabs()[3].click();
    expect(held()).toEqual(["Akira (1988)film"]);
  });
  it("a show's page carries its episodes, unfolded", () => {
    localStorage.setItem("fp.series.collapsed.half", "1");
    const root = seriesShowView("half");
    expect(root.querySelector(".series")!.classList.contains("collapsed")).toBe(false);
    expect(root.querySelectorAll(".job")).toHaveLength(2);
    expect(root.querySelector(".series-head")!.textContent).toContain("1/2 watched");
  });
  it("the queue keeps one line for all of it", () => {
    cacheJobs([...jobs, { episode_id: "yt_x", source: "s", title: "solo", state: "staged" } as Job]);
    const root = queueView();
    expect(root.querySelector(".series-link")!.textContent).toContain("1 on phone · 7 in all");
    expect([...root.querySelectorAll(".job-title")].map((t) => t.textContent)).toEqual(["solo"]);
  });
});
