// Settings: server URL + token, connection test, outbox state + manual flush,
// prep cache management, and a demo-prep loader for developing without the
// server.

import { CLIP_BUDGETS, getClipBudget, setClipBudget } from "../clipstore";
import { api, ApiError } from "../api";
import {
  cachedPrepIds,
  cachePrep,
  deleteCachedPrep,
  getCachedPrep,
  getOutbox,
  getSettings,
  outboxSummary,
  saveSettings,
} from "../store";
import { flushOutbox } from "../sync";
import { deleteVideo, downloadedEpisodes, fmtSize } from "../video";
import { deleteAllLocal, localBytes, stopAll } from "../ambience";
import type { PrepDoc } from "../types";
import demoPrep from "../demo-prep.json";
import {
  getDefaultRuby,
  getDefaultSubMode,
  setDefaultRuby,
  setDefaultSubMode,
  type SubMode,
} from "./player";

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function field(labelText: string, input: HTMLInputElement): HTMLElement {
  const wrap = el("label", "field");
  wrap.appendChild(el("span", "field-label", labelText));
  wrap.appendChild(input);
  return wrap;
}

export function settingsView(): HTMLElement {
  const root = el("div", "view");
  const s = getSettings();

  root.appendChild(el("h2", "", "Server"));
  const url = el("input") as HTMLInputElement;
  url.type = "url";
  url.placeholder = "http://pc.tailnet-name.ts.net:8321";
  url.value = s.serverUrl;
  const token = el("input") as HTMLInputElement;
  token.type = "password";
  token.placeholder = "bearer token (optional)";
  token.value = s.token;
  root.append(field("Server URL (Tailscale MagicDNS)", url), field("Token", token));

  const save = el("button", "primary", "Save") as HTMLButtonElement;
  const test = el("button", "", "Test connection") as HTMLButtonElement;
  const connStatus = el("span", "muted");
  const row = el("div", "btnrow");
  row.append(save, test, connStatus);
  root.appendChild(row);

  // series playlists (series.ts): roll into the next episode when one ends
  root.appendChild(el("h2", "", "Playback"));
  const autoplay = el("input") as HTMLInputElement;
  autoplay.type = "checkbox";
  autoplay.checked = s.autoplayNext !== false;
  autoplay.addEventListener("change", () =>
    saveSettings({ ...getSettings(), autoplayNext: autoplay.checked }));
  const autoplayWrap = el("label", "field check");
  autoplayWrap.append(autoplay, el("span", "", "Autoplay the next episode of a series"));
  root.appendChild(autoplayWrap);

  // what every video opens with; the player's cc / あ buttons then change
  // only the video in hand
  root.appendChild(el("h2", "", "Subtitle defaults"));
  const subMode = el("select") as HTMLSelectElement;
  const modes: [SubMode, string][] = [
    ["on", "Every line"],
    ["kw", "Only lines with a keyword or ★ word"],
    ["off", "Off"],
  ];
  for (const [value, label] of modes) {
    const o = el("option", "", label) as HTMLOptionElement;
    o.value = value;
    subMode.appendChild(o);
  }
  subMode.value = getDefaultSubMode();
  subMode.addEventListener("change", () => setDefaultSubMode(subMode.value as SubMode));
  const subModeWrap = el("label", "field");
  subModeWrap.append(el("span", "field-label", "Subtitles when a video opens"), subMode);
  const ruby = el("input") as HTMLInputElement;
  ruby.type = "checkbox";
  ruby.checked = getDefaultRuby();
  ruby.addEventListener("change", () => setDefaultRuby(ruby.checked));
  const rubyWrap = el("label", "field check");
  rubyWrap.append(ruby, el("span", "", "Furigana on the subtitle line"));
  root.append(
    subModeWrap,
    rubyWrap,
    el("div", "muted", "The cc and あ buttons in the player change only the video you're watching."),
  );

  // how many clips "⬇ download all" keeps on the phone (clipstore.ts)
  root.appendChild(el("h2", "", "Clips"));
  const clipBudget = el("select") as HTMLSelectElement;
  for (const n of CLIP_BUDGETS) {
    const o = el("option", "", n ? `${n} clips (about ${n * 1.5 < 1000 ? `${Math.round(n * 1.5)} MB` : `${(n * 1.5) / 1000} GB`})` : "None — stream only") as HTMLOptionElement;
    o.value = String(n);
    clipBudget.appendChild(o);
  }
  clipBudget.value = String(getClipBudget());
  clipBudget.addEventListener("change", () => setClipBudget(Number(clipBudget.value)));
  const clipWrap = el("label", "field");
  clipWrap.append(el("span", "field-label", "Clips kept on the phone"), clipBudget);
  root.append(
    clipWrap,
    el(
      "div",
      "muted",
      "“⬇ download all” fills this with the clips due next and removes the ones already shown. The Clips tab plays these first, then streams.",
    ),
  );

  const persist = () =>
    saveSettings({ ...getSettings(), serverUrl: url.value.trim(), token: token.value.trim() });
  save.addEventListener("click", () => {
    persist();
    connStatus.textContent = "saved ✔";
  });
  test.addEventListener("click", async () => {
    persist();
    connStatus.textContent = "…";
    try {
      await api.health();
    } catch (e) {
      connStatus.textContent = `✘ unreachable: ${(e as Error).message}`;
      return;
    }
    // /health is unauthenticated — prove the token separately so a typo
    // shows up here, not as a 401 later on the queue screen
    try {
      await api.listJobs();
      connStatus.textContent = "reachable ✔ · token OK ✔";
    } catch (e) {
      const err = e as ApiError;
      connStatus.textContent =
        err.status === 401
          ? "reachable ✔ but token rejected ✘ — recheck server.token in config.json"
          : `reachable ✔ but: ${err.message}`;
    }
  });

  root.appendChild(el("h2", "", "Outbox"));
  const outboxStatus = el("div", "status");
  const flush = el("button", "", "Flush now") as HTMLButtonElement;
  const renderOutbox = () => {
    const n = getOutbox().length;
    outboxStatus.textContent = n
      ? `${n} action${n > 1 ? "s" : ""} waiting to sync: ${outboxSummary()}`
      : "empty — everything synced";
    flush.disabled = !n;
  };
  flush.addEventListener("click", async () => {
    const res = await flushOutbox();
    renderOutbox();
    if (res.dropped)
      outboxStatus.textContent += ` (${res.dropped} stale action${res.dropped > 1 ? "s" : ""} dropped)`;
    if (res.error) outboxStatus.textContent += ` (⚠ ${res.error})`;
  });
  renderOutbox();
  root.append(outboxStatus, flush);

  root.appendChild(el("h2", "", "Cached prep docs"));
  const cacheList = el("div");
  const renderCache = () => {
    cacheList.textContent = "";
    const ids = cachedPrepIds();
    if (!ids.length) cacheList.appendChild(el("div", "muted", "none cached"));
    ids.forEach((id) => {
      const row = el("div", "job");
      const doc = getCachedPrep(id);
      row.appendChild(el("span", "job-title", doc?.episode.title || id));
      const del = el("button", "small", "delete") as HTMLButtonElement;
      del.addEventListener("click", () => {
        deleteCachedPrep(id);
        renderCache();
      });
      row.appendChild(del);
      cacheList.appendChild(row);
    });
  };
  renderCache();
  root.appendChild(cacheList);

  root.appendChild(el("h2", "", "Downloaded videos"));
  const videoList = el("div");
  const renderVideos = () => {
    videoList.textContent = "";
    const vids = downloadedEpisodes();
    if (!vids.length) {
      videoList.appendChild(el("div", "muted", "none on device"));
    } else {
      const total = vids.reduce((s, v) => s + v.rec.size, 0);
      videoList.appendChild(el("div", "muted", `${fmtSize(total)} used`));
      vids.forEach(({ ep, rec }) => {
        const row = el("div", "job");
        row.appendChild(el("span", "job-title", ep));
        row.appendChild(el("span", "muted", fmtSize(rec.size)));
        const del = el("button", "small", "delete") as HTMLButtonElement;
        del.addEventListener("click", async () => {
          await deleteVideo(ep);
          renderVideos();
        });
        row.appendChild(del);
        videoList.appendChild(row);
      });
    }
  };
  renderVideos();
  root.appendChild(videoList);

  // ambience files (sounds + mood tracks pulled on demand from the ♫ sheet)
  root.appendChild(el("h2", "", "Ambience sounds"));
  const ambRow = el("div", "job");
  const ambSize = el("span", "muted");
  const ambDel = el("button", "small", "delete all") as HTMLButtonElement;
  const renderAmb = () => {
    const b = localBytes();
    ambSize.textContent = b ? `${fmtSize(b)} on device` : "none on device";
    ambDel.disabled = !b;
  };
  ambDel.addEventListener("click", async () => {
    await stopAll().catch(() => {});
    await deleteAllLocal();
    renderAmb();
  });
  ambRow.append(el("span", "job-title", "sounds + music"), ambSize, ambDel);
  renderAmb();
  root.appendChild(ambRow);

  root.appendChild(el("h2", "", "Developer"));
  const demo = el("button", "", "Load demo prep doc") as HTMLButtonElement;
  demo.addEventListener("click", () => {
    cachePrep(demoPrep as unknown as PrepDoc);
    renderCache();
    location.hash = `#/player/${encodeURIComponent((demoPrep as { episode: { id: string } }).episode.id)}`;
  });
  root.appendChild(demo);

  return root;
}
