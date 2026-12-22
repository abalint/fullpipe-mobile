// Read tab: manga, on the same shelves as the Series page (shelves.ts) — on
// the phone, curated but not on it, started, read, in the library but never
// set up, and (folded away) the ones given a 👎. A tap opens the manga's own
// page (#/pages/<slug>): its volumes, thumbs, and the volumes the media
// server still holds, to queue. ⬇ pulls a volume's bundle (structure + tokens
// + dictionary + every page scan); 📖 opens the reader. Swipe-delete on a
// volume is phone-local (the PC keeps pages and derived data for a reread).
// Offline the lists rebuild from the shared jobs snapshot and downloaded
// volumes stay readable.

import { api } from "../api";
import { ambienceButton } from "./ambience-panel";
import { cancelTapSync } from "../livesync";
import { deleteMangaFiles, downloadManga, getMangaPage, getMangaRecord, isComplete } from "../manga";
import { finishedEpisodes, groupSeries, isDone, nextToWatch, thumbLabel } from "../series";
import type { SeriesGroup } from "../series";
import { comprehension, matches, onShelf, READY_SORTS, shelve } from "../shelves";
import type { ReadySort, Shelf, ShelfEntry } from "../shelves";
import {
  clearSubmitted,
  clearTaps,
  getViewLog,
  hasPendingActions,
  pendingSeriesRating,
  pendingWatched,
  removeEpisodeActions,
} from "../store";
import { collapsible, swipeable, thumbsBlock } from "./queue";
import { el, loadJobs, optionMenu, poster, RESCAN_MS, SHELF_CAP } from "./series";
import type { Job, JobState, MangaLibrary, MangaLibrarySeries, SeriesRating } from "../types";

const STAGE1: JobState[] = ["downloading", "transcribing", "tokenizing"];
const ACTIVE: JobState[] = ["queued", ...STAGE1];
const READABLE: JobState[] = ["prepared", "curating", "staged", "reconciled", "watched"];
const POLL_MS = 3000;

const SORT_KEY = "fp.readpage.sort";
const LIBRARY_KEY = "fp.readpage.library";
const SORTS = READY_SORTS.filter(([v]) => v !== "shortest");

const SHELVES: { shelf: Shelf; title: string; folded: boolean }[] = [
  { shelf: "onphone", title: "On phone", folded: false },
  { shelf: "ready", title: "Not on phone · curated", folded: false },
  { shelf: "started", title: "Not on phone · started", folded: true },
  { shelf: "watched", title: "Read", folded: false },
  { shelf: "disliked", title: "👎 Thumbs down", folded: true },
  { shelf: "preparing", title: "Still preparing", folded: true },
];

// what the page looked like when a manga was opened, for the way back
let search = "";
let scrollTop = 0;

const volLabel = (j: Job) => `Vol ${j.ep_no ?? "?"}`;
const vols = (n: number) => `${n} vol${n === 1 ? "" : "s"}`;
/** Some library folders hold single chapters, not volumes: told by their
    length. */
const CHAPTER_PAGES = 60;
const inChapters = (s: MangaLibrarySeries) =>
  s.volumes.reduce((n, v) => n + v.pages, 0) < CHAPTER_PAGES * s.volumes.length;
const heldFacts = (s: MangaLibrarySeries) =>
  inChapters(s) ? `${s.volumes.length} chapter${s.volumes.length === 1 ? "" : "s"}` : vols(s.volumes.length);
const bookHref = (slug: string) => `#/pages/${encodeURIComponent(slug)}`;
const mangaJobs = (jobs: Job[]) => jobs.filter((j) => j.kind === "manga");

function ratingOf(g: SeriesGroup): SeriesRating | null {
  const pending = pendingSeriesRating(`manga:${g.slug}`);
  return pending ? pending.rating : (g.episodes[0]?.series_rating ?? null);
}

function retryButton(job: Job, rerender: () => void): HTMLButtonElement {
  const retry = el("button", "small", "↻ retry") as HTMLButtonElement;
  retry.addEventListener("click", async () => {
    retry.disabled = true;
    try {
      await api.retryJob(job.episode_id);
    } catch (e) {
      alert((e as Error).message);
    }
    rerender();
  });
  return retry;
}

