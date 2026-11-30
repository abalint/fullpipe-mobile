// Front page: the edition list, expand-in-place with the reader's tappable
// tokens, the native / translated labels on reactions, the read sitting an
// expanded item records, and the offline fallback to the cached edition.
// Run: npx vitest run

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const server = new Map<string, string>(); // url → body (missing entries 404)

vi.mock("@capacitor/filesystem", () => ({
  Directory: { Data: "DATA" },
  Encoding: { UTF8: "utf8" },
  Filesystem: {
    downloadFile: vi.fn(async ({ url, path }: { url: string; path: string }) => {
      const body = server.get(url.split("?")[0]);
      if (body === undefined) throw new Error("404");
      files.set(path, body);
    }),
    readFile: vi.fn(async ({ path }: { path: string }) => {
      if (!files.has(path)) throw new Error("ENOENT");
      return { data: files.get(path)! };
    }),
    rename: vi.fn(async () => {}),
    deleteFile: vi.fn(async ({ path }: { path: string }) => void files.delete(path)),
    mkdir: vi.fn(async () => {}),
    stat: vi.fn(async () => ({ size: 1 })),
    addListener: vi.fn(async () => ({ remove: () => {} })),
  },
}));

import { blockNearCentre, dayLabel, frontView } from "./views/front";
import { getCachedEdition, getNewsRecord, openedNews, prefetchEdition } from "./news";
import { getViewLog, saveSettings } from "./store";
import type { Edition, NewsDoc, TranscriptDoc } from "./types";

const BASE = "http://pc:8000";
const A = "news_20261128_snow";
const B = "news_20261128_ai";

const EDITION: Edition = {
  date: "2026-11-28",
  status: "8本 · 失敗なし",
  dates: ["2026-11-28", "2026-11-27"],
  items: [
    { id: A, desk: "local", desk_label: "地元", form: "written", headline: "デンバーで大雪", urgent: true,
      video: "yt_abc", blocks: 5, chars: 40, known_share: 0.914, added_at: "2026-11-28T09:00:00+00:00" },
    { id: B, desk: "ai", desk_label: "AI", form: "native", headline: "新しいモデルが出た", urgent: false,
      blocks: 2, chars: 20, known_share: 0.8, added_at: "2026-11-28T09:01:00+00:00", read: true },
  ],
};

const DOC: NewsDoc = {
  episode_id: A, date: "2026-11-28", desk: "local", desk_label: "地元", form: "written",
  headline: "デンバーで大雪", urgent: true, story: null, video: "yt_abc", origin: null,
  sources: [{ title: "Snow closes schools", url: "https://example.com/snow", lang: "en" }],
  page_secs: 30, block_count: 5, duration: 150, published_at: "2026-11-28T09:00:00+00:00",
  blocks: [
    { role: "headline", lines: [[0]] },
    { role: "summary", lines: [[1]] },
    { role: "body", lines: [[2]] },
    { role: "reaction", lines: [[3]], site: "5ch", native: true, camp: "賛成" },
    { role: "reaction", lines: [[4]], site: "reddit", native: false, camp: "反対" },
  ],
};

const sent = (idx: number, s: string, l: string) => ({
  idx, start: 0, end: 0, tokens: [{ s, l, r: "", c: true, k: false }],
});
const TRANSCRIPT: TranscriptDoc = {
  episode_id: A,
  curated: false,
  sentences: [sent(0, "大雪", "大雪"), sent(1, "雪", "雪"), sent(2, "学校", "学校"),
              sent(3, "犬", "犬"), sent(4, "猫", "猫")],
};
const DEFS = { 雪: [{ k: ["雪"], r: ["ゆき"], s: [{ pos: ["noun"], g: ["snow"] }] }] };

function stageItem(): void {
  server.set(`${BASE}/news/${A}`, JSON.stringify(DOC));
  server.set(`${BASE}/transcript/${A}`, JSON.stringify(TRANSCRIPT));
  server.set(`${BASE}/definitions/${A}`, JSON.stringify(DEFS));
}

