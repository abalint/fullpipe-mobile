// Choice recording: what was picked and what else was on offer.
// Run: npx vitest run

import { beforeEach, describe, expect, it } from "vitest";
import { noteArrival, noteSurface, offeredNow, recordChoice, recordSkip } from "./choice";
import { nextUp, noteHeard, noteSkipped, upNextChain } from "./upnext";
import { cacheJobs, getOutbox } from "./store";
import type { BehaviorEvent, ChoiceEvent, Job } from "./types";

const job = (id: string, over: Partial<Job> = {}): Job =>
  ({ episode_id: id, source: id, title: id, state: "staged", ...over }) as Job;

const JOBS: Job[] = [
  job("yt_a"),
  job("yt_b"),
  job("yt_watched", { state: "watched" }),
  job("yt_busy", { state: "transcribing" }),
  job("yt_clip", { light: true }),
  job("yt_shelved", { passive: true }),
  job("page_x", { kind: "page" }),
  job("ser_s_e02", { series: "s", ep_no: 2 }),
];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  cacheJobs(JOBS);
});

describe("offeredNow", () => {
  it("is the ready, unwatched videos — no pages, clips, shelved or in-flight rows", () => {
    localStorage.setItem("fp.video.yt_a", JSON.stringify({ path: "v", size: 1, at: "x" }));
    expect(offeredNow(JOBS, new Set())).toEqual([
      { id: "yt_a", on_phone: true },
      { id: "yt_b", on_phone: false },
      { id: "ser_s_e02", on_phone: false },
    ]);
    // something this phone already played through is no longer on offer
    expect(offeredNow(JOBS, new Set(["yt_b"])).map((o) => o.id)).toEqual(["yt_a", "ser_s_e02"]);
  });
});

describe("recordChoice", () => {
  const all = (): BehaviorEvent[] =>
    getOutbox().filter((a) => a.kind === "event").map((a) => (a.kind === "event" ? a.event : null)!);
  const events = () => all().filter((e): e is ChoiceEvent => e.kind === "choice");

  it("queues one event with the alternatives and the list it came from", () => {
    noteSurface("front");
    expect(recordChoice("yt_a", new Date("2026-11-29T18:00:00Z"))).toBe(true);
    const [e] = events();
    expect(e.kind).toBe("choice");
    expect(e.episode_id).toBe("yt_a");
    expect(e.surface).toBe("front");
    expect(e.series).toBe(false);
    expect(e.via).toBe("list");
    expect(e.offered.map((o) => o.id)).toEqual(["yt_a", "yt_b", "ser_s_e02"]);
  });

  it("marks an arrival by autoplay or skip as not a pick, once", () => {
    noteArrival("auto");
    recordChoice("yt_a", new Date("2026-11-29T18:00:00Z"));
    recordChoice("yt_b", new Date("2026-11-29T18:30:00Z")); // picked by hand afterwards
    expect(events().map((e) => e.via)).toEqual(["auto", "list"]);
  });

  it("records a skip with how far in and where it went", () => {
    recordSkip("yt_a", 150, 600, "yt_b", new Date("2026-11-29T18:00:00Z"));
    recordSkip("yt_a", 10, null, null);
    const skips = all().filter((e) => e.kind === "skip");
    expect(skips.map((e) => (e.kind === "skip" ? [e.fraction, e.secs, e.to] : null))).toEqual([
      [0.25, 150, "yt_b"],
      [null, 10, null],
    ]);
  });

  it("records a resume the same day once, and again on another day", () => {
    expect(recordChoice("yt_a", new Date("2026-11-29T18:00:00Z"))).toBe(true);
    expect(recordChoice("yt_a", new Date("2026-11-29T21:00:00Z"))).toBe(false);
    expect(recordChoice("yt_a", new Date("2026-11-30T18:00:00Z"))).toBe(true);
    expect(events().length).toBe(2);
  });

  it("marks a box-set episode and skips clips, pages and unknown ids", () => {
    expect(recordChoice("ser_s_e02")).toBe(true);
    expect(events()[0].series).toBe(true);
    expect(recordChoice("yt_clip")).toBe(false);
    expect(recordChoice("page_x")).toBe(false);
    expect(recordChoice("yt_nope")).toBe(false);
    expect(events().length).toBe(1);
  });
});

