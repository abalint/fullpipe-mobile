// Resume points follow the native audio service: it plays (and saves) with
// the webview paused or dead, so its store is pulled back in on return.
import { beforeEach, describe, expect, it, vi } from "vitest";

const native: { positions: Record<string, number> | null } = { positions: {} };
vi.mock("./audio", () => ({
  PassiveAudio: {
    setSavedPosition: () => Promise.resolve(),
    getSavedPositions: () =>
      native.positions ? Promise.resolve({ positions: native.positions }) : Promise.reject(new Error("web")),
  },
}));

import { getPosition, pullSavedPositions, savePosition } from "./video";

describe("pullSavedPositions", () => {
  beforeEach(() => localStorage.clear());

  it("moves a resume point to where background audio got to", async () => {
    savePosition("ep1", 12); // audio mode entered here…
    native.positions = { ep1: 1_260_000, __last_episode: 5 as number }; // …and played on to 21:00
    await pullSavedPositions();
    expect(getPosition("ep1")).toBe(1260);
    expect(getPosition("__last_episode")).toBeNull();
  });

  it("drops the point of a track the service finished", async () => {
    savePosition("ep1", 300);
    native.positions = { ep1: 0 };
    await pullSavedPositions();
    expect(getPosition("ep1")).toBeNull();
  });

  it("leaves local positions alone without the plugin, or for episodes it never played", async () => {
    savePosition("ep1", 300);
    native.positions = null;
    await pullSavedPositions();
    expect(getPosition("ep1")).toBe(300);
    native.positions = { other: 9000 };
    await pullSavedPositions();
    expect(getPosition("ep1")).toBe(300);
  });
});