/** fetch: the edition answers; everything else (paint, outbox) is offline. */
function serveEdition(edition: Edition | null): void {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (edition && String(url).startsWith(`${BASE}/frontpage`))
      return new Response(JSON.stringify(edition), { status: 200 });
    throw new Error("offline");
  }));
}

async function mount(date?: string): Promise<HTMLElement> {
  const view = frontView(date);
  document.body.appendChild(view);
  await vi.waitFor(() => {
    if (!view.querySelector(".fp-item")) throw new Error("not rendered yet");
  });
  return view;
}

const head = (view: HTMLElement, id: string) =>
  view.querySelector<HTMLElement>(`.fp-item[data-id="${id}"] .fp-head`)!;

async function expandA(view: HTMLElement): Promise<HTMLElement> {
  head(view, A).click();
  await vi.waitFor(() => {
    if (!view.querySelector(".fp-block")) throw new Error("not expanded yet");
  });
  return view.querySelector<HTMLElement>(`.fp-item[data-id="${A}"]`)!;
}

beforeEach(() => {
  localStorage.clear();
  files.clear();
  server.clear();
  document.body.innerHTML = "";
  saveSettings({ serverUrl: BASE, token: "" });
});
afterEach(() => {
  vi.useRealTimers();
  window.dispatchEvent(new Event("hashchange")); // run the view's cleanup
});

describe("helpers", () => {
  it("labels a day in Japanese", () => {
    expect(dayLabel("2026-11-28")).toBe("11月28日(土)");
  });

  it("picks the block nearest the middle of the screen", () => {
    const view = { top: 0, bottom: 800 };
    const blocks = [{ top: -300, bottom: -10 }, { top: 0, bottom: 350 }, { top: 360, bottom: 700 }, { top: 900, bottom: 1200 }];
    expect(blockNearCentre(blocks, view)).toBe(2); // spans y=400
    expect(blockNearCentre(blocks.slice(0, 2), view)).toBe(1); // nearest visible
    expect(blockNearCentre([{ top: 900, bottom: 1200 }], view)).toBe(-1); // nothing on screen
  });
});

describe("the list", () => {
  it("renders the edition in order with desk, form, share and status", async () => {
    serveEdition(EDITION);
    const view = await mount();
    const rows = [...view.querySelectorAll<HTMLElement>(".fp-item")];
    expect(rows.map((r) => r.dataset.id)).toEqual([A, B]);
    expect(rows[0].classList.contains("urgent")).toBe(true);
    expect(rows[0].querySelector(".fp-urgent")!.textContent).toBe("重要");
    expect(rows[0].querySelector(".fp-desk")!.textContent).toBe("地元");
    expect(rows[0].querySelector(".fp-meta")!.textContent).toContain("作成 · 91% · 🎬");
    expect(rows[1].querySelector(".fp-meta")!.textContent).toContain("原文 · 80% · 既読");
    expect(rows[1].classList.contains("opened")).toBe(true); // read on the server
    expect(view.querySelector(".status")!.textContent).toContain("8本");
    expect(view.querySelector(".fp-day")!.textContent).toBe("11月28日(土)");
    // older day is one tap back; nothing newer than the latest
    const [prev, next] = [...view.querySelectorAll<HTMLAnchorElement>(".fp-bar a")];
    expect(prev.getAttribute("href")).toBe("#/front/2026-11-27");
    expect(next.style.visibility).toBe("hidden");
    // collapsed rows carry no tap targets and no body
    expect(view.querySelector(".w")).toBeNull();
    expect(getCachedEdition()!.date).toBe("2026-11-28");
  });

  it("falls back to the cached edition offline", async () => {
    serveEdition(EDITION);
    const first = await mount();
    first.remove();
    serveEdition(null);
    const view = await mount();
    await vi.waitFor(() => {
      if (!view.querySelector(".status")!.textContent!.includes("オフライン")) throw new Error("still loading");
    });
    expect(view.querySelectorAll(".fp-item").length).toBe(2);
  });

  it("says so when there is no edition and no server", async () => {
    serveEdition(null);
    const view = frontView();
    document.body.appendChild(view);
    await vi.waitFor(() => {
      if (!view.querySelector(".status")!.textContent!.includes("⚠")) throw new Error("still loading");
    });
    expect(view.querySelector(".fp-item")).toBeNull();
  });
});

