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
import { parseStamp, type PlanSummary, userInputText } from "../protocol.ts";
import { activeAssignmentIds } from "./bot-messages.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import {
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Tx,
  UserEntry,
} from "./pi/durable.ts";
import { ResetEntry } from "./pi/shared.ts";

/** What core knows of the conversation, for a source to tell whether what it keeps still holds. */
export interface SummaryContext {
  /** The assignments the running turn answers, whoever sent them (`activeAssignmentIds`). */
  readonly activeAssignments: readonly string[];
  /** Whether the owner wrote in the conversation, or it was reset, after this entry. */
  readonly ownerMovedOnSince: (entry: number) => Promise<boolean>;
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

/** The owner's own message, by its stamp: never a reminder's, the relay's or another bot's. */
function isOwnersMessage(entry: EntryRecord, names: readonly string[]): boolean {
  if (!UserEntry.is(entry)) return false;
  const message = entry.model?.[0];
  if (message?.role !== "user") return false;
  const speaker = parseStamp(userInputText(message.content)).stamp?.speaker;
  return speaker !== undefined && names.includes(speaker);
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
  /** The names the owner's messages are stamped with (`ownerNames`). */
  readonly #owners: () => readonly string[];

  constructor(
    sources: readonly ConversationSummarySource[] = [],
    owners: () => readonly string[] = () => [],
  ) {
    const names = new Set<string>();
    for (const { name } of sources) {
      if (names.has(name)) throw new Error(`Conversation summary "${name}" is registered twice`);
      names.add(name);
    }
    this.#sources = sources;
    this.#owners = owners;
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
      activeAssignments: await activeAssignmentIds(tx, conversationId),
      ownerMovedOnSince: (after) =>
        anyEntrySince(
          tx,
          conversationId,
          after,
          (entry) => ResetEntry.is(entry) || isOwnersMessage(entry, this.#owners()),
        ),
    };
    for (const source of this.#sources) {
      const summary = await source.read(tx, conversationId, context);
      if (summary !== undefined) return summary;
    }
    return undefined;
  }
}
