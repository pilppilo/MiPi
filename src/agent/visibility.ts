/**
 * Conversation visibility (COD-211): which conversations count as the owner's own, for anything that looks across
 * them (history search, the memory pass). Today that is every ownerless conversation that isn't archived (COD-198): a
 * subagent's conversation belongs to the tool that made it, and an archived one, a chat from before bots included, is
 * out of sight until restored. Bots get a scope of their own later. Core code: callers never scan conversations and
 * filter themselves.
 *
 * `recordsOnly` is for planners that look often (the memory pass's wake): the answer comes from the conversation
 * records alone, never from a conversation's documents, so a look stays a short scan however many conversations there
 * are. Archive keeps that true: archived conversations are read from the session's index (`app.bots`), never from a
 * conversation's own meta.
 */
import type { ConversationRecord, Cursor, Tx } from "./pi/durable.ts";
import { archivedIn } from "./archive.ts";
import { Bots, type BotsState } from "./conversations.ts";

/**
 * Whose conversations. `owner`: the owner's own (ownerless, not archived): MiPi, purpose bots, cobots and side chats.
 * `owner-all`: the same with the archived ones too, for the owner's own search from the web app (MIPI-132), where an
 * archived chat opens read-only. Neither ever holds a subagent's conversation. Bots add theirs later.
 */
export type VisibilityScope = { readonly kind: "owner" } | { readonly kind: "owner-all" };

export const OWNER_SCOPE: VisibilityScope = { kind: "owner" };
export const OWNER_ALL_SCOPE: VisibilityScope = { kind: "owner-all" };

export interface VisibleOptions {
  /** Decide from conversation records (and session documents) only, reading no conversation's documents. */
  readonly recordsOnly?: boolean;
}

/** The scan's page size when the caller doesn't page itself. */
const PAGE = 100;

function visible(
  record: ConversationRecord,
  scope: VisibilityScope,
  bots: Readonly<BotsState>,
): boolean {
  switch (scope.kind) {
    case "owner":
      // An archived conversation (COD-198), a chat from before bots included, is out of sight: from the session's
      // archive index, so `recordsOnly` holds.
      return record.owner === undefined && !archivedIn(bots, record.id);
    case "owner-all":
      return record.owner === undefined;
    default: {
      const _: never = scope;
      throw new Error("Unknown visibility scope");
    }
  }
}

/**
 * One page of the conversations visible in `scope`, for a caller that reads each page in a commit of its own (history
 * search), so a scan never holds the commit line for long. A page may hold fewer than `limit`, or none, with more to
 * come: go on while `next` is set.
 */
export async function visiblePage(
  tx: Tx,
  scope: VisibilityScope,
  limit: number,
  cursor: Cursor | undefined,
  // Every answer is from the records today; the option is the caller's promise to keep it so (see above).
  _options: VisibleOptions = {},
): Promise<{ readonly items: readonly ConversationRecord[]; readonly next?: Cursor }> {
  const bots = await tx.doc(Bots);
  const page = await tx.scanConversations({}, limit, cursor);
  const items = page.items.filter((record) => visible(record, scope, bots));
  return page.next === undefined ? { items } : { items, next: page.next };
}

/** Every conversation visible in `scope`, in one commit. */
export async function listVisible(
  tx: Tx,
  scope: VisibilityScope,
  options: VisibleOptions = {},
): Promise<ConversationRecord[]> {
  const found: ConversationRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await visiblePage(tx, scope, PAGE, cursor, options);
    found.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return found;
}