describe("nextUp", () => {
  const onPhone = (...ids: string[]) =>
    ids.forEach((id) => localStorage.setItem(`fp.video.${id}`, JSON.stringify({ path: "v", size: 1, at: "x" })));

  it("a box-set episode rolls on to the next episode", () => {
    cacheJobs([...JOBS, job("ser_s_e03", { series: "s", ep_no: 3 })]);
    const jobs = [...JOBS, job("ser_s_e03", { series: "s", ep_no: 3 })];
    expect(nextUp(jobs, "ser_s_e02")?.episode_id).toBe("ser_s_e03");
    expect(nextUp(jobs, "ser_s_e03")).toBeNull(); // end of the set
  });

  it("a standalone video rolls on to the next ready one on the phone, in the server's order", () => {
    const jobs = [...JOBS, job("yt_c"), job("yt_d")];
    onPhone("yt_a", "yt_b", "yt_c"); // yt_d is not downloaded
    localStorage.setItem("fp.upnext", JSON.stringify({ order: ["yt_d", "yt_c", "yt_b", "yt_a"], scores: {}, policy: {} }));
    expect(nextUp(jobs, "yt_a")?.episode_id).toBe("yt_c"); // yt_d skipped: not on the phone
    noteSkipped("yt_c");
    expect(nextUp(jobs, "yt_a")?.episode_id).toBe("yt_b"); // a skipped video is not offered again
    // never a clip, a page, a shelved or watched row, or a box-set episode
    onPhone("yt_clip", "yt_shelved", "yt_watched", "ser_s_e02", "page_x");
    noteSkipped("yt_b");
    expect(nextUp(jobs, "yt_a")).toBeNull();
  });

  it("watching never rolls on to audio content; listening takes it first", () => {
    const jobs = [job("yt_a"), job("yt_pod", { format: "podcast" }), job("yt_half"), job("yt_v"), job("yt_drama", { format: "audio-drama" })];
    onPhone("yt_a", "yt_pod", "yt_half", "yt_v", "yt_drama");
    localStorage.setItem("fp.upnext", JSON.stringify({ order: ["yt_half", "yt_pod", "yt_v", "yt_drama"], scores: {}, policy: {} }));
    expect(nextUp(jobs, "yt_a")?.episode_id).toBe("yt_half");
    noteHeard("yt_half", true); // half-heard in the player's audio mode
    expect(upNextChain(jobs, "yt_a").map((j) => j.episode_id)).toEqual(["yt_v"]);
    expect(upNextChain(jobs, "yt_a", "audio").map((j) => j.episode_id)).toEqual(["yt_half", "yt_pod", "yt_drama", "yt_v"]);
    noteHeard("yt_half", false); // played on screen again — a video again
    expect(nextUp(jobs, "yt_a")?.episode_id).toBe("yt_half");
    // nothing but audio content left: watching stops rather than switch
    expect(nextUp([jobs[0], jobs[1]], "yt_a")).toBeNull();
    expect(nextUp([jobs[0], jobs[1]], "yt_a", "audio")?.episode_id).toBe("yt_pod");
  });

  it("a box set queues the following downloaded episodes for audio mode", () => {
    const jobs = [job("s_e1", { series: "s", ep_no: 1 }), job("s_e2", { series: "s", ep_no: 2 }), job("s_e3", { series: "s", ep_no: 3 }), job("s_e4", { series: "s", ep_no: 4 })];
    onPhone("s_e2", "s_e4"); // e3 is not downloaded: the chain stops before it
    expect(upNextChain(jobs, "s_e1", "audio").map((j) => j.episode_id)).toEqual(["s_e2"]);
  });

  it("falls back to the list's own order with no server order cached", () => {
    onPhone("yt_a", "yt_b");
    expect(nextUp(JOBS, "yt_b")?.episode_id).toBe("yt_a");
  });
});