// Volumes being pulled right now, so a rebuilt list (or the other page) goes
// on showing the count instead of offering the download again.
const pulls = new Map<string, string>(); // episode → "12/180"
const pullWatchers = new Set<() => void>();
const pullMoved = () => pullWatchers.forEach((f) => f());

/** ⬇ button that pulls a volume's bundle, narrating pages landed. The views
    rebuild themselves when a pull ends (watchPulls). */
function downloadButton(job: Job, label = "⬇"): HTMLButtonElement {
  const ep = job.episode_id;
  const dl = el("button", "small", label) as HTMLButtonElement;
  dl.dataset.pull = ep;
  dl.dataset.idle = label;
  paintPull(dl);
  dl.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (pulls.has(ep)) return;
    pulls.set(ep, "…");
    pullMoved();
    let failed = "";
    try {
      await downloadManga(ep, (done, total) => {
        pulls.set(ep, `${done}/${total}`);
        pullMoved();
      });
    } catch (err) {
      failed = (err as Error).message;
    }
    pulls.delete(ep);
    pullMoved();
    if (failed) alert(`download failed: ${failed}`);
  });
  return dl;
}

function paintPull(b: HTMLButtonElement): void {
  const at = pulls.get(b.dataset.pull!);
  b.disabled = at !== undefined;
  b.textContent = at !== undefined ? `⬇ ${at}` : b.dataset.idle!;
}

/** Keep `root`'s ⬇ buttons counting; `onEnd` when a pull starts or ends. */
function watchPulls(root: HTMLElement, onEnd: () => void): void {
  let running = pulls.size;
  const moved = () => {
    if (!root.isConnected) return void pullWatchers.delete(moved);
    if (pulls.size !== running) {
      running = pulls.size;
      onEnd();
    } else root.querySelectorAll<HTMLButtonElement>("button[data-pull]").forEach(paintPull);
  };
  pullWatchers.add(moved);
}

export function volumeRow(job: Job, rerender: () => void, offline: boolean): HTMLElement {
  const row = el("div", "job");
  const main = el("div", "job-main");
  const title = el("div", "job-title");
  title.textContent = volLabel(job); // the page is headed by the manga's name
  main.appendChild(title);
  const sub = el("div", "job-sub");
  const state = pendingWatched(job.episode_id) && job.state !== "watched" ? "watched" : job.state;
  sub.appendChild(el("span", `chip st-${state}`, state === "watched" ? "read" : state));
  if (hasPendingActions(job.episode_id)) sub.appendChild(el("span", "chip pending", "⇪ pending sync"));
  const rec = getMangaRecord(job.episode_id);
  if (rec) {
    const at = getMangaPage(job.episode_id);
    sub.appendChild(
      el("span", "muted",
        isComplete(rec)
          ? ` ${rec.pageCount} pages on phone${at != null ? ` · at p.${at + 1}` : ""}`
          : ` ${rec.pagesDownloaded}/${rec.pageCount} pages`),
    );
  }
  if (job.comprehensibility != null)
    sub.appendChild(el("span", "muted", ` · ${Math.round(job.comprehensibility * 100)}% comp`));
  if (STAGE1.includes(job.state) && job.progress_msg)
    sub.appendChild(el("span", "muted", ` · ${job.progress_msg}`));
  if (job.error) sub.appendChild(el("span", "err", ` ${job.error.slice(0, 120)}`));
  main.appendChild(sub);
  row.appendChild(main);

  const actions = el("div", "job-actions");
  if (!offline && job.state === "failed") actions.appendChild(retryButton(job, rerender));
  if (READABLE.includes(job.state)) {
    if (isComplete(rec)) {
      const open = el("a", "small btn", "📖 read") as HTMLAnchorElement;
      open.href = `#/manga/${encodeURIComponent(job.episode_id)}`;
      actions.appendChild(open);
    } else if (!offline) {
      actions.appendChild(downloadButton(job, rec ? "⬇ resume" : "⬇"));
    }
  }
  row.appendChild(actions);
  return row;
}

