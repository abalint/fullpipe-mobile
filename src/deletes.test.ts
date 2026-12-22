// Deletes are local first: the row goes at once, the server hears via the
// outbox (batched), and a refused delete brings the row back.
// Run: npx vitest run

import { beforeEach, describe, expect, it, vi } from "vitest";

const deleteJobs = vi.fn();
vi.mock("./api", async (orig) => {
  const real = await orig<typeof import("./api")>();
  return { ...real, api: { ...real.api, deleteJobs: (ids: string[]) => deleteJobs(ids) } };
});

import { flushOutbox } from "./sync";
import {
  cacheJobs,
  deletedEpisodes,
  getCachedJobs,
  getOutbox,
  queueDelete,
  queueRating,
  submitTaps,
  cycleTap,
  saveSettings,
  withoutDeleted,
} from "./store";
import type { Job } from "./types";

const job = (id: string): Job => ({ episode_id: id, source: id, title: id, state: "staged" }) as Job;

beforeEach(() => {
  localStorage.clear();
  deleteJobs.mockReset();
  saveSettings({ serverUrl: "http://pc:8000", token: "" });
});

describe("queueDelete", () => {
  it("hides the row everywhere at once and queues one delete", () => {
    cacheJobs([job("a"), job("b")]);
    queueDelete("a");
    expect(getCachedJobs()!.jobs.map((j) => j.episode_id)).toEqual(["b"]);
    expect(withoutDeleted([job("a"), job("b")]).map((j) => j.episode_id)).toEqual(["b"]);
    expect(getOutbox().filter((a) => a.kind === "delete")).toHaveLength(1);
    queueDelete("a"); // a second tap does not queue a second delete
    expect(getOutbox().filter((a) => a.kind === "delete")).toHaveLength(1);
  });

  it("drops the episode's pending taps but keeps its rating, sent first", () => {
    cycleTap("a", "公園");
    submitTaps("a");
    queueRating("a", 1, [], {}, null, "");
    queueDelete("a");
    expect(getOutbox().map((a) => a.kind)).toEqual(["rating", "delete"]);
  });

  it("forgets the tombstone once the server no longer lists the row", () => {
    queueDelete("a");
    // delete still pending → a server list without it keeps the tombstone
    withoutDeleted([job("b")], true);
    expect(deletedEpisodes()).toHaveProperty("a");
  });
});

describe("flushOutbox with deletes", () => {
  it("sends a run of deletes as one call", async () => {
    queueDelete("a");
    queueDelete("b");
    deleteJobs.mockResolvedValue({
      results: [
        { id: "a", ok: true, status: 200 },
        { id: "b", ok: true, status: 200 },
      ],
    });
    const r = await flushOutbox();
    expect(deleteJobs).toHaveBeenCalledTimes(1);
    expect(deleteJobs).toHaveBeenCalledWith(["a", "b"]);
    expect(r.sent).toBe(2);
    expect(getOutbox()).toHaveLength(0);
    withoutDeleted([job("c")], true);
    expect(deletedEpisodes()).toEqual({});
  });

  it("a refused delete brings the row back", async () => {
    queueDelete("a");
    deleteJobs.mockResolvedValue({ results: [{ id: "a", ok: false, status: 409, detail: "x" }] });
    await flushOutbox();
    expect(withoutDeleted([job("a")]).map((j) => j.episode_id)).toEqual(["a"]);
  });

  it("offline: the delete waits in the outbox, the row stays hidden", async () => {
    queueDelete("a");
    deleteJobs.mockRejectedValue(new Error("unreachable"));
    const r = await flushOutbox();
    expect(r.remaining).toBe(1);
    expect(withoutDeleted([job("a")])).toEqual([]);
  });
});
