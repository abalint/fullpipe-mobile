// News clips back to back: a news clip rolls on to the next news clip on the
// phone (never a curated video), and the one left behind is deleted with its
// marks and sitting still flushing first.

import { beforeEach, describe, expect, it } from "vitest";
import { isNewsClip, newsClipChain, retireNewsClip, retiredNewsClips } from "./newsclips";
import { nextUp } from "./upnext";
import { cycleTap, deletedEpisodes, getOutbox, pushAction } from "./store";
import type { Job } from "./types";

const job = (id: string, extra: Partial<Job> = {}): Job =>
  ({ episode_id: id, source: `https://youtu.be/${id}`, title: id, state: "staged", ...extra }) as Job;

const onPhone = (...ids: string[]) => {
  for (const id of ids)
    localStorage.setItem(`fp.video.${id}`, JSON.stringify({ path: `videos/${id}.mp4`, bytes: 1 }));
};

beforeEach(() => localStorage.clear());

describe("news clip roll-on", () => {
  const jobs = [
    job("yt_vid", {}), // a curated video — never the next thing after a clip
    job("yt_c1", { light: true }),
    job("yt_c2", { light: true }),
    job("yt_c3", { light: true }),
    job("yt_c4", { light: true }),
  ];

  it("goes to the next news clip on the phone, in list order, wrapping round", () => {
    onPhone("yt_vid", "yt_c1", "yt_c2", "yt_c4");
    expect(isNewsClip(jobs[1])).toBe(true);
    expect(nextUp(jobs, "yt_c2")?.episode_id).toBe("yt_c4"); // c3 is not downloaded
    expect(newsClipChain(jobs, "yt_c2").map((j) => j.episode_id)).toEqual(["yt_c4", "yt_c1"]);
  });

  it("never rolls on from a clip to a curated video", () => {
    onPhone("yt_vid", "yt_c1");
    expect(nextUp(jobs, "yt_c1")).toBeNull();
  });

  it("skips clips already deleted on the phone", () => {
    onPhone("yt_c1", "yt_c2", "yt_c3");
    localStorage.setItem("fp.deleted", JSON.stringify({ yt_c2: "2026-12-05T00:00:00Z" }));
    expect(nextUp(jobs, "yt_c1")?.episode_id).toBe("yt_c3");
  });
});

describe("retireNewsClip", () => {
  it("deletes the clip but keeps its sitting and marks ahead of the DELETE", async () => {
    onPhone("yt_c1");
    pushAction({
      id: "v1",
      kind: "viewtime",
      segment: { id: "s1", episode_id: "yt_c1", kind: "watch", day: "2026-12-05", start: "", secs: 30 },
    } as never);
    cycleTap("yt_c1", "雪");
    await retireNewsClip("yt_c1");
    const kinds = getOutbox().map((a) => a.kind);
    expect(kinds).toEqual(["viewtime", "taps", "delete"]);
    expect("yt_c1" in deletedEpisodes()).toBe(true);
    expect(retiredNewsClips().has("yt_c1")).toBe(true);
  });
});
