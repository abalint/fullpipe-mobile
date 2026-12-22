// The Series page: every box set, sorted by what can be done with it — on
// the phone, ready to download, started, watched, and (folded away) the ones
// given a 👎 — and last, what the media server holds that was never curated.
// Tabs keep anime, drama and films apart. Which shelf a show is on is decided in shelves.ts. A tap opens
// the show's own page (#/series/<slug>): its episodes, seasons, downloads
// and thumbs, the block the queue used to carry (queue.seriesBlock).

import { api } from "../api";
import { broadcastStart, setBroadcast } from "../broadcast";
import { noteArrival, noteSurface } from "../choice";
import { bindDownloadButton, downloadStatus, watchDownloads } from "../downloads";
import { epLabel, finishedEpisodes, groupSeries, nextToWatch, thumbLabel } from "../series";
import { comprehension, episodeSecs, KINDS, kindOf, matches, onShelf, READY_SORTS, shelve } from "../shelves";
import type { ReadySort, SeriesKind, Shelf, ShelfEntry } from "../shelves";
import { forgetPoster, posterSrc } from "../posters";
import { cacheJobs, getCachedJobs, getViewLog, pendingSeriesRating } from "../store";
import { getVideoRecord } from "../video";
import { canDownload, collapsible, fmtDur, isPassive, seriesBlock } from "./queue";
import type { Job, LibraryItem } from "../types";

const KIND_KEY = "fp.seriespage.kind";
const SORT_KEY = "fp.seriespage.sort";
/** A shelf shows this many until "show all": the library is heading for
    hundreds of shows, and the shelf below should stay in reach. */
export const SHELF_CAP = 12;

const SHELVES: { shelf: Shelf; title: string; folded: boolean }[] = [
  { shelf: "onphone", title: "On phone", folded: false },
  { shelf: "ready", title: "Not on phone · curated", folded: false },
  { shelf: "started", title: "Not on phone · started", folded: true },
  { shelf: "watched", title: "Watched", folded: false },
  { shelf: "disliked", title: "👎 Thumbs down", folded: true },
  { shelf: "preparing", title: "Still preparing", folded: true },
];

// what the page looked like when a show was opened, for the way back
let search = "";
let scrollTop = 0;

export function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** The box sets among the jobs: not manga, games, clips or the Listen shelf. */
export function seriesJobs(jobs: Job[]): Job[] {
  return jobs.filter(
    (j) => !!j.series && j.kind !== "page" && j.kind !== "manga" && j.kind !== "game" && !j.light && !isPassive(j),
  );
}

const LIBRARY_KEY = "fp.seriespage.library";
export const RESCAN_MS = 10_000;

function cachedLibrary(): LibraryItem[] {
  try {
    return JSON.parse(localStorage.getItem(LIBRARY_KEY) ?? "[]") as LibraryItem[];
  } catch {
    return [];
  }
}

/** The shows never ingested, as plain lines: there is no video of ours to
    cut a picture from, and there are hundreds. */
function libraryRow(i: LibraryItem): HTMLElement {
  const row = el("div", "sp-have");
  row.append(
    el("span", "sp-have-title", i.year ? `${i.title} (${i.year})` : i.title),
    el("span", "muted", i.kind === "movie" ? "film" : `${i.episodes} videos`),
  );
  return row;
}

/** Show the cached job list at once, then the server's. `paint` runs for
    each; offline it is told so and only gets the cached one. */
export function loadJobs(root: HTMLElement, status: HTMLElement, paint: (jobs: Job[], offline: boolean) => void) {
  let shown = false;
  return async (): Promise<void> => {
    const snap = getCachedJobs();
    if (snap && !shown) {
      shown = true;
      paint(snap.jobs, true);
    }
    status.textContent = snap ? "" : "loading…";
    try {
      const jobs = await api.listJobs();
      cacheJobs(jobs);
      if (root.isConnected || !shown) paint(jobs, false);
      status.textContent = "";
    } catch (e) {
      status.textContent = snap
        ? `⚠ offline — cached list from ${new Date(snap.at).toLocaleString()}`
        : `⚠ offline — ${(e as Error).message}`;
    }
  };
}

export function poster(slug: string): HTMLElement {
  const box = el("div", slug.startsWith("manga:") ? "sp-poster tall" : "sp-poster");
  const img = el("img") as HTMLImageElement;
  img.decoding = "async";
  img.alt = "";
  img.addEventListener("error", () => {
    img.remove(); // the plain box stays
    forgetPoster(slug);
  });
  void posterSrc(slug).then((src) => {
    if (!src) return;
    img.src = src;
    box.appendChild(img);
  });
  return box;
}

export function optionMenu<T extends string>(options: [T, string][], value: T, onPick: (v: T) => void): HTMLElement {
  const menu = el("select", "small sort") as HTMLSelectElement;
  for (const [v, label] of options) {
    const o = el("option", "", label) as HTMLOptionElement;
    o.value = v;
    menu.appendChild(o);
  }
  menu.value = value;
  menu.addEventListener("change", () => onPick(menu.value as T));
  return menu;
}

const showHref = (slug: string) => `#/series/${encodeURIComponent(slug)}`;

