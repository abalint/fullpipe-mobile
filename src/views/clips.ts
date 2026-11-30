// Clips (#/clips): the swipe feed. Each card is ~30 s of something already
// watched, cut around a line worth hearing again — a curated pick, a ★
// word, a should-know word (server tools/clips.py decides what and in what
// order; a known word's clips fade out there). The clip loops under the
// player's own subtitles — the same overlay, roll-up lines, colours and size
// / height preferences (player.ts, highlight.ts) — every word answers a tap
// with the shared popup, and marks sync exactly as they do in the player.
// Nothing is asked: swipe on when you've had enough. What is recorded on
// the way out is how long the clip held (a `clip` behaviour event) and one
// sitting (source "clip") — time watched and lines heard again, never
// progress through the source episode.
//
// The subtitle defaults in Settings apply here as they do in the player:
// furigana on / off, and which lines show at all (every line · only the
// lines carrying the clip's word or a ★ word · none).
//
// 👎 on a card takes the clip out of the rotation for good (clipstore.ts —
// undo while the card is still on screen). The clips on the phone (the
// queue's "⬇ download all" syncs the set — clipstore.ts) are the feed until
// each has been shown; the end card then says the next ones stream from the
// server. With no server they go round again.

import { api } from "../api";
import { createGlossPopup } from "../gloss-popup";
import type { KeywordInfo } from "../gloss-popup";
import { scheduleTapSync, onTapSync } from "../livesync";
import { getSubTier, paintWordSpans, soleUnknown, tokenHighlight } from "../highlight";
import { listsFor, lookupListOf, NO_PHRASES } from "../paint";
import type { PaintLists } from "../paint";
import { tokenSpan } from "../prep-render";
import { newId, pushAction, recordViewSegment } from "../store";
import {
  flagClip,
  flaggedClips,
  freshCount,
  localClipSrc,
  noteClipShown,
  offlineFeed,
  phoneFeed,
} from "../clipstore";
import {
  getDefaultRuby,
  getDefaultSubMode,
  chunkIndexAt,
  chunkTokens,
  cueIndexAt,
  extendCues,
  getSubRise,
  getSubSize,
  lineIndexAtTimes,
  lineStartTimes,
  textEms,
} from "./player";
import type { Cue } from "./player";
import { flushOutbox } from "../sync";
import { chatButton } from "../chat-about";
import { dayKey } from "../viewtime";
import type { Clip, ClipFeed, Token } from "../types";

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

const WHY: Record<Clip["why"], string> = {
  interest: "★ want to learn",
  should_know: "should know",
  pick: "pick",
  fade: "known · fading out",
};

/** The clip's lines as player cues on the clip's own clock: `start` / `end`
    are already clip-relative; the tokens' ASR times (`t`, episode time) are
    shifted to match, so roll-up lines follow the speech as in the player. */
export function clipCues(clip: Pick<Clip, "start" | "sentences">): Cue[] {
  return extendCues(
    clip.sentences.map((s) => ({
      start: s.start,
      end: s.end,
      cls: s.cls,
      grammar: s.grammar,
      phrases: s.phrases,
      tokens: s.tokens.map((t) => (t.t != null ? { ...t, t: t.t - clip.start } : t)),
    })),
  );
}

/** What one visit to a card amounted to (pure, for the tests): the event's
    numbers and the episode range that was heard — the first pass only, so a
    clip left looping credits its lines once. */
export function visitRecord(
  clip: Pick<Clip, "start" | "secs">,
  v: { secs: number; loops: number; reached: number },
): { secs: number; played: [number, number] | null } {
  const heard = v.loops > 0 ? clip.secs : Math.min(v.reached, clip.secs);
  return {
    secs: Math.round(v.secs * 10) / 10,
    played: heard >= 1 ? [clip.start, Math.round((clip.start + heard) * 10) / 10] : null,
  };
}

interface Card {
  clip: Clip;
  el: HTMLElement;
  video: HTMLVideoElement;
  activate(): void;
  leave(): void;
  preload(): Promise<boolean>;
  dispose(): void;
  repaint(): void;
}

