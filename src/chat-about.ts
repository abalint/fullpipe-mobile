// 💬 — "talk about this": the button on a video, a manga volume, a news item
// or a clip that opens a new conversation in the Chat tab about it. The
// conversation's first message carries `about` to the server, which hands the
// agent what the app has on the thing — title, synopsis, its text and where
// you are in it (fullPipe tools/chat.py about_context) — so "what did she
// mean just now?" needs no explaining.
//
// The topic waits here, keyed by the conversation id minted for it, until
// that first message is sent: a reload of the still-empty conversation keeps
// it, and a plain ＋ conversation never picks it up.

import { newId } from "./store";
import type { ChatAbout } from "./types";

const KEY = "fp.chat.about";

interface Pending {
  id: string;
  about: ChatAbout;
}

export function kindOf(episodeId: string): NonNullable<ChatAbout["kind"]> {
  if (episodeId.startsWith("manga_")) return "manga";
  if (episodeId.startsWith("news_")) return "news";
  if (episodeId.startsWith("page_")) return "page";
  if (episodeId.startsWith("game_")) return "game";
  return "video";
}

/** The topic a not-yet-started conversation was opened with, if any. */
export function pendingAbout(chatId: string): ChatAbout | null {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) ?? "null") as Pending | null;
    return p && p.id === chatId && p.about?.episode_id ? p.about : null;
  } catch {
    return null;
  }
}

/** The server has the conversation (and its topic): nothing left to hold. */
export function clearPendingAbout(chatId: string): void {
  if (pendingAbout(chatId)) localStorage.removeItem(KEY);
}

/** Open a new conversation about `about`; returns its id. */
export function openChatAbout(about: ChatAbout): string {
  const id = newId();
  const topic: ChatAbout = { ...about, kind: about.kind ?? kindOf(about.episode_id) };
  if (topic.at == null || !Number.isFinite(topic.at) || topic.at < 0) delete topic.at;
  else topic.at = Math.round(topic.at * 10) / 10;
  localStorage.setItem(KEY, JSON.stringify({ id, about: topic } satisfies Pending));
  location.hash = `#/chat/${id}`;
  return id;
}

/** Where the topic lives in the app — the chat's way back to it. */
export function aboutHref(about: ChatAbout): string {
  const ep = encodeURIComponent(about.episode_id);
  const kind = about.kind ?? kindOf(about.episode_id);
  if (kind === "manga") return `#/manga/${ep}`;
  if (kind === "game") return "#/games";
  if (kind === "news" || kind === "page") {
    const day = /^news_(\d{4})(\d{2})(\d{2})_/.exec(about.episode_id);
    return day ? `#/front/${day[1]}-${day[2]}-${day[3]}` : "#/front";
  }
  return about.at ? `#/player/${ep}/${Math.floor(about.at)}` : `#/player/${ep}`;
}

function clock(secs: number): string {
  const s = Math.floor(secs);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor(s / 60) % 60).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
}

/** "Title · 12:34" / "Title · p.41" — the chip over the conversation. */
export function aboutLabel(about: ChatAbout, pageSecs = 30): string {
  const title = about.title || about.episode_id;
  const kind = about.kind ?? kindOf(about.episode_id);
  if (about.at == null) return title;
  if (kind === "manga") return `${title} · p.${Math.floor(about.at / pageSecs) + 1}`;
  if (kind === "video") return `${title} · ${clock(about.at)}`;
  return title;
}

/** The 💬 button. `about` is asked at the tap, so the position is the one
    you are at then. */
export function chatButton(cls: string, about: () => ChatAbout | null, text = "💬"): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `${cls} chat-about-btn`.trim();
  b.textContent = text;
  b.title = "talk about this in the Chat tab";
  b.setAttribute("aria-label", "これについて話す");
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    const topic = about();
    if (topic) openChatAbout(topic);
  });
  return b;
}
