// Games tab: visual novels played inside the app (games.ts). One block per
// game with its play button; under it the in-game days, each with how well its
// words are known and how much of it has been on screen. The game keeps its
// own place, so play — on the header or a day — always continues there.

import { api } from "../api";
import { downloadGameDay, Game, getGameRecord, needsPull, shareSeen } from "../games";
import { groupSeries, isDone, finishedEpisodes } from "../series";
import type { SeriesGroup } from "../series";
import { cacheJobs, getCachedJobs, getViewLog, hasPendingActions } from "../store";
import type { Job } from "../types";

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

export function gamesView(): HTMLElement {
  const root = el("div", "view");
  const status = el("div", "status");
  const list = el("div", "joblist");
  root.append(status, list);
  let jobs = (getCachedJobs()?.jobs ?? []).filter((j) => j.kind === "game");

  const play = async (slug: string) => {
    try {
      await Game.launch({ slug });
    } catch (e) {
      status.textContent = `⚠ ${(e as Error).message}`;
    }
  };

  function dayRow(job: Job, done: boolean): HTMLElement {
    const row = el("div", "job");
    const main = el("div", "job-main");
    main.appendChild(el("div", "job-title", job.title || job.episode_id));
    const sub = el("div", "job-sub");
    sub.appendChild(el("span", `chip st-${done ? "watched" : job.state}`, done ? "played" : job.state));
    if (hasPendingActions(job.episode_id)) sub.appendChild(el("span", "chip pending", "⇪ pending sync"));
    const seen = shareSeen(job.episode_id, getViewLog());
    if (seen > 0 && !done) sub.appendChild(el("span", "muted", ` ${Math.max(1, Math.round(seen * 100))}% read`));
    if (job.comprehensibility != null)
      sub.appendChild(el("span", "muted", ` · ${Math.round(job.comprehensibility * 100)}% comp`));
    if (!getGameRecord(job.episode_id)) sub.appendChild(el("span", "muted", " · words not on phone yet"));
    if (job.error) sub.appendChild(el("span", "err", ` ${job.error.slice(0, 120)}`));
    main.appendChild(sub);
    row.appendChild(main);
    row.addEventListener("click", () => void play(job.series!));
    return row;
  }

  function block(g: SeriesGroup): HTMLElement {
    const finished = finishedEpisodes(g.episodes, getViewLog());
    const b = el("div", "series");
    const head = el("div", "series-head");
    head.appendChild(el("span", "series-title", g.title));
    const files = el("span", "muted");
    const go = el("button", "small", "▶ play") as HTMLButtonElement;
    go.disabled = true;
    go.addEventListener("click", () => void play(g.slug));
    head.append(files, go);
    void Game.state({ slug: g.slug }).then((s) => {
      const size = s.files.reduce((n, f) => n + f.size, 0);
      go.disabled = !s.engine || !size;
      files.textContent = !s.engine ? "this build has no game engine"
        : size ? `${(size / 1e9).toFixed(1)} GB on phone` : "game files not on this phone";
    }).catch(() => {
      files.textContent = "plays on the phone only";
    });
    const body = el("div", "series-body");
    for (const j of g.episodes) body.appendChild(dayRow(j, isDone(j, finished)));
    b.append(head, body);
    return b;
  }

  function render(): void {
    list.textContent = "";
    for (const g of groupSeries(jobs).series) list.appendChild(block(g));
    if (!jobs.length && !status.textContent) status.textContent = "no games yet";
  }

  async function load(): Promise<void> {
    try {
      const all = await api.listJobs();
      cacheJobs(all);
      jobs = all.filter((j) => j.kind === "game");
      status.textContent = "";
    } catch {
      status.textContent = "⚠ offline — playing works, marks sync later";
      return render();
    }
    render();
    for (const j of jobs.filter(needsPull)) {
      try {
        await downloadGameDay(j.episode_id);
      } catch (e) {
        status.textContent = `⚠ ${j.title}: ${(e as Error).message}`;
      }
      if (root.isConnected) render();
    }
  }

  // back from the game: show what the sitting added
  const onVisible = () => {
    if (!root.isConnected) document.removeEventListener("visibilitychange", onVisible);
    else if (!document.hidden) void load();
  };
  document.addEventListener("visibilitychange", onVisible);
  render();
  void load();
  return root;
}
