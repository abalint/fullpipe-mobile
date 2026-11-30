import { beforeEach, describe, expect, it } from "vitest";
import { applyWidgetRoute, todaySecs, wantedArticle, widgetAudio, widgetHeadlines, widgetShows } from "./widget";
import type { EditionItem, Job, ViewSegment } from "./types";

const item = (id: string, extra: Partial<EditionItem> = {}): EditionItem =>
  ({ id, desk: "tech", desk_label: "テック", form: "written", headline: `見出し ${id}`, urgent: false, blocks: 3, chars: 100, known_share: 0.9, added_at: "", ...extra }) as EditionItem;
const ep = (slug: string, n: number, extra: Partial<Job> = {}): Job =>
  ({ episode_id: `ser_${slug}_e0${n}`, source: "s", state: "staged", series: slug, series_title: slug.toUpperCase(), ep_no: n, duration: 1440, ...extra }) as Job;
const yt = (id: string, extra: Partial<Job> = {}): Job =>
  ({ episode_id: id, source: "s", state: "staged", title: `video ${id}`, channel: "ch", duration: 600, ...extra }) as Job;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe("widgetHeadlines", () => {
  it("keeps only what is unread, unopened and not swiped off — urgent first", () => {
    const rows = [item("a"), item("b", { read: true }), item("c"), item("d", { urgent: true }), item("e")];
    const out = widgetHeadlines(rows, new Set(["c"]), (r) => r.id === "e");
    expect(out.map((h) => h.id)).toEqual(["d", "a"]);
    expect(out[0]).toEqual({ id: "d", headline: "見出し d", desk: "テック", urgent: true, image: null });
  });
});

describe("widgetShows", () => {
  const all = () => true;
  it("offers one episode per box set, then standalone videos, part-way first", () => {
    const jobs = [ep("a", 1, { state: "watched" }), ep("a", 2), ep("a", 3), ep("b", 1), yt("yt_x")];
    const pos = (id: string) => (id === "ser_b_e01" ? 300 : null);
    const out = widgetShows(jobs, [], pos, all);
    // standalone needs a download record (none in this test) — box sets only
    expect(out.map((s) => s.id)).toEqual(["ser_b_e01", "ser_a_e02"]);
    expect(out[0]).toEqual({ id: "ser_b_e01", title: "B", sub: "EP01 · 残り19分", path: "", thumb: "", pos: 300, audio: false });
    expect(out[1].sub).toBe("EP02 · 24分");
  });
  const onPhone = (...ids: string[]) =>
    ids.forEach((id) => localStorage.setItem(`fp.video.${id}`, JSON.stringify({ path: `videos/${id}.mp4`, size: 1, at: "" })));
  it("lists standalone videos that are on the phone, audio content last", () => {
    onPhone("yt_x", "yt_pod", "yt_abcDEF12345");
    const jobs = [yt("yt_pod", { format: "podcast" }), yt("yt_x"), yt("yt_gone"), yt("yt_p", { passive: true }), yt("yt_abcDEF12345")];
    const out = widgetShows(jobs, [], () => null, all);
    expect(out.map((s) => [s.id, s.audio])).toEqual([["yt_x", false], ["yt_abcDEF12345", false], ["yt_pod", true]]);
    expect(out[0]).toEqual({ id: "yt_x", title: "video yt_x", sub: "ch · 10分", path: "", thumb: "", pos: 0, audio: false });
    expect(out[1].thumb).toBe("https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg");
  });
});

describe("widgetAudio", () => {
  it("is the watch queue's audio content on the phone — never the passive shelf — part-way first", () => {
    ["yt_pod", "yt_radio", "yt_heard", "yt_x", "yt_shelf"].forEach((id) =>
      localStorage.setItem(`fp.video.${id}`, JSON.stringify({ path: `videos/${id}.mp4`, size: 1, at: "" })));
    localStorage.setItem("fp.audio.heard", JSON.stringify(["yt_heard"]));
    const jobs = [
      yt("yt_pod", { format: "podcast" }), yt("yt_radio", { format: "talk-radio" }), yt("yt_heard"), yt("yt_x"),
      yt("yt_shelf", { format: "podcast", passive: true }), yt("yt_far", { format: "podcast" }),
    ];
    const out = widgetAudio(jobs, [], (id) => (id === "yt_heard" ? 120 : null));
    expect(out.map((j) => j.episode_id)).toEqual(["yt_heard", "yt_pod", "yt_radio"]);
  });
});

describe("todaySecs", () => {
  it("sums today's input, not journal writing or other days", () => {
    const seg = (day: string, kind: string, secs: number) => ({ day, kind, secs }) as unknown as ViewSegment;
    const log = [seg("2026-11-30", "watch", 600), seg("2026-11-30", "listen", 300), seg("2026-11-30", "write", 900), seg("2026-11-29", "watch", 50)];
    expect(todaySecs(log, "2026-11-30")).toBe(900);
  });
});

describe("applyWidgetRoute", () => {
  it("turns an article route into the front page plus the article to open", () => {
    let rerendered = 0;
    location.hash = "#/queue";
    applyWidgetRoute("#/front/~/news_20261130_x", () => rerendered++);
    expect(location.hash).toBe("#/front");
    // wanted for a few seconds (the page may be built twice for one tap), then not
    expect(wantedArticle()).toBe("news_20261130_x");
    expect(wantedArticle()).toBe("news_20261130_x");
    expect(wantedArticle(Date.now() + 60_000)).toBeNull();
    expect(wantedArticle()).toBeNull();
    // already there: the view is rebuilt so the article opens
    applyWidgetRoute("#/front/~/news_20261130_y", () => rerendered++);
    expect(rerendered).toBe(1);
    applyWidgetRoute("#/clips", () => rerendered++);
    expect(location.hash).toBe("#/clips");
  });
});
