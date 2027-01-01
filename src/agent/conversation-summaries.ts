/**
 * What an extension says of a conversation in a few lines, for the owner to see from outside it (MIPI-174): the steps a
 * bot is working through. A door watches only the conversation it shows, and only Pi Durable's own documents there, so
 * core reads this for the bots at work and the chats that are open, and sends it with the list of who works on what
 * (`worker-status.ts`). There is no second pipe, and no bot's transcript is watched for it.
 *
 * The extension keeps the document and says when it no longer holds; core only gives it what it needs to tell.
 *
 * Core code: it names no extension.
 */
import type { PlanSummary } from "../protocol.ts";
import { workGoesOn } from "./chat-work.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import {
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Tx,
} from "./pi/durable.ts";
import { ResetEntry } from "./pi/shared.ts";

/** What core knows of the conversation, for a source to tell whether what it keeps still holds. */
export interface SummaryContext {
  /** Whether any of these pieces of work of the conversation goes on (`workGoesOn`). What was kept for others is over. */
  readonly goesOn: (work: readonly number[]) => Promise<boolean>;
  /** Whether the conversation was plainly reset after this entry (`plainResetSince`). */
  readonly resetSince: (entry: number) => Promise<boolean>;
}

export interface ConversationSummaryState {
  readonly plan: PlanSummary;
  /** The assignments it is for: a parent is shown it only on a row for one of them. None: the chat's own. */
  readonly assignmentIds?: readonly string[];
}

/** What an extension registers (`MipiExtension.conversationSummary`), shaped like the doors' `PendingSource`. */
export interface ConversationSummarySource {
  readonly name: string;
  /** The conversation documents it is read from: it is read again after a commit that changes one. */
  readonly docKinds: readonly string[];
  /** Undefined: nothing to show. Reads only. */
  read(
    tx: Tx,
    conversationId: ConversationId,
    context: SummaryContext,
  ): Promise<ConversationSummaryState | undefined>;
}

/** Whether an entry after `after` is one `matches` picks. */
async function anyEntrySince(
  tx: Tx,
  conversationId: ConversationId,
  after: number,
  matches: (entry: EntryRecord) => boolean,
): Promise<boolean> {
  const query = { conversationId, minEntryId: (after + 1) as EntryId, order: "ascending" as const };
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, RAW_ENTRY_BATCH, cursor);
    if (page.items.some(matches)) return true;
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}

/**
 * Whether the conversation was plainly reset after this entry. A plain reset starts a fresh context and clears what the
 * chat is held to have read (`untrusted.ts`, `egress-lock.ts`), so nothing from before it may go back to the model.
 */
export const plainResetSince = (
  tx: Tx,
  conversationId: ConversationId,
  entry: number,
): Promise<boolean> =>
  anyEntrySince(
    tx,
    conversationId,
    entry,
    (later) => ResetEntry.is(later) && later.model === undefined,
  );

/** The summaries the extensions in use register. */
export class ConversationSummaries {
  readonly docKinds: ReadonlySet<string>;
  readonly #sources: readonly ConversationSummarySource[];

  constructor(sources: readonly ConversationSummarySource[] = []) {
    const names = new Set<string>();
    for (const { name } of sources) {
      if (names.has(name)) throw new Error(`Conversation summary "${name}" is registered twice`);
      names.add(name);
    }
    this.#sources = sources;
    this.docKinds = new Set(sources.flatMap(({ docKinds }) => docKinds));
  }

  get empty(): boolean {
    return this.#sources.length === 0;
  }

  /** The first source's that has one, in the extensions' order. */
  async read(
    tx: Tx,
    conversationId: ConversationId,
  ): Promise<ConversationSummaryState | undefined> {
    if (this.empty) return undefined;
    const context: SummaryContext = {
      goesOn: (work) => workGoesOn(tx, conversationId, work),
      resetSince: (after) => plainResetSince(tx, conversationId, after),
    };
    for (const source of this.#sources) {
      const summary = await source.read(tx, conversationId, context);
      if (summary !== undefined) return summary;
    }
    return undefined;
  }
}