/** The next volume's button: 📖 when it is on the phone, else ⬇. */
function nextButton(g: SeriesGroup, finished: ReadonlySet<string>, offline: boolean): HTMLElement | null {
  const next = nextToWatch(g, finished) ?? g.episodes.find((j) => isComplete(getMangaRecord(j.episode_id)));
  if (!next || !READABLE.includes(next.state)) return null;
  if (isComplete(getMangaRecord(next.episode_id))) {
    const open = el("a", "small btn", `📖 ${volLabel(next)}`) as HTMLAnchorElement;
    open.href = `#/manga/${encodeURIComponent(next.episode_id)}`;
    return open;
  }
  return offline && !pulls.has(next.episode_id) ? null : downloadButton(next, `⬇ ${volLabel(next)}`);
}

/** Phone-local: drop the bundle (pages included) and pending marks. The
    server refuses DELETE on series-style rows anyway — the PC keeps the
    volume for a reread; the ledger keeps every mark and exposure. */
async function removeVolume(job: Job, reload: () => void): Promise<void> {
  const name = job.title || job.episode_id;
  if (!confirm(`Remove "${name}" from the phone?\n\nFrees the pages here; the PC keeps the volume and your marks/exposures stay in the ledger.`))
    return;
  const ep = job.episode_id;
  await deleteMangaFiles(ep).catch(() => {});
  cancelTapSync(ep);
  clearTaps(ep);
  clearSubmitted(ep);
  removeEpisodeActions(ep);
  reload();
}

// --- what the media server holds -----------------------------------------------------

function cachedLibrary(): MangaLibrarySeries[] {
  try {
    return JSON.parse(localStorage.getItem(LIBRARY_KEY) ?? "[]") as MangaLibrarySeries[];
  } catch {
    return [];
  }
}

/** The manga folders on the media server: the last known at once (`held`),
    then the server's, asked again while it is still walking them. */
function libraryLoader(root: HTMLElement, paint: () => void) {
  const lib = {
    held: cachedLibrary(),
    scanning: false,
    async load(): Promise<void> {
      let got: MangaLibrary | null = null;
      try {
        got = await api.getMangaLibrary();
      } catch {
        /* offline — keep the last one */
      }
      lib.scanning = !!got?.scanning;
      if (got && (got.series.length || !got.scanning)) {
        lib.held = got.series;
        localStorage.setItem(LIBRARY_KEY, JSON.stringify(lib.held));
      }
      if (!root.isConnected) return;
      if (lib.scanning) setTimeout(() => root.isConnected && void lib.load(), RESCAN_MS);
      paint();
    },
  };
  return lib;
}

function card(slug: string, title: string, facts: string): HTMLElement {
  const a = el("a", "sp-card") as HTMLAnchorElement;
  a.href = bookHref(slug);
  a.append(poster(`manga:${slug}`), el("div", "sp-title", title), el("div", "sp-facts", facts));
  return a;
}

function facts(e: ShelfEntry): string {
  const n = e.group.episodes.length;
  const comp = comprehension(e.group);
  return [
    thumbLabel(e.rating),
    e.shelf === "started" || (e.watched && e.watched < n) ? `${e.watched}/${n} read` : vols(n),
    comp != null ? `${Math.round(comp * 100)}%` : "",
  ].filter(Boolean).join(" · ");
}

function phoneRow(e: ShelfEntry, finished: ReadonlySet<string>, offline: boolean): HTMLElement {
  const row = el("div", "sp-row");
  const open = el("a", "sp-open") as HTMLAnchorElement;
  open.href = bookHref(e.group.slug);
  const words = el("div", "sp-words");
  words.append(
    el("div", "sp-title", e.group.title),
    el("div", "sp-facts", `${e.onPhone} on phone · ${e.watched}/${e.group.episodes.length} read`),
  );
  open.append(poster(`manga:${e.group.slug}`), words);
  row.appendChild(open);
  const next = nextButton(e.group, finished, offline);
  if (next) row.appendChild(next);
  return row;
}

/** OCR narrates page by page: look again every few seconds while a volume is
    being prepared, for as long as the page is up. */
function pollWhile(root: HTMLElement, load: () => Promise<void>): (busy: boolean) => void {
  let timer: number | undefined;
  return (busy) => {
    if (timer) clearTimeout(timer);
    timer = busy ? window.setTimeout(() => root.isConnected && void load(), POLL_MS) : undefined;
  };
}

