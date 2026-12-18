/**
 * Whether the owner put an end to what a conversation was doing (MIPI-153 Milestone 4): a Stop, an archive or a reset.
 * Something the owner allowed for a while takes a mark when it asks (`haltMark`), and no longer counts once the
 * conversation was halted after it (`haltedSince`).
 *
 * A Stop and an archive are counted in the same commit that records them, so a restart can't lose one and nothing that
 * starts after it can miss it. A reset is read off the transcript, of any kind: a handoff too.
 *
 * Core code: it names no tool, door or extension.
 */
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  type EntryId,
  type Tx,
} from "./pi/durable.ts";
import { ResetEntry } from "./pi/shared.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";

export const Halts = defineDoc<{ count: number }>({
  kind: "app.halts",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ count: 0 }),
  checkpointWhen: () => true,
});

/** A point in a conversation: its Stops and archives so far, and its newest entry. */
export type HaltMark = { readonly count: number; readonly entry: number };

/** Counts a Stop or an archive, in the commit that makes it. */
export async function noteHalt(tx: Tx, conversationId: ConversationId): Promise<void> {
  (await tx.doc(Halts, conversationId)).count += 1;
}

export async function haltMark(tx: Tx, conversationId: ConversationId): Promise<HaltMark> {
  const { count } = await tx.doc(Halts, conversationId);
  const newest = await tx.scanEntries({ conversationId, order: "descending" }, 1);
  return { count, entry: Number(newest.items[0]?.id ?? 0) };
}

export async function haltedSince(
  tx: Tx,
  conversationId: ConversationId,
  mark: HaltMark,
): Promise<boolean> {
  if ((await tx.doc(Halts, conversationId)).count !== mark.count) return true;
  const query = {
    conversationId,
    minEntryId: (mark.entry + 1) as EntryId,
    order: "ascending" as const,
  };
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, RAW_ENTRY_BATCH, cursor);
    if (page.items.some((entry) => ResetEntry.is(entry))) return true;
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}
