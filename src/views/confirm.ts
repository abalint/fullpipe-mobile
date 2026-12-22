// Confirm queue: the human checkpoint that replaced silent exposure→known
// promotion. The ledger surfaces items — words, phrases, grammar points —
// whose watched exposures cleared their bar; you answer "I know it" (→ known)
// or "Not yet" (→ stays learning, snoozed until more exposures).
// Server-backed; needs a connection.

import { refreshWords } from "../words";
import { api, ApiError } from "../api";
import { rubyWord, segsNode } from "../prep-render";
import type { ConfirmCandidate, DictEntry } from "../types";

const JLPT: Record<number, string> = { 5: "N5", 4: "N4", 3: "N3", 2: "N2", 1: "N1" };

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** First few JMdict glosses for the word, if the server had a dictionary. */
function glossText(senses?: DictEntry[]): string {
  const gs = (senses ?? []).flatMap((e) => e.s.flatMap((s) => s.g));
  return [...new Set(gs)].slice(0, 4).join("; ");
}

export interface CardAction {
  label: string;
  primary?: boolean;
  /** resolves when the server took the mark; the card is then removed */
  run: () => Promise<void>;
}

/** One review card: word (furigana over kanji), rank / kind badge, where it
    was seen, gloss, and a row of actions. Shared by the confirm queue and
    the ★ / should-know list views — same card, different verbs. */
export function reviewCard(c: ConfirmCandidate, actions: CardAction[],
                           onDone: () => void): HTMLElement {
  const kind = c.kind ?? "word";
  const card = el("div", "confirm-card");

  const head = el("div", "cc-head");
  const word = el("span", "cc-word");
  if (kind === "grammar") {
    // grammar pattern: no ruby — the key is the pattern string itself
    word.textContent = c.pattern ?? c.lemma;
  } else {
    // furigana over the kanji only — reading_segs is pre-split on the PC; fall
    // back to whole-word ruby for old servers that don't send it
    if (c.reading_segs?.length) word.appendChild(segsNode(c.reading_segs));
    else word.appendChild(rubyWord(c.lemma, c.reading));
  }
  head.appendChild(word);
  if (kind === "grammar" && c.level != null)
    head.appendChild(el("span", "cc-badge", JLPT[c.level] ?? `L${c.level}`));
  else if (kind === "phrase") head.appendChild(el("span", "cc-badge", "phrase"));
  else if (c.freq_rank != null && c.freq_rank > 0)
    head.appendChild(el("span", "cc-rank", `#${c.freq_rank}`));
  const eps = c.episode_spread === 1 ? "1 episode" : `${c.episode_spread} episodes`;
  let seen = !c.episode_spread ? "not yet seen"
    : c.seen_active ? `seen ${c.seen_active}× in ${eps}` : `seen in ${eps}`;
  if (c.seen_passive) seen += ` · ${c.seen_passive}× passive`;
  if (c.lookups) seen += ` · looked up ${c.lookups}×`;
  if (c.confirm_score != null) seen += ` · ${Math.round(c.confirm_score * 100)}% likely known`;
  head.appendChild(el("span", "cc-seen", seen));
  card.appendChild(head);

  const gloss = kind === "grammar" ? (c.gloss ?? "") : glossText(c.senses);
  if (gloss) card.appendChild(el("div", "cc-gloss", gloss));
  if (c.episodes?.length)
    card.appendChild(el("div", "cc-eps", c.episodes.slice(0, 3).join(" · ")));

  const row = el("div", "cc-actions");
  const buttons = actions.map((a) =>
    el("button", a.primary ? "primary small" : "small", a.label) as HTMLButtonElement);
  buttons.forEach((b, i) => {
    b.addEventListener("click", () => void (async () => {
      buttons.forEach((x) => (x.disabled = true));
      try {
        await actions[i].run();
        onDone();
      } catch (e) {
        buttons.forEach((x) => (x.disabled = false));
        alert((e as Error).message);
      }
    })());
  });
  row.append(...buttons);
  card.appendChild(row);
  return card;
}

function candidateCard(c: ConfirmCandidate, onDone: (known: boolean) => void): HTMLElement {
  const kind = c.kind ?? "word";
  let known = true;
  return reviewCard(c, [
    { label: "✓ I know it", primary: true,
      run: async () => { known = true; await api.confirmWord(kind, c.lemma, true); void refreshWords(); } },
    { label: "Not yet",
      run: async () => { known = false; await api.confirmWord(kind, c.lemma, false); void refreshWords(); } },
  ], () => onDone(known));
}

export function confirmView(): HTMLElement {
  const root = el("div", "view");
  root.appendChild(el("h1", "", "Confirm"));
  root.appendChild(el(
    "div", "muted",
    "You've met these — words, phrases, grammar — enough while watching that " +
    "we think you know them. Confirm the ones you do — that's what counts " +
    "them as known. “Not yet” keeps one in learning and stops asking until " +
    "you see it more.",
  ));
  const status = el("div", "status", "loading…");
  const list = el("div");
  root.append(status, list);

  let remaining = 0;
  const done = (card: HTMLElement, known: boolean) => {
    card.remove();
    remaining--;
    status.textContent = remaining
      ? `${remaining} left`
      : "All caught up — nothing to confirm.";
  };

  void (async () => {
    try {
      const { candidates } = await api.getConfirmQueue();
      remaining = candidates.length;
      status.textContent = remaining
        ? `${remaining} item${remaining > 1 ? "s" : ""} to confirm`
        : "All caught up — nothing to confirm.";
      for (const c of candidates) {
        const card = candidateCard(c, (known) => done(card, known));
        list.appendChild(card);
      }
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      status.textContent = `⚠ needs the server — ${msg}`;
    }
  })();

  return root;
}
