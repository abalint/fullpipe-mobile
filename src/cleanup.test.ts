// Overnight clean-up of done videos: what is swept, what is spared.
// Run: npx vitest run

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/filesystem", () => ({
  Directory: { Data: "DATA" },
  Encoding: { UTF8: "utf8" },
  Filesystem: {
    deleteFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => {
      throw new Error("ENOENT");
    }),
    mkdir: vi.fn(async () => {}),
    stat: vi.fn(async () => ({ size: 1 })),
    addListener: vi.fn(async () => ({ remove: () => {} })),
  },
}));

import { dayStart, markSkippedForCleanup, sweepable, sweepDone } from "./cleanup";
import { saveSettings } from "./store";
import type { Job, ViewSegment } from "./types";

const NOW = new Date(2026, 10, 30, 9, 0); // Mon 30 Nov, 09:00 local
const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m);

const job = (id: string, over: Partial<Job> = {}): Job =>
  ({ episode_id: id, source: id, title: id, state: "watched", ...over }) as Job;
const seg = (ep: string, when: Date, secs = 600): ViewSegment =>
  ({ id: `${ep}-${when.getTime()}`, episode_id: ep, title: ep, kind: "watch", day: "x",
     start: when.toISOString(), secs, reached: secs, duration: 600 }) as ViewSegment;
const ids = (jobs: Job[], log: ViewSegment[]) => sweepable(jobs, log, NOW).map((j) => j.episode_id);
const onPhone = (ep: string) =>
  localStorage.setItem(`fp.video.${ep}`, JSON.stringify({ path: "v", size: 1, at: "x" }));

beforeEach(() => {
  localStorage.clear();
  saveSettings({ serverUrl: "http://pc:8000", token: "" });
});

describe("the day turns over at 04:00", () => {
  it("counts a late night as still today", () => {
    expect(new Date(dayStart(at(30, 9))).getHours()).toBe(4);
    expect(new Date(dayStart(at(30, 9))).getDate()).toBe(30);
    expect(new Date(dayStart(at(30, 2))).getDate()).toBe(29); // 02:00 belongs to the 29th
  });
});

describe("sweepable", () => {
  it("takes what was finished before today and spares what was played today", () => {
    const jobs = [job("yt_old"), job("yt_today"), job("yt_latenight"), job("yt_rewatch")];
    const log = [
      seg("yt_old", at(28, 20)),
      seg("yt_today", at(30, 7)),
      seg("yt_latenight", at(30, 1)), // 01:00 last night → before today's 04:00
      seg("yt_rewatch", at(27, 20)),
      seg("yt_rewatch", at(30, 8)), // finished days ago, played again this morning
    ];
    expect(ids(jobs, log)).toEqual(["yt_old", "yt_latenight"]);
  });

  it("never takes an unfinished video, a Listen-shelf video, or anything still syncing or busy", () => {
    const jobs = [
      job("yt_unwatched", { state: "staged" }),
      job("yt_shelved", { passive: true }),
      job("yt_pushing", { state: "pushing" }),
      job("page_x", { kind: "page" }),
      job("manga_x", { kind: "manga" }),
      job("yt_done"),
    ];
    const log = jobs.map((j) => seg(j.episode_id, at(28, 20), 100)); // short plays: not finished locally
    expect(ids(jobs, log)).toEqual(["yt_done"]);
  });

  it("takes a skipped video the next day, not the day it was skipped", () => {
    const jobs = [job("yt_skip_old", { state: "staged" }), job("yt_skip_now", { state: "staged" })];
    markSkippedForCleanup("yt_skip_old", at(29, 21));
    markSkippedForCleanup("yt_skip_now", at(30, 8));
    expect(ids(jobs, [])).toEqual(["yt_skip_old"]);
  });

  it("takes a box-set episode only when its file is on the phone", () => {
    const jobs = [job("ser_s_e01", { series: "s", ep_no: 1 }), job("ser_s_e02", { series: "s", ep_no: 2 })];
    const log = [seg("ser_s_e01", at(28, 20)), seg("ser_s_e02", at(28, 21))];
    onPhone("ser_s_e02");
    expect(ids(jobs, log)).toEqual(["ser_s_e02"]);
  });

  it("goes by the row's last change when the phone has no play on record", () => {
    expect(ids([job("yt_a", { updated_at: at(25, 12).toISOString() })], [])).toEqual(["yt_a"]);
    expect(ids([job("yt_b", { updated_at: at(30, 8).toISOString() })], [])).toEqual([]);
  });
});

describe("sweepDone", () => {
  it("deletes a standalone video on the server, a box-set episode only on the phone", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(url).replace("http://pc:8000", "")}`);
      return new Response("{}", { status: 200 });
    }));
    const jobs = [job("yt_old"), job("ser_s_e02", { series: "s", ep_no: 2 }), job("yt_today")];
    localStorage.setItem("fp.viewlog", JSON.stringify([
      seg("yt_old", at(28, 20)), seg("ser_s_e02", at(28, 21)), seg("yt_today", at(30, 8)),
    ]));
    onPhone("ser_s_e02");
    const gone = await sweepDone(jobs, NOW);
    expect(gone).toEqual(["yt_old", "ser_s_e02"]);
    expect(calls).toEqual(["DELETE /jobs/yt_old"]); // the series row is untouched on the server
  });

  it("stops quietly when the server is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
    localStorage.setItem("fp.viewlog", JSON.stringify([seg("yt_old", at(28, 20))]));
    expect(await sweepDone([job("yt_old")], NOW)).toEqual([]);
  });
});
