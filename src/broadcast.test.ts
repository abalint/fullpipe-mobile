import { beforeEach, describe, expect, it } from "vitest";
import { broadcastChain, broadcastOn, broadcastStart, noteAired, setBroadcast } from "./broadcast";
import { nextUp, upNextChain } from "./upnext";
import type { Job } from "./types";

const ep = (slug: string, title: string, n: number, extra: Partial<Job> = {}): Job =>
  ({ episode_id: `ser_${slug}_e0${n}`, source: "s", state: "staged", series: slug, series_title: title, ep_no: n, ...extra }) as Job;
// three shows, in title order: Alpha (a), Beta (b), Gamma (c)
const jobs = [
  ep("a", "Alpha", 1, { state: "watched" }), ep("a", "Alpha", 2), ep("a", "Alpha", 3),
  ep("b", "Beta", 1), ep("b", "Beta", 2),
  ep("c", "Gamma", 1), ep("c", "Gamma", 2),
  { episode_id: "yt_x", source: "s", state: "staged" } as Job,
];
const all = () => true;
const ids = (c: Job[]) => c.map((j) => j.episode_id.replace("ser_", ""));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe("broadcastChain", () => {
  it("takes turns, each show advancing in its own order from its first unwatched episode", () => {
    expect(ids(broadcastChain(jobs, {}, undefined, all))).toEqual([
      "a_e02", "b_e01", "c_e01", "a_e03", "b_e02", "c_e02",
    ]);
  });
  it("continues with the show after the one playing, and resumes that one past the episode", () => {
    expect(ids(broadcastChain(jobs, { episodeId: "ser_b_e01" }, undefined, all))).toEqual([
      "c_e01", "a_e02", "b_e02", "c_e02", "a_e03",
    ]);
  });
  it("starts after the show that aired last, wrapping round", () => {
    expect(ids(broadcastChain(jobs, { slug: "c" }, undefined, all, 2))).toEqual(["a_e02", "b_e01"]);
    expect(ids(broadcastChain(jobs, { slug: "gone" }, undefined, all, 1))).toEqual(["a_e02"]);
  });
  it("a show sits out from its first episode that is not on the phone", () => {
    const has = (id: string) => id !== "ser_b_e01" && id !== "ser_a_e03";
    expect(ids(broadcastChain(jobs, {}, undefined, has))).toEqual(["a_e02", "c_e01", "c_e02"]);
  });
  it("skips episodes the phone has just finished", () => {
    const finished = new Set(["ser_a_e02"]);
    expect(ids(broadcastChain(jobs, {}, finished, all, 1))).toEqual(["a_e03"]);
  });
  it("is empty with nothing to air", () => {
    expect(broadcastChain(jobs, {}, undefined, () => false)).toEqual([]);
    expect(broadcastChain([jobs[7]], {}, undefined, all)).toEqual([]);
  });
});

describe("broadcastStart", () => {
  it("picks up after the last show aired", () => {
    expect(broadcastStart(jobs, undefined, all)?.episode_id).toBe("ser_a_e02");
    noteAired("a");
    expect(broadcastStart(jobs, undefined, all)?.episode_id).toBe("ser_b_e01");
  });
});

describe("the roll-on while broadcasting", () => {
  const put = (id: string) => localStorage.setItem(`fp.video.${id}`, JSON.stringify({ path: `v/${id}.mp4`, bytes: 1 }));
  it("stays inside the series when off, changes show when on", () => {
    for (const j of jobs) put(j.episode_id);
    expect(broadcastOn()).toBe(false);
    expect(nextUp(jobs, "ser_a_e02")?.episode_id).toBe("ser_a_e03");
    setBroadcast(true);
    expect(nextUp(jobs, "ser_a_e02")?.episode_id).toBe("ser_b_e01");
    expect(ids(upNextChain(jobs, "ser_a_e02")).slice(0, 3)).toEqual(["b_e01", "c_e01", "a_e03"]);
    setBroadcast(false);
    expect(nextUp(jobs, "ser_a_e02")?.episode_id).toBe("ser_a_e03");
  });
});