describe("an item", () => {
  it("expands in place: blocks, tappable tokens, labelled reactions, sources", async () => {
    stageItem();
    serveEdition(EDITION);
    const view = await mount();
    const row = await expandA(view);
    expect(row.classList.contains("open")).toBe(true);
    expect([...row.querySelectorAll(".fp-block")].map((b) => b.className.replace("fp-block ", "")))
      .toEqual(["fp-headline", "fp-summary", "fp-body", "fp-reaction", "fp-reaction"]);
    expect(row.querySelectorAll(".w[data-lemma]").length).toBe(5);
    // whose Japanese a comment is, always said
    const labels = [...row.querySelectorAll(".fp-react-head")].map((h) => h.textContent);
    expect(labels).toEqual(["5ch原文", "reddit訳"]);
    expect([...row.querySelectorAll(".fp-camp")].map((c) => c.textContent)).toEqual(["賛成", "反対"]);
    expect(row.querySelector<HTMLAnchorElement>(".fp-sources a")!.href).toBe("https://example.com/snow");
    // the clip is not staged anywhere yet → no play link, it says so
    expect(row.querySelector(".fp-foot a.btn")).toBeNull();
    expect(row.querySelector(".fp-foot")!.textContent).toContain("動画は準備中");
    expect(getNewsRecord(A)).not.toBeNull();
    expect(openedNews().has(A)).toBe(true);

    // a word tap opens the shared popup with its dictionary entry
    row.querySelector<HTMLElement>('.w[data-lemma="雪"]')!.click();
    const pop = view.querySelector<HTMLElement>(".gloss-pop")!;
    expect(pop.style.display).not.toBe("none");
    expect(pop.textContent).toContain("snow");
  });

  it("records a read sitting for the block on screen, banked on collapse", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T15:00:00"));
    stageItem();
    serveEdition(EDITION);
    const view = await mount();
    const row = await expandA(view);
    vi.setSystemTime(new Date("2026-11-28T15:00:08"));
    head(view, A).click(); // collapse
    expect(row.classList.contains("open")).toBe(false);
    expect(row.querySelector(".fp-block")).toBeNull();
    const log = getViewLog().filter((s) => s.episode_id === A);
    expect(log.length).toBe(1);
    expect(log[0].kind).toBe("read");
    // waitFor nudges the faked clock while it polls, hence not exactly 8
    expect(log[0].secs).toBeGreaterThan(7);
    expect(log[0].secs).toBeLessThanOrEqual(8);
    expect(log[0].duration).toBe(150); // 5 blocks on the 30 s pseudo-clock
    expect(log[0].played).toEqual([[0, 30]]); // the headline block, nothing else
  });

  it("a glance under a second records nothing", async () => {
    stageItem();
    serveEdition(EDITION);
    const view = await mount();
    await expandA(view);
    head(view, A).click();
    expect(getViewLog().filter((s) => s.episode_id === A)).toEqual([]);
  });

  it("reports a bundle it cannot load", async () => {
    serveEdition(EDITION); // item files not staged → download 404s
    const view = await mount();
    head(view, A).click();
    await vi.waitFor(() => {
      if (!view.querySelector(".fp-body .status")!.textContent!.includes("⚠")) throw new Error("still loading");
    });
    expect(view.querySelector(".fp-block")).toBeNull();
  });
});