/** What is known about a show before opening it: how far in, how many
    episodes of what length, how much of it is understood. */
function facts(e: ShelfEntry): string {
  const n = e.group.episodes.length;
  const secs = episodeSecs(e.group);
  const comp = comprehension(e.group);
  return [
    e.shelf === "started" || (e.watched && e.watched < n) ? `${e.watched}/${n} watched` : `${n} ep${n === 1 ? "" : "s"}`,
    secs != null ? fmtDur(secs) : "",
    comp != null ? `${Math.round(comp * 100)}%` : "",
  ].filter(Boolean).join(" · ");
}

function card(e: ShelfEntry): HTMLElement {
  const a = el("a", "sp-card") as HTMLAnchorElement;
  a.href = showHref(e.group.slug);
  a.append(poster(e.group.slug), el("div", "sp-title", e.group.title));
  const thumbs = thumbLabel(e.rating);
  a.appendChild(el("div", "sp-facts", thumbs ? `${thumbs} ${facts(e)}` : facts(e)));
  return a;
}

/** An on-phone show: a row, with the next episode one tap away. */
function phoneRow(e: ShelfEntry, finished: ReadonlySet<string>, offline: boolean): HTMLElement {
  const row = el("div", "sp-row");
  const open = el("a", "sp-open") as HTMLAnchorElement;
  open.href = showHref(e.group.slug);
  const words = el("div", "sp-words");
  const total = e.group.episodes.length;
  const coming = e.group.episodes.filter((j) => downloadStatus(j.episode_id)).length;
  words.append(
    el("div", "sp-title", e.group.title),
    el("div", "sp-facts",
      `${e.onPhone} on phone${coming ? ` · ${coming} downloading` : ""} · ${e.watched}/${total} watched`),
  );
  open.append(poster(e.group.slug), words);
  row.appendChild(open);
  const next = nextToWatch(e.group, finished) ?? e.group.episodes.find((j) => getVideoRecord(j.episode_id));
  if (next && getVideoRecord(next.episode_id)) {
    const play = el("a", "small btn", `▶ ${epLabel(next)}`) as HTMLAnchorElement;
    play.href = `#/player/${encodeURIComponent(next.episode_id)}`;
    row.appendChild(play);
  } else if (next && canDownload(next) && (!offline || downloadStatus(next.episode_id))) {
    const dl = el("button", "small") as HTMLButtonElement;
    row.appendChild(bindDownloadButton(dl, {
      ep: next.episode_id, title: next.title, idle: `⬇ ${epLabel(next)}`,
    }));
  }
  return row;
}

