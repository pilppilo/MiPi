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
import { dropHeld } from "./held-doc.ts";

type HaltsState = {
  /** Stops and archives so far. */
  count: number;
  /** The newest entry read for a reset, so each is read once however many marks and calls there are. */
  scannedTo?: number;
  /** The newest reset read. */
  resetAt?: number;
};

export const Halts = defineDoc<HaltsState>({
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

/** Counts a Stop or an archive, in the commit that makes it. What waited for the owner's yes there goes with it. */
export async function noteHalt(tx: Tx, conversationId: ConversationId): Promise<void> {
  await dropHeld(tx, conversationId);
  (await tx.doc(Halts, conversationId)).count += 1;
}

/** Reads the entries after `from` for a reset. Writes only when there were any. */
async function advance(
  tx: Tx,
  conversationId: ConversationId,
  doc: HaltsState,
  from: number,
): Promise<void> {
  const query = { conversationId, minEntryId: (from + 1) as EntryId, order: "ascending" as const };
  let { resetAt } = doc;
  let scannedTo = from;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, RAW_ENTRY_BATCH, cursor);
    for (const entry of page.items) {
      scannedTo = Number(entry.id);
      if (ResetEntry.is(entry)) resetAt = scannedTo;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  if (scannedTo === from) return;
  doc.scannedTo = scannedTo;
  if (resetAt !== undefined) doc.resetAt = resetAt;
}

export async function haltMark(tx: Tx, conversationId: ConversationId): Promise<HaltMark> {
  const doc = await tx.doc(Halts, conversationId);
  if (doc.scannedTo === undefined) {
    // The first mark: no reset before it matters, so the chat's history isn't read.
    const newest = await tx.scanEntries({ conversationId, order: "descending" }, 1);
    doc.scannedTo = Number(newest.items[0]?.id ?? 0);
  } else {
    // Read, not skipped: an earlier mark may still need a reset in between.
    await advance(tx, conversationId, doc, doc.scannedTo);
  }
  return { count: doc.count, entry: doc.scannedTo };
}

export async function haltedSince(
  tx: Tx,
  conversationId: ConversationId,
  mark: HaltMark,
): Promise<boolean> {
  const doc = await tx.doc(Halts, conversationId);
  if (doc.count !== mark.count) return true;
  await advance(tx, conversationId, doc, doc.scannedTo ?? mark.entry);
  return (doc.resetAt ?? 0) > mark.entry;
}