export function clipsView(): HTMLElement {
  const root = el("div", "clips-view");
  // Settings → Subtitle defaults
  root.classList.toggle("no-ruby", !getDefaultRuby());
  const subMode = getDefaultSubMode();
  const status = el("div", "clips-status", "loading clips…");
  root.appendChild(status);

  let cards: Card[] = [];
  let active = -1;
  let lists: PaintLists = listsFor(null, {});

  const makeCard = (clip: Clip, feed: ClipFeed): Card => {
    const card = el("section", "clip-card");
    const head = el("div", "clip-head");
    // 👎: not a good clip — gone from the rotation once the card is left
    // (until then the button takes it back)
    let flagged = false;
    const flagBtn = el("button", "small clip-flag", "👎") as HTMLButtonElement;
    flagBtn.setAttribute("aria-label", "bad clip: remove it from the rotation");
    head.append(
      el("span", `clip-why why-${clip.why}`, WHY[clip.why]),
      el("span", "clip-title", clip.series_title || clip.title || ""),
      // 💬: a conversation about the episode, at this clip's line
      chatButton("small", () => ({
        episode_id: clip.episode_id,
        title: clip.title || clip.series_title || undefined,
        at: clip.sentences.find((s) => s.idx === clip.sentence_idx)?.start ?? clip.start,
      })),
      flagBtn,
    );
    const stage = el("div", "clip-stage");
    const video = document.createElement("video");
    video.playsInline = true;
    video.preload = "none";
    const bar = el("div", "clip-bar");
    const fill = el("div", "clip-bar-fill");
    bar.appendChild(fill);
    stage.append(video, bar);

    const overlay = el("div", "subs-overlay");
    stage.appendChild(overlay);
    stage.style.setProperty("--sub-scale", String(getSubSize()));
    stage.style.setProperty("--sub-rise", `${getSubRise() * 5}%`);
    const cues = clipCues(clip);
    // which lines show: Settings → "Subtitles when a video opens"
    const shows = (c: Cue): boolean =>
      subMode === "on" ||
      (subMode === "kw" && !!c.tokens?.some((t) => t.l && (t.l === clip.focus || lists.interest.has(t.l))));
    const cueAt = (t: number): number => {
      const i = cueIndexAt(cues, t);
      return i >= 0 && shows(cues[i]) ? i : -1;
    };
    const highValue = new Set([clip.focus]); // the word this clip is here for

    // the curated meaning, when the line was a pick: shown only when asked
    let opened = false;
    const meaning = el("div", "clip-meaning");
    if (clip.pick.english) {
      const btn = el("button", "small", "meaning") as HTMLButtonElement;
      const body = el("div", "clip-meaning-body");
      body.style.display = "none";
      body.appendChild(el("div", "clip-english", clip.pick.english));
      if (clip.pick.context) body.appendChild(el("div", "clip-context muted", clip.pick.context));
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const show = body.style.display === "none";
        body.style.display = show ? "" : "none";
        if (show) opened = true;
      });
      meaning.append(btn, body);
    }
    card.append(head, stage, meaning);

    const keywords = new Map<string, KeywordInfo>();
    if (clip.pick.notes)
      keywords.set(clip.pick.lemma, {
        entry: { lemma: clip.pick.lemma, reading: clip.pick.reading ?? undefined, gloss: clip.pick.notes },
      });
    let resumeAfterPopup = false;
    const popup = createGlossPopup({
      episodeId: clip.episode_id,
      defs: () => clip.defs,
      keywords: () => keywords,
      interest: () => lists.interest,
      grammarPoints: () => clip.grammar_points ?? {},
      grammar: () => NO_PHRASES,
      phrases: () => NO_PHRASES,
      onMarkChanged: () => {
        lists = listsFor(null, feed.lists);
        cards.forEach((c) => c.repaint());
        scheduleTapSync(clip.episode_id);
      },
      listOf: (lemma, ti, sentence) =>
        lookupListOf(lemma, lists, !!(ti != null && sentence?.tokens?.[ti]?.k)),
      onLookup: () => scheduleTapSync(clip.episode_id),
      mode: () => "on",
      extraClass: "fixed",
    });
    card.appendChild(popup.el);

    // --- subtitles: the player's roll-up window over the video -------------
    let current = -2;
    let lineIdx = -1;
    let cueLines: Token[][] = [];
    let lineWeights: number[] = [];
    let lineStarts: number[] | null = null;
    const repaint = () => {
      const c = current >= 0 ? cues[current] : undefined;
      paintWordSpans(overlay, () => c, {
        episodeId: clip.episode_id, tier: getSubTier(), lists,
        phraseLists: NO_PHRASES, grammarLists: NO_PHRASES, keywords, highValue,
      });
    };
    const renderLine = (k: number): HTMLElement => {
      const line = el("div", "sub-line");
      const c = cues[current];
      const tier = getSubTier();
      const target = soleUnknown(c);
      for (const t of cueLines[k]) {
        const n = tokenSpan(t, null, true);
        if (n instanceof HTMLElement) {
          n.dataset.ti = String(c.tokens!.indexOf(t));
          const hl = tokenHighlight(t, tier, keywords, highValue, target, c.cls, lists);
          if (hl) n.classList.add(hl);
        }
        line.appendChild(n);
      }
      return line;
    };
    const showLine = (k: number) => {
      const roll = k === lineIdx + 1 && overlay.lastElementChild != null;
      lineIdx = k;
      if (roll) {
        while (overlay.children.length > 1) overlay.firstElementChild!.remove();
        overlay.lastElementChild!.classList.add("prev");
        const line = renderLine(k);
        line.classList.add("enter");
        overlay.appendChild(line);
      } else {
        overlay.textContent = "";
        if (k > 0) {
          const prev = renderLine(k - 1);
          prev.classList.add("prev");
          overlay.appendChild(prev);
        }
        overlay.appendChild(renderLine(k));
      }
      repaint();
    };
    const liveLine = (c: Cue, t: number) =>
      lineStarts ? lineIndexAtTimes(lineStarts, t) : chunkIndexAt(c, lineWeights, t);
    const showCue = (i: number) => {
      current = i;
      lineIdx = -1;
      overlay.textContent = "";
      if (i < 0) return;
      const c = cues[i];
      const fs = parseFloat(getComputedStyle(overlay).fontSize) || 21;
      const budget = Math.max(6, ((overlay.clientWidth || 640) - 20) / fs);
      cueLines = chunkTokens(c.tokens!, budget);
      lineWeights = cueLines.map((l) => l.reduce((n, t) => n + textEms(t.s), 0));
      lineStarts = lineStartTimes(c, cueLines);
      showLine(liveLine(c, video.currentTime));
    };

    // --- the visit: what gets recorded when the card leaves the screen ------
    let visit: { start: Date; secs: number; loops: number; reached: number; since: number | null } | null =
      null;
    const settle = () => {
      if (visit && visit.since != null) {
        visit.secs += (performance.now() - visit.since) / 1000;
        visit.since = null;
      }
    };
    video.addEventListener("playing", () => {
      if (visit && visit.since == null) visit.since = performance.now();
    });
    video.addEventListener("pause", settle);
    video.addEventListener("waiting", settle);
    video.addEventListener("ended", () => {
      settle();
      if (visit) visit.loops++;
      video.currentTime = 0;
      void video.play().catch(() => {});
    });
    video.addEventListener("timeupdate", () => {
      const t = video.currentTime;
      if (visit && t > visit.reached) visit.reached = t;
      fill.style.width = `${Math.min(100, (t / (video.duration || clip.secs)) * 100)}%`;
      if (popup.visible) return; // keep the tapped line under the open popup
      const i = cueAt(t);
      if (i !== current) return showCue(i);
      if (i >= 0) {
        const k = liveLine(cues[i], t);
        if (k !== lineIdx) showLine(k);
      }
    });

    const hidePopup = () => {
      if (!popup.visible) return;
      popup.hide();
      if (resumeAfterPopup) void video.play().catch(() => {});
      resumeAfterPopup = false;
    };
    // tap a word → pause + popup; tap the video → play / pause
    overlay.addEventListener("click", (e) => {
      const w = (e.target as HTMLElement).closest<HTMLElement>(".w[data-lemma]");
      if (!w) return;
      e.stopPropagation();
      if (!video.paused) {
        resumeAfterPopup = true;
        video.pause();
      }
      popup.show(
        w.dataset.lemma!,
        w.dataset.ti != null ? Number(w.dataset.ti) : undefined,
        cues[current],
      );
    });
    stage.addEventListener("click", () => {
      if (popup.visible) return hidePopup();
      if (video.paused) void video.play().catch(() => {});
      else video.pause();
    });
    head.addEventListener("click", hidePopup);
    flagBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      flagged = !flagged;
      card.classList.toggle("flagged", flagged);
      flagBtn.textContent = flagged ? "removed · undo" : "👎";
      popup.hide();
      if (flagged) video.pause();
      else void video.play().catch(() => {});
    });

    // The clip is fetched whole and played from memory: the webview will
    // not load a <video> straight from the tailnet server (found on the
    // phone 2026-11-29 — "Format error", no request sent), while fetch()
    // to it works. ~1 MB a clip, and the next card is fetched ahead.
    let loading: Promise<boolean> | null = null;
    let objectUrl: string | null = null;
    const preload = (): Promise<boolean> =>
      (loading ??= (async () => {
        try {
          const local = await localClipSrc(clip); // downloaded: no server needed
          if (local) {
            video.src = local;
          } else {
            const res = await fetch(api.clipVideoUrl(clip));
            if (!res.ok) throw new Error(`${res.status}`);
            objectUrl = URL.createObjectURL(await res.blob());
            video.src = objectUrl;
          }
          stage.classList.remove("failed");
          return true;
        } catch (e) {
          loading = null; // the next visit tries again
          stage.classList.add("failed");
          stage.dataset.err = `clip unavailable (${(e as Error).message})`;
          return false;
        }
      })());

    return {
      clip,
      el: card,
      video,
      preload,
      repaint,
      activate() {
        const mine = (visit = { start: new Date(), secs: 0, loops: 0, reached: 0, since: null });
        opened = false;
        void preload().then((ok) => {
          if (!ok || visit !== mine) return; // swiped on while it loaded
          try {
            video.currentTime = 0;
          } catch {
            /* not seekable yet — it starts at 0 anyway */
          }
          void video.play().catch(() => {});
        });
      },
      dispose() {
        video.removeAttribute("src");
        video.load();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = null;
        loading = null;
      },
      leave() {
        video.pause();
        popup.hide();
        settle();
        const v = visit;
        visit = null;
        if (flagged) {
          flagClip(clip);
          flagBtn.disabled = true;
          flagBtn.textContent = "removed";
        }
        if (!v || v.secs < 1) return; // swiped straight past: not a showing
        noteClipShown(clip.id);
        const rec = visitRecord(clip, v);
        pushAction({
          id: newId(),
          kind: "event",
          event: {
            id: newId(), kind: "clip", episode_id: clip.episode_id, at: v.start.toISOString(),
            clip: clip.id, secs: rec.secs, loops: v.loops, dur: clip.secs, opened,
          },
        });
        recordViewSegment({
          id: newId(),
          episode_id: clip.episode_id,
          title: clip.series_title || clip.title || "",
          kind: "watch",
          source: "clip",
          day: dayKey(v.start),
          start: v.start.toISOString(),
          secs: rec.secs,
          reached: rec.played ? rec.played[1] : clip.start,
          duration: null,
          modes: { on: rec.secs },
          ...(rec.played ? { played: [rec.played] } : {}),
        });
      },
    };
  };

  const setActive = (i: number) => {
    if (i === active) return;
    const left = cards[active];
    left?.leave();
    // a thumbed-down card is gone once it has left the screen
    if (left && flaggedClips().has(left.clip.id) && !left.el.classList.contains("gone")) {
      // a card removed above the one on screen must not shift the feed under it
      const above = left.el.offsetTop < root.scrollTop;
      const h = left.el.offsetHeight;
      left.el.classList.add("gone");
      if (above) root.scrollTop -= h;
    }
    active = i;
    cards[i]?.activate();
    void cards[i + 1]?.preload();
  };

  const observer =
    typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              if (!e.isIntersecting || e.intersectionRatio < 0.6) continue;
              const i = cards.findIndex((c) => c.el === e.target);
              if (i >= 0) setActive(i);
              else if ((e.target as HTMLElement).classList.contains("clip-end")) {
                setActive(-1);
                void paintEnd();
              }
            }
          },
          { root, threshold: 0.6 },
        )
      : null;

  let paintEnd: () => Promise<void> = async () => {};

  const load = async () => {
    cards[active]?.leave();
    active = -1;
    cards.forEach((c) => c.dispose());
    cards = [];
    root.textContent = "";
    root.appendChild(status);
    status.textContent = "loading clips…";
    try {
      await flushOutbox().catch(() => {}); // what was just shown shapes what comes next
      // the phone's own clips first; the server once they have all been shown
      let source: "phone" | "stream" | "again" = "phone";
      let feed = await phoneFeed();
      if (!feed) {
        try {
          feed = await api.getClips();
          source = "stream";
        } catch (e) {
          // nothing unseen here and no server: the phone's set once more
          feed = await offlineFeed();
          if (!feed) throw e;
          source = "again";
        }
      }
      if (!root.isConnected) return;
      const bad = flaggedClips(); // a 👎 the server may not have heard yet
      const clips = feed.clips.filter((c) => !bad.has(c.id));
      const shown = feed;
      lists = listsFor(null, feed.lists);
      if (!clips.length) {
        status.textContent =
          "No clips yet. They are cut from curated videos once you have watched the line they come from.";
        return;
      }
      status.remove();
      cards = clips.map((c) => makeCard(c, shown));
      const end = el("section", "clip-card clip-end");
      const note = el("div", "muted");
      const more = el("button", "", "more clips") as HTMLButtonElement;
      more.addEventListener("click", () => void load());
      end.append(note, more);
      // where the next clips come from — worked out when the end comes into
      // view, once this batch's showings are counted
      paintEnd = async () => {
        const left = await freshCount();
        more.textContent = "more clips";
        if (left) {
          note.textContent = `${left} more on the phone`;
        } else if (source === "again") {
          note.textContent = `Offline, and every clip on the phone has been shown (${shown.pool}) — this was another round of them.`;
        } else if (source === "phone") {
          note.textContent = "That was the last clip on the phone. The next ones stream from the server.";
          more.textContent = "stream more clips";
        } else {
          note.textContent = `Streaming from the server — nothing unseen on the phone · ${shown.pool} clips in rotation`;
        }
      };
      void paintEnd();
      root.append(...cards.map((c) => c.el), end);
      root.scrollTop = 0;
      cards.forEach((c) => observer?.observe(c.el));
      observer?.observe(end);
      if (!observer) setActive(0);
    } catch (e) {
      status.textContent = `⚠ ${(e as Error).message}`;
    }
  };

  // leaving the tab or the app closes the visit (and stops the sound)
  const onAway = () => {
    if (!root.isConnected || document.visibilityState !== "visible") {
      cards[active]?.leave();
      active = -1;
    }
    if (!root.isConnected) {
      cards.forEach((c) => c.dispose());
      window.removeEventListener("hashchange", onLeaveRoute);
      document.removeEventListener("visibilitychange", onAway);
      observer?.disconnect();
    }
  };
  const onLeaveRoute = () => setTimeout(onAway, 0); // after the router swapped the outlet
  window.addEventListener("hashchange", onLeaveRoute);
  document.addEventListener("visibilitychange", onAway);
  onTapSync((ep) => {
    if (root.isConnected) cards.filter((c) => c.clip.episode_id === ep).forEach((c) => c.repaint());
  });

  void load();
  return root;
}