// --- the tab ------------------------------------------------------------------------

export function mangaListView(): HTMLElement {
  const root = el("div", "view series-page");
  const bar = el("div", "toolbar");
  const find = el("input", "sp-search") as HTMLInputElement;
  find.type = "search";
  find.placeholder = "find a manga";
  find.value = search;
  bar.append(find, ambienceButton("small"));
  const status = el("div", "status");
  const list = el("div");
  root.append(bar, status, list);

  let jobs: Job[] = [];
  let offline = true;
  const expanded = new Set<string>();
  let sort = (localStorage.getItem(SORT_KEY) ?? "newest") as ReadySort;
  if (!SORTS.some(([v]) => v === sort)) sort = "newest";
  const library = libraryLoader(root, () => render());

  function render(): void {
    const mine = mangaJobs(jobs);
    const log = getViewLog();
    const finished = finishedEpisodes(mine, log);
    const all = shelve(groupSeries(mine).series, {
      hasVideo: (id) => isComplete(getMangaRecord(id)),
      // a pull that stopped halfway is on the phone too: ⬇ resume lives there
      downloading: (id) => pulls.has(id) || !!getMangaRecord(id),
      rating: ratingOf,
      finished,
      log,
    });
    const entries = all.filter((e) => matches(search, e.group.title, e.group.slug));
    const searching = !!search.trim();
    const have = new Set(all.map((e) => e.group.slug));
    const held = library.held.filter((s) => !s.ingested && !have.has(s.slug) && matches(search, s.name));
    list.textContent = "";

    const section = (key: string, title: string, n: number, folded = false) => {
      const sec = collapsible(`fp.readpage.fold.${key}`, "sp-shelf", title, `${n}`, folded);
      sec.block.dataset.shelf = key;
      if (searching) sec.block.classList.remove("collapsed"); // a search answers from every shelf
      list.appendChild(sec.block);
      return sec.body;
    };
    const grid = (body: HTMLElement, key: string, cards: (() => HTMLElement)[]) => {
      const g = el("div", "sp-grid tall");
      const some = searching || expanded.has(key) ? cards : cards.slice(0, SHELF_CAP);
      for (const make of some) g.appendChild(make());
      body.appendChild(g);
      if (some.length === cards.length) return;
      const more = el("button", "small sp-more", `show all ${cards.length}`) as HTMLButtonElement;
      more.addEventListener("click", () => {
        expanded.add(key);
        render();
      });
      body.appendChild(more);
    };

    for (const { shelf, title, folded } of SHELVES) {
      // before the shelves nobody goes looking on
      if (shelf === "disliked" && (held.length || (library.scanning && !searching))) {
        const body = section("library", "In the library · not set up", held.length);
        grid(body, "library", held.map((s) => () => card(s.slug, s.name, heldFacts(s))));
        if (library.scanning) body.appendChild(el("div", "status", "reading the media server's folders…"));
      }
      const books = onShelf(entries, shelf, sort);
      if (!books.length) continue;
      const body = section(shelf, title, books.length, folded);
      if (shelf === "onphone") for (const e of books) body.appendChild(phoneRow(e, finished, offline));
      else {
        if (shelf === "ready" && books.length > 1)
          body.appendChild(optionMenu(SORTS, sort, (v) => {
            sort = v;
            localStorage.setItem(SORT_KEY, sort);
            render();
          }));
        grid(body, shelf, books.map((e) => () => card(e.group.slug, e.group.title, facts(e))));
      }
    }
    if (!list.childElementCount && !offline)
      list.appendChild(el("div", "status", searching ? "no manga matches" : "nothing to read yet"));
  }

  find.addEventListener("input", () => {
    search = find.value;
    render();
  });
  list.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("a")) scrollTop = document.getElementById("outlet")?.scrollTop ?? 0;
  }, true);
  watchPulls(root, render);

  const load = loadJobs(root, status, (j, off) => {
    jobs = j;
    offline = off;
    render();
    poll(!off && mangaJobs(j).some((x) => ACTIVE.includes(x.state)));
  });
  const poll = pollWhile(root, load);
  void load();
  void library.load();
  requestAnimationFrame(() => {
    const outlet = document.getElementById("outlet");
    if (outlet && root.isConnected) outlet.scrollTop = scrollTop;
    scrollTop = 0;
  });
  return root;
}

