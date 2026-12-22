import { beforeEach, expect, it, vi } from "vitest";

const pulls: string[] = [];
let fail = false;
let folder = false; // as on the phone: no folder, no download
let live = 0;
let most = 0;
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true, convertFileSrc: (u: string) => u.replace("file://", "https://localhost/_file_") },
  registerPlugin: () => ({}),
}));
vi.mock("@capacitor/filesystem", () => ({
  Directory: { Data: "DATA" },
  Filesystem: {
    mkdir: vi.fn(async () => {
      if (folder) throw new Error("exists");
      folder = true;
    }),
    downloadFile: vi.fn(async ({ url }: { url: string }) => {
      most = Math.max(most, ++live);
      await new Promise((r) => setTimeout(r, 1));
      live--;
      pulls.push(url);
      if (fail || !folder) throw new Error("404");
    }),
    getUri: vi.fn(async ({ path }: { path: string }) => ({ uri: `file:///data/${path}` })),
  },
}));
const { forgetPoster, posterSrc } = await import("./posters");

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("fp.settings", JSON.stringify({ serverUrl: "http://pc", token: "t" }));
  pulls.length = most = 0;
  fail = folder = false;
});

it("fetches a picture once, then always reads the phone's copy", async () => {
  const both = await Promise.all([posterSrc("akagi"), posterSrc("akagi")]);
  expect(both).toEqual(Array(2).fill("https://localhost/_file_/data/posters/akagi.jpg"));
  await posterSrc("akagi");
  expect(pulls).toEqual(["http://pc/series/akagi/poster?t=t"]);
  forgetPoster("akagi");
  await posterSrc("akagi");
  expect(pulls).toHaveLength(2);
});

it("a failed fetch leaves nothing behind and is tried again", async () => {
  fail = true;
  expect(await posterSrc("hotspot")).toBeNull();
  fail = false;
  expect(await posterSrc("hotspot")).toContain("posters/hotspot.jpg");
});

it("fetches two at a time and gets through all of them", async () => {
  const got = await Promise.all(Array.from({ length: 9 }, (_, i) => posterSrc(`s${i}`)));
  expect(got.every(Boolean)).toBe(true);
  expect(most).toBe(2);
});
