/**
 * The quick switcher (MIPI-131): which bots, cobots and side chats `Ctrl/Cmd+K` offers for a typed name, and in what order.
 * Pure functions over the session's summaries, so the dialog only draws them.
 *
 * Results come in sections, each from a provider. Bots & chats is the first; message search (MIPI-132) plugs in as
 * another provider behind its capability, without the dialog changing.
 */
import type { ConversationSummary } from "../../protocol.ts";

/** One row: a conversation to open. */
export type SwitcherItem = {
  readonly kind: "conversation";
  readonly id: number;
  readonly summary: ConversationSummary;
  /** What the row is called (the view's own names, `conversationLabel`). */
  readonly label: string;
  /** The bot a cobot belongs to, when that isn't MiPi. A side chat belongs to none (MIPI-136). */
  readonly bot: string | undefined;
  readonly archived: boolean;
};

export type SwitcherSection = {
  readonly id: string;
  readonly title: string;
  readonly items: readonly SwitcherItem[];
};

/** What a provider is asked: the typed text, and whether archived conversations were asked for. */
export type SwitcherQuery = {
  readonly text: string;
  readonly includeArchived: boolean;
};

/** A provider gives one section for a query, or none when it has nothing to show. */
export type SwitcherProvider = (query: SwitcherQuery) => SwitcherSection | undefined;

/** Lower case without accents, so "cafe" finds "Café" and "MIPI" finds "MiPi". */
const fold = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase()
    .trim();

/**
 * How well `text` matches a typed `query`, higher being better, or undefined for no match: the whole name, its start,
 * the start of a word in it, anywhere in it, then its letters in order ("grc" for "Groceries").
 */
export function matchScore(query: string, text: string): number | undefined {
  const needle = fold(query);
  const haystack = fold(text);
  if (needle.length === 0) return 0;
  if (haystack === needle) return 5;
  if (haystack.startsWith(needle)) return 4;
  if (haystack.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(needle))) return 3;
  if (haystack.includes(needle)) return 2;
  let at = 0;
  for (const letter of needle) {
    at = haystack.indexOf(letter, at);
    if (at < 0) return undefined;
    at += letter.length;
  }
  return 1;
}

/** The conversations the switcher can open: bots, cobots and side chats, never a bot's own helpers (subagents). */
const switchable = (summary: ConversationSummary): boolean =>
  summary.owner === undefined && (summary.kind !== undefined || summary.archivedAt !== undefined);

/**
 * Bots & chats: MiPi, the purpose bots, their cobots and the side chats, matched by name; a cobot also by its bot's
 * name, a little lower. Archived ones only when asked for (decision 6). With nothing typed, the most recently active first.
 */
export function conversationProvider(
  conversations: readonly ConversationSummary[],
  label: (summary: ConversationSummary) => string,
): SwitcherProvider {
  const byId = new Map(conversations.map((summary) => [summary.id, summary]));
  return ({ text, includeArchived }) => {
    const ranked: { item: SwitcherItem; score: number }[] = [];
    for (const summary of conversations) {
      if (!switchable(summary)) continue;
      const archived = summary.archivedAt !== undefined;
      if (archived && !includeArchived) continue;
      const parent = summary.kind === "cobot" ? byId.get(summary.bot ?? 0) : undefined;
      const bot = parent === undefined || parent.kind === "main" ? undefined : label(parent);
      const name = label(summary);
      const own = matchScore(text, name);
      const viaBot = bot === undefined ? undefined : matchScore(text, `${bot} ${name}`);
      // The better of the two: a loose match on the chat's own name mustn't hide a strong one on its bot's.
      const scores = [own, viaBot === undefined ? undefined : viaBot - 0.5].filter(
        (value) => value !== undefined,
      );
      const score = scores.length === 0 ? undefined : Math.max(...scores);
      if (score === undefined) continue;
      ranked.push({
        item: { kind: "conversation", id: summary.id, summary, label: name, bot, archived },
        score,
      });
    }
    ranked.sort(
      (left, right) =>
        right.score - left.score ||
        Number(left.item.archived) - Number(right.item.archived) ||
        (right.item.summary.latestEntryId ?? 0) - (left.item.summary.latestEntryId ?? 0) ||
        left.item.id - right.item.id,
    );
    return ranked.length === 0
      ? undefined
      : { id: "conversations", title: "Bots & chats", items: ranked.map(({ item }) => item) };
  };
}

/** Every provider's section for a query, in the providers' order, empty ones left out. */
export function switcherSections(
  providers: readonly SwitcherProvider[],
  query: SwitcherQuery,
): readonly SwitcherSection[] {
  return providers.flatMap((provider) => provider(query) ?? []);
}

/** The rows in the order the arrow keys walk them: section by section. */
export const switcherItems = (sections: readonly SwitcherSection[]): readonly SwitcherItem[] =>
  sections.flatMap(({ items }) => items);

/** The row the arrow keys move to: one step from `index`, wrapping around; Home and End jump to the ends. */
export function moveSelection(
  index: number,
  count: number,
  move: "up" | "down" | "first" | "last",
): number {
  if (count === 0) return 0;
  switch (move) {
    case "up":
      return (index - 1 + count) % count;
    case "down":
      return (index + 1) % count;
    case "first":
      return 0;
    case "last":
      return count - 1;
    default: {
      const _: never = move;
      return _;
    }
  }
}