export function seriesListView(): HTMLElement {
  noteSurface("queue"); // same kind of list to the choice log: picked by hand
  const root = el("div", "view series-page");
  const find = el("input", "sp-search") as HTMLInputElement;
  find.type = "search";
  find.placeholder = "find a series";
  find.value = search;
  const kinds = el("div", "sp-tabs");
  const status = el("div", "status");
  const list = el("div");
  root.append(find, kinds, status, list);

  let jobs: Job[] = [];
  let offline = true;
  let library = cachedLibrary();
  let scanning = false;
  const expanded = new Set<string>();
  let kind = (localStorage.getItem(KIND_KEY) ?? "all") as SeriesKind | "all";
  let sort = (localStorage.getItem(SORT_KEY) ?? "newest") as ReadySort;
  if (!READY_SORTS.some(([v]) => v === sort)) sort = "newest";

  const sortMenu = () => optionMenu(READY_SORTS, sort, (v) => {
    sort = v;
    localStorage.setItem(SORT_KEY, sort);
    render();
  });

  const showAll = (key: string, n: number): HTMLElement => {
    const more = el("button", "small sp-more", `show all ${n}`) as HTMLButtonElement;
    more.addEventListener("click", () => {
      expanded.add(key);
      render();
    });
    return more;
  };

  /** What else the media server holds; asked again while it is still reading. */
  async function loadLibrary(): Promise<void> {
    try {
      const got = await api.getSeriesLibrary();
      scanning = got.scanning;
      if (got.items.length || !scanning) {
        library = got.items;
        localStorage.setItem(LIBRARY_KEY, JSON.stringify(library));
      }
      if (scanning) setTimeout(() => root.isConnected && void loadLibrary(), RESCAN_MS);
    } catch {
      scanning = false; // offline, or a server from before this list: keep the last one
    }
    if (root.isConnected) render();
  }

  function render(): void {
    const mine = seriesJobs(jobs);
    const finished = finishedEpisodes(mine, getViewLog());
    const all = shelve(groupSeries(mine).series, {
      hasVideo: (id) => !!getVideoRecord(id),
      downloading: (id) => !!downloadStatus(id),
      rating: (g) => {
        const pending = pendingSeriesRating(g.slug);
        return pending ? pending.rating : (g.episodes[0]?.series_rating ?? null);
      },
      finished,
      log: getViewLog(),
    });

    const have = KINDS.filter(([k]) => all.some((e) => kindOf(e.group) === k) || library.some((i) => i.kind === k));
    if (kind !== "all" && all.length && !have.some(([k]) => k === kind)) kind = "all";
    kinds.textContent = "";
    for (const [k, label] of [["all", "All"], ...have] as [SeriesKind | "all", string][]) {
      const b = el("button", k === kind ? "on" : "", label) as HTMLButtonElement;
      b.setAttribute("aria-pressed", String(k === kind));
      b.addEventListener("click", () => {
        kind = k;
        localStorage.setItem(KIND_KEY, k);
        render();
      });
      kinds.appendChild(b);
    }

    const entries = all.filter((e) => (kind === "all" || kindOf(e.group) === kind) && matches(search, e.group.title, e.group.slug));
    const searching = !!search.trim();
    list.textContent = "";
    for (const { shelf, title, folded } of SHELVES) {
      const shows = onShelf(entries, shelf, sort);
      if (!shows.length) continue;
      const sec = collapsible(`fp.seriespage.fold.${shelf}`, "sp-shelf", title, `${shows.length}`, folded);
      sec.block.dataset.shelf = shelf;
      // a search answers from every shelf, the folded ones too
      if (searching) sec.block.classList.remove("collapsed");
      if (shelf === "ready") sec.body.appendChild(sortMenu());
      if (shelf === "onphone") {
        const first = broadcastStart(mine, finished);
        if (first) {
          const tv = el("a", "small btn series-tv", "📺 ▶") as HTMLAnchorElement;
          tv.title = "broadcast — cycle through the series on the phone";
          tv.href = `#/player/${encodeURIComponent(first.episode_id)}`;
          tv.addEventListener("click", (e) => {
            e.stopPropagation();
            setBroadcast(true);
            noteArrival("auto"); // the channel chose the episode, not a tap on its row
          });
          sec.head.appendChild(tv);
        }
        for (const e of shows) sec.body.appendChild(phoneRow(e, finished, offline));
      } else {
        const grid = el("div", "sp-grid");
        const some = searching || expanded.has(shelf) ? shows : shows.slice(0, SHELF_CAP);
        for (const e of some) grid.appendChild(card(e));
        sec.body.appendChild(grid);
        if (some.length < shows.length) {
          sec.body.appendChild(showAll(shelf, shows.length));
        }
      }
      list.appendChild(sec.block);
    }
    const held = library.filter((i) => (kind === "all" || i.kind === kind) && matches(search, i.title));
    if (held.length || (scanning && !searching)) {
      const sec = collapsible("fp.seriespage.fold.library", "sp-shelf", "In the library · not curated", `${held.length}`);
      sec.block.dataset.shelf = "library";
      if (searching) sec.block.classList.remove("collapsed");
      const some = searching || expanded.has("library") ? held : held.slice(0, SHELF_CAP);
      for (const i of some) sec.body.appendChild(libraryRow(i));
      if (scanning) sec.body.appendChild(el("div", "status", "reading the media server's folders…"));
      if (some.length < held.length) sec.body.appendChild(showAll("library", held.length));
      // before the shelves nobody goes looking on
      list.insertBefore(sec.block, list.querySelector('[data-shelf="disliked"], [data-shelf="preparing"]'));
    }
    if (!list.childElementCount)
      list.appendChild(el("div", "status", all.length ? "no series matches" : offline ? "" : "no series yet"));
  }

  find.addEventListener("input", () => {
    search = find.value;
    render();
  });
  // opening a show and coming back lands where you left off
  list.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("a")) scrollTop = document.getElementById("outlet")?.scrollTop ?? 0;
  }, true);
  watchDownloads(root, (c) => {
    if (!c.status) render(); // finished or failed: the show may change shelf
  });

  void loadJobs(root, status, (j, off) => {
    jobs = j;
    offline = off;
    render();
  })();
  void loadLibrary();
  requestAnimationFrame(() => {
    const outlet = document.getElementById("outlet");
    if (outlet && root.isConnected) outlet.scrollTop = scrollTop;
    scrollTop = 0;
  });
  return root;
}

/** One show: its picture over the block with its episodes. */
export function seriesShowView(slug: string): HTMLElement {
  noteSurface("queue");
  const root = el("div", "view series-page");
  const back = el("a", "sp-back", "‹ Series") as HTMLAnchorElement;
  back.href = "#/series";
  const status = el("div", "status");
  const body = el("div");
  root.append(back, poster(slug), status, body);

  let jobs: Job[] = [];
  let offline = true;
  localStorage.removeItem(`fp.series.collapsed.${slug}`); // folded back when it lived on the queue
  const load = loadJobs(root, status, (j, off) => {
    jobs = j;
    offline = off;
    render();
  });
  function render(): void {
    const mine = seriesJobs(jobs);
    const group = groupSeries(mine).series.find((g) => g.slug === slug);
    body.textContent = "";
    if (!group) {
      if (!offline) body.appendChild(el("div", "status", "this series is no longer in the library"));
      return;
    }
    const finished = finishedEpisodes(mine, getViewLog());
    body.appendChild(seriesBlock(group, () => { render(); void load(); }, undefined, offline, finished));
  }
  watchDownloads(root, (c) => {
    if (!c.status) render();
  });
  void load();
  return root;
}