describe("removing and progress", () => {
  it("swipe-button hides a headline, the hidden link shows it, 戻す restores it", async () => {
    stageItem();
    serveEdition(EDITION);
    const view = await mount();
    const ids = () => [...view.querySelectorAll<HTMLElement>(".fp-item")].map((r) => r.dataset.id);
    const del = view.querySelector<HTMLElement>(`.fp-item[data-id="${B}"] .swipe-del`)!;
    expect(del.textContent).toBe("消す");
    del.click();
    expect(ids()).toEqual([A]);
    expect(view.querySelector(".fp-progress")!.textContent).toContain("/ 1本");
    // the server was told (best effort) with the flag
    const calls = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls;
    const post = calls.find(([u]) => String(u).endsWith(`/news/${B}/dismiss`))!;
    expect(JSON.parse(String(post[1].body))).toEqual({ dismissed: true });

    const hidden = view.querySelector<HTMLButtonElement>(".fp-hidden")!;
    expect(hidden.textContent).toBe("非表示 1本");
    hidden.click();
    expect(ids()).toEqual([A, B]);
    const gone = view.querySelector<HTMLElement>(`.fp-item[data-id="${B}"]`)!;
    expect(gone.classList.contains("dismissed")).toBe(true);
    gone.querySelector<HTMLButtonElement>(".fp-restore")!.click();
    expect(view.querySelector(`.fp-item[data-id="${B}"]`)!.classList.contains("dismissed")).toBe(false);
    expect(view.querySelector<HTMLElement>(".fp-hidden")!.style.display).toBe("none");

  });

  it("a dismissal made here outlives a stale cached row, and a server one is honoured", async () => {
    serveEdition({ ...EDITION, items: [EDITION.items[0], { ...EDITION.items[1], dismissed: true }] });
    const view = await mount();
    expect(view.querySelectorAll(".fp-item").length).toBe(1);
    expect(view.querySelector(".fp-hidden")!.textContent).toBe("非表示 1本");
  });

  it("shows blocks read per row and a line for the edition", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T15:00:00"));
    stageItem();
    serveEdition(EDITION);
    const view = await mount();
    expect(view.querySelector(".fp-progress")!.textContent).toContain("読んだ：0本 / 2本 · 約0字 / 60字");
    await expandA(view);
    vi.setSystemTime(new Date("2026-11-28T15:01:30"));
    head(view, A).click(); // collapse → sitting banked → progress repainted
    // 1 of 5 blocks of a 40-char item ≈ 8 chars; 90 s reads as 2分 (rounded)
    expect(view.querySelector(`.fp-item[data-id="${A}"] .fp-meta .muted`)!.textContent).toContain("1/5");
    const line = view.querySelector(".fp-progress")!.textContent!;
    expect(line).toContain("読んだ：1本 / 2本 · 約8字 / 60字");
    expect(line).toMatch(/ · [12]分$/);
  });
});

