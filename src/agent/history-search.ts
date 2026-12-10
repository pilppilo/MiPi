/**
 * Searching message text across the owner's conversations (MIPI-132): core's read-only scanner, shared by the
 * `history-search` extension's `search_conversations` tool and the web app's own search (`history.search`). Which
 * conversations count is `visibility.ts`; what a caller does with a match (taint a chat, show a row) is the caller's.
 *
 * Case-insensitive substring match over user and assistant text. A user entry's time stamp (`[speaker · time]`) is
 * never searched, so a speaker's name or a weekday doesn't match every message. A fork's inherited history is matched
 * once, in the conversation that wrote it. A caller may skip whole turns that called given tools (`skipToolCalls`), so
 * answers made from an earlier search never count as evidence; core names no tool itself.
 *
 * Fair, recency-first scanning: main MiPi first, then the other conversations newest-created first, one page each per
 * round, newest entries first, each page in a commit of its own so a scan never holds the commit line for long. One
 * busy old chat can't starve the rest, and the hard caps (`maxMatches`, `maxEntriesScanned`) bound the work.
 */
import type { Message } from "./pi/ai.ts";
import type { Context } from "./pi/context.ts";
import {
  AssistantEntry,
  type ConversationId,
  type Cursor,
  type EntryRecord,
  type ToolExecutionApi,
  UserEntry,
} from "./pi/durable.ts";
import { Bots } from "./conversations.ts";
import { listVisible, type VisibilityScope } from "./visibility.ts";
import { parseStamp } from "../protocol.ts";

/** Entries read per conversation per round. */
export const HISTORY_PAGE_SIZE = 50;
/** Entries the owner's own search (`history.search`) reads at most, over every conversation. */
export const HISTORY_SEARCH_SCAN_LIMIT = 5_000;
/** Characters of context on each side of a match in its snippet. */
export const SNIPPET_RADIUS = 80;

export type HistoryMatch = {
  readonly conversationId: number;
  readonly entryId: number;
  readonly role: "user" | "assistant";
  /** The matched text with up to `SNIPPET_RADIUS` characters around it, `…` where it was cut. */
  readonly snippet: string;
  /** Where the match is inside `snippet`, in UTF-16 code units. */
  readonly matchStart: number;
  readonly matchLength: number;
  /** When the message was written (ms since the epoch), when the message says. */
  readonly timestamp?: number;
};

export type HistorySearchResult = {
  /** Newest first (by entry id), at most `maxMatches`. */
  readonly matches: readonly HistoryMatch[];
  /** More matches were found than `maxMatches`: the search stopped there. */
  readonly moreMatches: boolean;
  /** The scan stopped at `maxEntriesScanned` with entries left unread: older matches may exist. */
  readonly scanLimitHit: boolean;
};

export interface HistorySearchOptions {
  readonly scope: VisibilityScope;
  readonly maxMatches: number;
  /** Entries read at most, over every conversation. Unset: no limit. */
  readonly maxEntriesScanned?: number;
  /** A turn whose assistant called any of these tools is skipped whole. */
  readonly skipToolCalls?: ReadonlySet<string>;
}

