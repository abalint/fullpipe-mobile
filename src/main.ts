// App shell: hash router + the menu drawer (☰, top left). Tabs: queue / series / clips (the swipe feed) / news (the front page) /
// listen / read (manga) / chat / journal / progress / settings; player
// and manga routes carry an episode id, the front page an optional day,
// the chat an optional conversation id.

import { dropOldPaintCaches, refreshWords } from "./words";
import "./style.css";
import { queueView } from "./views/queue";
import { passiveView } from "./views/passive";
import { mangaListView, mangaShowView } from "./views/pages";
import { frontView } from "./views/front";
import { gamesView } from "./views/games";
import { mangaReaderView } from "./views/manga-reader";
import { playerView } from "./views/player";
import { settingsView } from "./views/settings";
import { seriesListView, seriesShowView } from "./views/series";
import { statsView } from "./views/stats";
import { journalView } from "./views/journal";
import { chatView } from "./views/chat";
import { confirmView } from "./views/confirm";
import { wordListView } from "./views/wordlist";
import { clipsView } from "./views/clips";
import { flushOutbox, installAutoFlush } from "./sync";
import { importListenLog, recoverOpenSegment } from "./viewtime";
import { installShareTarget } from "./share";
import { getCachedJobs, getSettings, hydratePrepCache } from "./store";
import { nowPlayingStrip } from "./nowplaying";
import { pullSavedPositions } from "./video";
import { installDownloads } from "./downloads";
import { ambienceStrip } from "./views/ambience-panel";
import { installWidget } from "./widget";

const outlet = document.getElementById("outlet")!;

// the menu: the tabs live in a drawer that slides in from the left, opened by
// the ☰ in the top bar; a tap on a tab, the backdrop or Escape closes it
const menu = document.querySelector<HTMLElement>("nav")!;
const menuBtn = document.getElementById("menu-btn")!;
const menuBackdrop = document.getElementById("menu-backdrop")!;
const topbarTitle = document.getElementById("topbar-title")!;
function setMenu(open: boolean): void {
  document.body.classList.toggle("menu-open", open);
  menu.inert = !open;
  menuBackdrop.hidden = !open;
  menuBtn.setAttribute("aria-expanded", String(open));
}
menuBtn.addEventListener("click", () => setMenu(!document.body.classList.contains("menu-open")));
menuBackdrop.addEventListener("click", () => setMenu(false));
menu.addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest("a")) setMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setMenu(false);
});

// The phone's back button / gesture (MainActivity asks here first): true =
// handled. An open menu closes; otherwise the activity steps the webview's
// history back — the last view — and only leaves the app from the first one.
(window as unknown as { fpBack?: () => boolean }).fpBack = () => {
  if (document.body.classList.contains("menu-open")) {
    setMenu(false);
    return true;
  }
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {});
    return true;
  }
  return false;
};

// now-playing strip along the bottom edge: a way back to the episode the background
// audio service is playing from any other tab
menuBackdrop.before(
  nowPlayingStrip(
    (ep) => getCachedJobs()?.jobs.find((j) => j.episode_id === ep)?.title,
  ),
);
// …and the ambience strip (background sound for reading) under it
menuBackdrop.before(ambienceStrip());

function route(): void {
  const hash = location.hash || "#/queue";
  // #/player/<id>/<seconds> deep-links a start position
  const [, view, arg, arg2] = hash.split("/").map(decodeURIComponent);
  outlet.textContent = "";

  let node: HTMLElement;
  if (view === "player" && arg)
    node = playerView(arg, arg2 !== undefined && arg2 !== "" ? Number(arg2) : undefined);
  else if (view === "manga" && arg) node = mangaReaderView(arg);
  else if (view === "series") node = arg ? seriesShowView(arg) : seriesListView();
  else if (view === "games") node = gamesView();
  else if (view === "pages") node = arg ? mangaShowView(arg) : mangaListView();
  else if (view === "front") node = frontView(arg || undefined);
  else if (view === "listen") node = passiveView();
  else if (view === "progress") node = statsView();
  else if (view === "journal") node = journalView();
  else if (view === "chat") node = chatView(arg || undefined);
  else if (view === "confirm") node = confirmView();
  else if (view === "list" && (arg === "interest" || arg === "should_know"))
    node = wordListView(arg);
  else if (view === "clips") node = clipsView();
  else if (view === "settings") node = settingsView();
  else node = queueView();

  outlet.appendChild(node);

  setMenu(false);
  let current = "";
  document.querySelectorAll<HTMLAnchorElement>("nav a").forEach((a) => {
    const on = hash.startsWith(a.getAttribute("href")!.split("/", 2).join("/"));
    a.classList.toggle("active", on);
    if (on) current = a.textContent ?? "";
  });
  topbarTitle.textContent = current;
}

window.addEventListener("hashchange", route);

// immersion time: keep a segment the last process death left open, and pull
// whatever the background listener logged while the webview was gone —
// here and on every return to the foreground
recoverOpenSegment();
const pullListenLog = () =>
  importListenLog().then(({ added }) => {
    if (!added) return;
    void flushOutbox();
    if (location.hash.startsWith("#/progress")) route();
  });
void pullListenLog();
// …and where the background audio got to, so resume points follow it
void pullSavedPositions();
dropOldPaintCaches();
void refreshWords();
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  void refreshWords();
  void pullListenLog();
  void pullSavedPositions();
});

// background episode downloads: native events + catch up on anything that
// finished while the webview was paused or gone
installDownloads();

// first-run: no server configured → land on settings
if (!getSettings().serverUrl && !location.hash) location.hash = "#/settings";
// prep bodies live on the filesystem (store.ts) — load them before the first
// paint so the offline cache is visible to the synchronous readers
void hydratePrepCache().then(route, route);
// after a background flush lands, rebuild the queue so pending-sync chips and
// stale snapshot states catch up with the server
installAutoFlush(() => {
  if (location.hash.startsWith("#/queue") || !location.hash) route();
});

// home-screen widget: its taps arrive as routes, and it shows what we hand it
installWidget(route);

// share-sheet → queue screen, which auto-enqueues the pending URL
installShareTarget((url) => {
  sessionStorage.setItem("fp.pendingShare", url);
  if (location.hash.startsWith("#/queue") || !location.hash) route();
  else location.hash = "#/queue";
});
