/**
 * The quick switcher (MIPI-131): which bots, cobots and side chats `Ctrl/Cmd+K` offers for a typed name, and in what order.
 * Pure functions over the session's summaries, so the dialog only draws them.
 *
 * Results come in sections, each from a provider. Bots & chats is the first; message search (MIPI-132) is another,
 * behind its capability: a row that runs the search, then the messages it found.
 */
import type { MessageSender } from "../../lib/message-origin.ts";
import type { ConversationSummary, HistorySearchAnswer } from "../../protocol.ts";

/** A row that opens a conversation. */
export type ConversationItem = {
  readonly kind: "conversation";
  readonly id: number;
  readonly summary: ConversationSummary;
  /** What the row is called (the view's own names, `conversationLabel`). */
  readonly label: string;
  /** The bot a cobot belongs to, when that isn't MiPi. A side chat belongs to none (MIPI-136). */
  readonly bot: string | undefined;
  readonly archived: boolean;
};

/** The row that searches messages for what is typed (MIPI-132). */
export type SearchItem = {
  readonly kind: "search";
  readonly query: string;
  /** The search is on its way. */
  readonly busy: boolean;
};

/** A message a search found: opening it jumps to it in its conversation. */
export type MessageItem = {
  readonly kind: "message";
  readonly conversationId: number;
  readonly entryId: number;
  /** The conversation's name. */
  readonly label: string;
  /** Who wrote it: "You", the conversation's name, or whoever else sent it there (MIPI-253). */
  readonly author: string;
  readonly archived: boolean;
  readonly snippet: string;
  readonly matchStart: number;
  readonly matchLength: number;
};

export type SwitcherItem = ConversationItem | SearchItem | MessageItem;

/** A row's id, unique in the list. */
export function itemKey(item: SwitcherItem): string {
  switch (item.kind) {
    case "conversation":
      return `conversation-${item.id}`;
    case "search":
      return "search";
    case "message":
      return `message-${item.conversationId}-${item.entryId}`;
    default: {
      const _: never = item;
      return _;
    }
  }
}

export type SwitcherSection = {
  readonly id: string;
  readonly title: string;
  readonly items: readonly SwitcherItem[];
  /** A quiet line under the section, such as why a search stopped. */
  readonly note?: string;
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
    const ranked: { item: ConversationItem; score: number }[] = [];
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

/** Where a message search stands in the switcher: none yet, on its way, answered, or failed. */
export type MessageSearch =
  | { readonly status: "idle" }
  | { readonly status: "searching"; readonly query: string; readonly includeArchived: boolean }
  | { readonly status: "done"; readonly answer: HistorySearchAnswer }
  | {
      readonly status: "failed";
      readonly query: string;
      readonly includeArchived: boolean;
      readonly message: string;
    };

export const NO_MESSAGE_SEARCH: MessageSearch = { status: "idle" };

export const MORE_MATCHES_NOTE =
  "Showing the newest matches. Search for more words to narrow it down.";
export const SCAN_LIMIT_NOTE = "Searched the most recent messages only. Older ones may match too.";

/**
 * Messages (MIPI-132): with text typed, a row that searches messages for it; once that search answers for the same
 * text and archive choice, the messages it found, newest first. The search runs only when asked (Enter or a click
 * on the row), never as the owner types.
 */
export function messageProvider(
  search: MessageSearch,
  conversations: readonly ConversationSummary[],
  label: (summary: ConversationSummary) => string,
): SwitcherProvider {
  const byId = new Map(conversations.map((summary) => [summary.id, summary]));
  /** Its name now, else the one saved with the message. */
  const senderName = (sender: MessageSender | undefined): string => {
    if (sender === undefined) return "You";
    const summary = byId.get(sender.conversationId ?? -1);
    return summary === undefined ? sender.name : label(summary);
  };
  return ({ text, includeArchived }) => {
    const query = text.trim();
    if (query.length === 0) return undefined;
    const searchRow = (busy: boolean, note?: string): SwitcherSection => ({
      id: "messages",
      title: "Messages",
      items: [{ kind: "search", query, busy }],
      ...(note === undefined ? {} : { note }),
    });
    switch (search.status) {
      case "idle":
        return searchRow(false);
      case "searching":
        return searchRow(search.query === query && search.includeArchived === includeArchived);
      case "failed":
        return search.query === query && search.includeArchived === includeArchived
          ? searchRow(false, search.message)
          : searchRow(false);
      case "done": {
        const { answer } = search;
        // Typed on, or archived switched: the answer is for another search.
        if (answer.query !== query || answer.includeArchived !== includeArchived) {
          return searchRow(false);
        }
        const items: MessageItem[] = answer.matches.flatMap((match) => {
          const summary = byId.get(match.conversationId);
          // A conversation the session no longer lists (removed since): nothing to open.
          if (summary === undefined) return [];
          const name = label(summary);
          return [
            {
              kind: "message",
              conversationId: match.conversationId,
              entryId: match.entryId,
              label: name,
              author: match.role === "assistant" ? name : senderName(match.sender),
              archived: summary.archivedAt !== undefined,
              snippet: match.snippet,
              matchStart: match.matchStart,
              matchLength: match.matchLength,
            },
          ];
        });
        const notes = [
          ...(answer.moreMatches ? [MORE_MATCHES_NOTE] : []),
          ...(answer.scanLimitHit ? [SCAN_LIMIT_NOTE] : []),
        ];
        // Nothing found: the search row stays, so the selection stays on it and it can run again.
        if (items.length === 0) return searchRow(false, ["No messages found.", ...notes].join(" "));
        return {
          id: "messages",
          title: "Messages",
          items,
          ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
        };
      }
      default: {
        const _: never = search;
        return _;
      }
    }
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