/** A message's text: its text parts joined, nothing from a tool result. */
export function messageText(message: Message | undefined): string {
  if (message === undefined || message.role === "toolResult") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function snippetOf(
  text: string,
  index: number,
  length: number,
): Pick<HistoryMatch, "snippet" | "matchStart" | "matchLength"> {
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(text.length, index + length + SNIPPET_RADIUS);
  const lead = start > 0 ? "…" : "";
  return {
    snippet: `${lead}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
    matchStart: lead.length + index - start,
    matchLength: Math.min(length, end - index),
  };
}

const callsAny = (entry: EntryRecord, tools: ReadonlySet<string>): boolean =>
  AssistantEntry.is(entry) &&
  (entry.model?.some(
    (message) =>
      message.role === "assistant" &&
      message.content.some((part) => part.type === "toolCall" && tools.has(part.name)),
  ) ??
    false);

/** The entry's match for `needle` (lowercase), or undefined. A user entry is searched without its time stamp. */
function matchOf(entry: EntryRecord, needle: string): HistoryMatch | undefined {
  const role = UserEntry.is(entry) ? "user" : AssistantEntry.is(entry) ? "assistant" : undefined;
  if (role === undefined) return undefined;
  const message = entry.model?.[0];
  const raw = messageText(message);
  const text = role === "user" ? parseStamp(raw).text : raw;
  const index = text.toLowerCase().indexOf(needle);
  if (index === -1) return undefined;
  const timestamp =
    message !== undefined && message.role !== "toolResult" ? message.timestamp : undefined;
  return {
    conversationId: entry.conversationId,
    entryId: entry.id,
    role,
    ...snippetOf(text, index, needle.length),
    ...(typeof timestamp === "number" && Number.isFinite(timestamp) ? { timestamp } : {}),
  };
}

/** One conversation's place in the scan: where its next page starts, and the turn read so far (newest first). */
type Scan = {
  readonly id: ConversationId;
  cursor: Cursor | undefined;
  turn: EntryRecord[];
};

export async function searchConversations(
  api: Pick<ToolExecutionApi, "commit">,
  term: string,
  context: Context,
  options: HistorySearchOptions,
): Promise<HistorySearchResult> {
  const needle = term.trim().toLowerCase();
  if (needle.length === 0) throw new Error("Search term must contain text");
  const { scope, maxMatches, maxEntriesScanned, skipToolCalls } = options;

  const order = await api.commit(async (tx) => {
    const mainId = (await tx.doc(Bots)).mainId;
    const ids = (await listVisible(tx, scope, { recordsOnly: true })).map(({ id }) => id);
    // Main MiPi first, then the newest-created conversations.
    return ids.sort((a, b) => (a === mainId ? -1 : b === mainId ? 1 : b - a));
  }, context);

  const found: HistoryMatch[] = [];
  /** Adds a whole turn's matches, unless it called a skipped tool. */
  const takeTurn = (turn: readonly EntryRecord[]) => {
    if (skipToolCalls !== undefined && turn.some((entry) => callsAny(entry, skipToolCalls))) return;
    for (const entry of turn) {
      const match = matchOf(entry, needle);
      if (match !== undefined) found.push(match);
    }
  };

  let active: Scan[] = order.map((id) => ({ id, cursor: undefined, turn: [] }));
  let scanned = 0;
  let scanLimitHit = false;
  rounds: while (active.length > 0) {
    const next: Scan[] = [];
    for (const scan of active) {
      // One match past the cap is enough to know there are more.
      if (found.length > maxMatches) break rounds;
      if (maxEntriesScanned !== undefined && scanned >= maxEntriesScanned) {
        scanLimitHit = true;
        break rounds;
      }
      const limit =
        maxEntriesScanned === undefined
          ? HISTORY_PAGE_SIZE
          : Math.min(HISTORY_PAGE_SIZE, maxEntriesScanned - scanned);
      const page = await api.commit(
        (tx) => tx.scanEntries({ conversationId: scan.id }, limit, scan.cursor),
        context,
      );
      scanned += page.items.length;
      for (const entry of page.items) {
        // A fork's scan includes its inherited history; count each entry once, in the conversation that wrote it.
        if (entry.conversationId !== scan.id) continue;
        // Entries are newest-first. Reaching the user entry completes one whole turn.
        scan.turn.push(entry);
        if (UserEntry.is(entry)) {
          takeTurn(scan.turn);
          scan.turn = [];
        }
      }
      if (page.next === undefined) {
        // The oldest turn may start before any user entry (a greeting): it is still a turn.
        takeTurn(scan.turn);
        scan.turn = [];
      } else {
        scan.cursor = page.next;
        next.push(scan);
      }
    }
    active = next;
  }

  const sorted = found.sort((a, b) => b.entryId - a.entryId);
  return {
    matches: sorted.slice(0, maxMatches),
    moreMatches: sorted.length > maxMatches,
    // Set only when the scan stopped with entries still unread.
    scanLimitHit,
  };
}