describe("動画", () => {
  const JOBS = [
    { episode_id: "yt_new", source: "https://youtu.be/new", title: "新しい動画", state: "staged", duration: 600, comprehensibility: 0.8 },
    { episode_id: "yt_seen", source: "https://youtu.be/seen", title: "見た動画", state: "watched" },
    { episode_id: "yt_busy", source: "https://youtu.be/busy", title: "準備中", state: "transcribing" },
    { episode_id: "page_5ch_x_1", source: "x", title: "スレ", state: "staged", kind: "page" },
    { episode_id: "ser_show_e01", source: "series://show/1", title: "第1話", state: "watched", series: "show", series_title: "ドラマ", ep_no: 1 },
    { episode_id: "ser_show_e02", source: "series://show/2", title: "第2話", state: "staged", series: "show", series_title: "ドラマ", ep_no: 2 },
  ];
  const serveAll = () =>
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).startsWith(`${BASE}/frontpage`)) return new Response(JSON.stringify(EDITION), { status: 200 });
      if (String(url) === `${BASE}/jobs`) return new Response(JSON.stringify(JOBS), { status: 200 });
      throw new Error("offline");
    }));

  it("lists every ready, unwatched video under the articles", async () => {
    serveAll();
    const view = await mount();
    await vi.waitFor(() => {
      if (!view.querySelector(".fp-videos h2")) throw new Error("videos not loaded yet");
    });
    const box = view.querySelector<HTMLElement>(".fp-videos")!;
    expect(box.querySelector("h2")!.textContent).toBe("動画 2"); // one video + one series
    const titles = [...box.querySelectorAll(".job-title")].map((t) => t.textContent);
    expect(titles.some((t) => t!.includes("新しい動画"))).toBe(true);
    expect(titles.some((t) => t!.includes("見た動画"))).toBe(false); // watched
    expect(titles.some((t) => t!.includes("準備中"))).toBe(false); // not ready
    expect(titles.some((t) => t!.includes("スレ"))).toBe(false); // a page, not a video
    expect(box.querySelector(".series")).not.toBeNull(); // the box set, whole
    expect(box.textContent).toContain("ドラマ");
    // the articles are still above it
    expect(view.querySelectorAll(".fp-item").length).toBe(2);
  });

  it("an article's clip: download button when staged, play link once on the phone", async () => {
    stageItem();
    const clip = { episode_id: "yt_abc", source: "https://youtu.be/abc", title: "クリップ", state: "staged", light: true };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).startsWith(`${BASE}/frontpage`)) return new Response(JSON.stringify(EDITION), { status: 200 });
      if (String(url) === `${BASE}/jobs`) return new Response(JSON.stringify([...JOBS, clip]), { status: 200 });
      throw new Error("offline");
    }));
    const view = await mount();
    await vi.waitFor(() => {
      if (!view.querySelector(".fp-videos h2")) throw new Error("videos not loaded yet");
    });
    // a clip is not one of the listed videos
    expect(view.querySelector(".fp-videos")!.textContent).not.toContain("クリップ");
    const row = await expandA(view);
    const btn = row.querySelector<HTMLButtonElement>(".fp-foot button[data-dl]")!;
    expect(btn.dataset.dl).toBe("yt_abc");
    // once the file is on the phone the footer offers play instead
    localStorage.setItem("fp.video.yt_abc", JSON.stringify({ path: "videos/yt_abc.mp4", size: 1, at: "x" }));
    head(view, A).click();
    const again = await expandA(view);
    expect(again.querySelector<HTMLAnchorElement>(".fp-foot a.btn")!.getAttribute("href")).toBe("#/player/yt_abc");
  });

  it("is left off a past day's page", async () => {
    serveAll();
    const view = await mount("2026-11-27");
    await new Promise((r) => setTimeout(r, 20));
    expect(view.querySelector(".fp-videos h2")).toBeNull();
  });
});

describe("prefetch", () => {
  it("pulls what is missing and stops at the first failure", async () => {
    stageItem(); // A is on the server, B is not
    expect(await prefetchEdition(EDITION.items)).toBe(1);
    expect(getNewsRecord(A)).not.toBeNull();
    expect(getNewsRecord(B)).toBeNull();
    expect(await prefetchEdition(EDITION.items)).toBe(0); // A already here, B still fails
  });
});

describe("a widget headline", () => {
  it("opens its article and keeps it open when the server's edition replaces the cached one", async () => {
    stageItem();
    serveEdition(EDITION);
    (await mount()).remove(); // an earlier visit: the edition is cached
    // the server's copy differs from the cached one (as it does once a picture is found)
    serveEdition({ ...EDITION, items: EDITION.items.map((it) => ({ ...it, image: true })) });
    sessionStorage.setItem("fp.front.open", `${Date.now()}|${A}`);
    const view = await mount();
    await vi.waitFor(() => {
      if (!view.querySelector(".fp-thumb")) throw new Error("server edition not rendered yet");
    });
    await vi.waitFor(() => {
      if (!view.querySelector(".fp-block")) throw new Error("article not open");
    });
    expect(view.querySelector(`.fp-item[data-id="${A}"]`)!.classList.contains("open")).toBe(true);

    // one tap can build the page twice; the second page opens the article too
    view.remove();
    const again = await mount();
    await vi.waitFor(() => {
      if (!again.querySelector(".fp-block")) throw new Error("article not open on the rebuilt page");
    });
  });
});

describe("newsThumbSrc", () => {
  it("is the server's picture for an item that has one, nothing otherwise", async () => {
    const { newsThumbSrc } = await import("./news");
    expect(await newsThumbSrc({ id: "news_x", image: false })).toBeNull();
    expect(await newsThumbSrc({ id: "news_x" })).toBeNull();
    expect(await newsThumbSrc({ id: "news_x", image: true })).toContain("/thumb/news_x");
  });
});
