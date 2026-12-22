// Cancelling a download (downloads.ts, native path). Regression for: a phone
// download that could not be stopped — the native queue had no cancel, the
// live ⬇ button was disabled, and the notification had no action, so the
// only way out was killing the app or the server (2026-12-03).
// Run: npx vitest run

import { beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (p: unknown) => void;
const { pluginListeners, native } = vi.hoisted(() => {
  const pluginListeners = new Map<string, Listener>();
  const native = {
    enqueue: vi.fn(async () => ({ queued: true })),
    getState: vi.fn(async () => ({ active: [], results: [] })),
    ack: vi.fn(async () => {}),
    cancel: vi.fn(async () => ({ cancelled: true })),
    addListener: vi.fn(async (name: string, fn: Listener) => {
      pluginListeners.set(name, fn);
      return { remove: async () => void pluginListeners.delete(name) };
    }),
  };
  return { pluginListeners, native };
});

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => native,
}));

vi.mock("./api", () => ({
  api: {
    videoUrl: (id: string) => `http://pc/video/${id}`,
    subsUrl: (id: string) => `http://pc/video/${id}/subs`,
    transcriptUrl: (id: string) => `http://pc/transcript/${id}`,
    definitionsUrl: (id: string) => `http://pc/definitions/${id}`,
  },
  ApiError: class extends Error {},
}));

vi.mock("./store", () => ({ getSettings: () => ({ token: "tok" }) }));

vi.mock("./video", () => ({
  downloadVideo: vi.fn(),
  finalizeVideoRecord: vi.fn(async () => {}),
  videoPaths: (ep: string) => ({
    vPath: `videos/${ep}.mp4`,
    sPath: `videos/${ep}.srt`,
    tPath: `videos/${ep}.json`,
    dPath: `videos/${ep}.defs.json`,
  }),
}));

import {
  activeDownloads,
  bindDownloadButton,
  cancelDownload,
  downloadError,
  downloadStatus,
  installDownloads,
  startDownload,
  wasCancelled,
  watchDownloads,
} from "./downloads";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("cancelling a download", () => {
  beforeEach(async () => {
    await cancelDownload(); // settle anything a previous test left live
    native.cancel.mockClear();
    native.enqueue.mockClear();
  });

  it("a live button shows ✕ and a tap cancels instead of re-starting", async () => {
    const btn = bindDownloadButton(document.createElement("button"), { ep: "ep1", idle: "⬇ video", prefix: "⬇" });
    const root = document.createElement("div");
    root.append(btn);
    document.body.appendChild(root);
    watchDownloads(root);

    btn.click();
    await tick();
    expect(native.enqueue).toHaveBeenCalledTimes(1);
    expect(btn.disabled).toBe(false); // live but stoppable
    expect(btn.textContent).toBe("⬇ queued ✕");

    installDownloads();
    pluginListeners.get("progress")!({ episodeId: "ep1", bytes: 30, total: 100, phase: "video" });
    expect(btn.textContent).toBe("⬇ 30% ✕");

    btn.click();
    await tick();
    expect(native.cancel).toHaveBeenCalledWith({ episodeId: "ep1" });
    expect(native.enqueue).toHaveBeenCalledTimes(1); // no second start
    expect(downloadStatus("ep1")).toBeNull();
    expect(downloadError("ep1")).toBeNull(); // not a failure: no "retry"
    expect(btn.textContent).toBe("⬇ video");
    expect(wasCancelled("ep1")).toBe(true);
    root.remove();
  });

  it("the native 'cancelled' result (notification Cancel) settles quietly", async () => {
    installDownloads();
    await startDownload("ep2");
    pluginListeners.get("done")!({ episodeId: "ep2", ok: false, error: "cancelled", files: {} });
    await tick();
    expect(downloadStatus("ep2")).toBeNull();
    expect(downloadError("ep2")).toBeNull();
    expect(wasCancelled("ep2")).toBe(true);
  });

  it("cancel all stops every live episode; a tap later clears the mark", async () => {
    await startDownload("ep3");
    await startDownload("ep4");
    expect(activeDownloads().sort()).toEqual(["ep3", "ep4"]);
    await cancelDownload();
    expect(native.cancel).toHaveBeenCalledWith({});
    expect(activeDownloads()).toEqual([]);
    expect(wasCancelled("ep3") && wasCancelled("ep4")).toBe(true);
    await startDownload("ep3");
    expect(wasCancelled("ep3")).toBe(false);
  });

  it("a real failure still offers a retry", async () => {
    installDownloads();
    await startDownload("ep5");
    pluginListeners.get("done")!({ episodeId: "ep5", ok: false, error: "HTTP 500", files: {} });
    await tick();
    expect(downloadError("ep5")).toBe("HTTP 500");
    expect(wasCancelled("ep5")).toBe(false);
  });
});