/** One manga: its cover and thumbs over its volumes, then the volumes the
    media server holds that were never queued. */
export function mangaShowView(slug: string): HTMLElement {
  const root = el("div", "view series-page");
  const back = el("a", "sp-back", "‹ Read") as HTMLAnchorElement;
  back.href = "#/pages";
  const head = el("div", "sp-book");
  const words = el("div", "sp-words");
  head.append(poster(`manga:${slug}`), words);
  const status = el("div", "status");
  const body = el("div", "joblist");
  root.append(back, head, status, body);

  let jobs: Job[] = [];
  let offline = true;
  const library = libraryLoader(root, () => render());

  function render(): void {
    const mine = mangaJobs(jobs);
    const group = groupSeries(mine).series.find((g) => g.slug === slug);
    const held = library.held.find((s) => s.slug === slug);
    const finished = finishedEpisodes(mine, getViewLog());
    words.textContent = "";
    body.textContent = "";
    words.appendChild(el("h1", "", group?.title ?? held?.name ?? slug));
    if (group) {
      const eps = group.episodes;
      const done = eps.filter((j) => isDone(j, finished)).length;
      const here = eps.filter((j) => isComplete(getMangaRecord(j.episode_id))).length;
      words.append(
        el("div", "sp-facts", `${done}/${eps.length} read · ${here} on phone`),
        thumbsBlock(`manga:${slug}`, ratingOf(group)),
      );
      const next = nextButton(group, finished, offline);
      if (next) words.appendChild(next);
      const rerender = () => {
        render();
        void load();
      };
      for (const j of eps)
        body.appendChild(swipeable(volumeRow(j, rerender, offline), () => removeVolume(j, rerender)));
    }
    const queued = new Set(group?.episodes.map((j) => j.episode_id));
    const rest = held?.volumes.filter((v) => !v.state && !queued.has(v.id)) ?? [];
    if (held && rest.length) body.append(...heldVolumes(held, rest));
    else if (!group && !offline && !library.scanning)
      body.appendChild(el("div", "status", "this manga is no longer in the library"));
  }

  function heldVolumes(s: MangaLibrarySeries, rest: MangaLibrarySeries["volumes"]): HTMLElement[] {
    const bar = el("div", "series-actions");
    bar.appendChild(el("h2", "", "In the library"));
    const queue = async (nos: number[], btn: HTMLButtonElement) => {
      btn.disabled = true;
      try {
        await api.ingestManga(s.remote_dir, nos);
      } catch (e) {
        alert(`queue failed: ${(e as Error).message}`);
        btn.disabled = false;
        return;
      }
      await load();
    };
    if (rest.length > 1 && !offline) {
      const all = el("button", "small", `＋ queue all (${rest.length})`) as HTMLButtonElement;
      all.addEventListener("click", () => {
        if (confirm(`Queue ${rest.length} ${inChapters(s) ? "chapters" : "volumes"} of ${s.name}? Each takes a few minutes to prepare.`))
          void queue(rest.map((v) => v.vol_no), all);
      });
      bar.appendChild(all);
    }
    const rows = rest.map((v) => {
      const row = el("div", "sp-have");
      row.append(el("span", "sp-have-title", `${inChapters(s) ? "Ch" : "Vol"} ${v.vol_no}`), el("span", "muted", `${v.pages} pages`));
      if (!offline) {
        const q = el("button", "small", "＋ queue") as HTMLButtonElement;
        q.addEventListener("click", () => void queue([v.vol_no], q));
        row.appendChild(q);
      }
      return row;
    });
    return [bar, ...rows];
  }

  watchPulls(root, () => render());
  const load = loadJobs(root, status, (j, off) => {
    jobs = j;
    offline = off;
    render();
    poll(!off && mangaJobs(j).some((x) => x.series === slug && ACTIVE.includes(x.state)));
  });
  const poll = pollWhile(root, load);
  void load();
  void library.load();
  return root;
}
