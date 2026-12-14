import {
  type Conversation,
  type ConversationId,
  type configure,
  type Tx,
  InboxDoc,
} from "./pi/durable.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import { MAX_ACTIVE } from "../lib/chat-images.ts";
export const FULL = "Start a new chat or reset this chat. Compaction keeps recent images.";

export function imageBytes(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  const record = value as Record<string, unknown>;
  if (
    record.type === "image" &&
    typeof record.data === "string" &&
    typeof record.mimeType === "string"
  )
    return record.data.length;
  let bytes = 0;
  for (const child of Object.values(record)) bytes += imageBytes(child);
  return bytes;
}

export function checkInbox(doc: unknown) {
  if (imageBytes(doc) > MAX_ACTIVE) throw new Error(FULL);
  if (new TextEncoder().encode(JSON.stringify(doc)).length > 6 * 1024 * 1024)
    throw new Error("Queue is full. Wait for the current answer.");
}

/** The inbox is a live transaction draft. A refusal aborts the admission and every related write. */
export async function admitChecked(
  conversation: Pick<Conversation, "id" | "admit">,
  tx: Tx,
  draft: Parameters<Conversation["admit"]>[1],
) {
  const inbox = await tx.doc(InboxDoc, conversation.id);
  const id = await conversation.admit(tx, draft);
  checkInbox(inbox);
  return id;
}

/** Thrown when too many image groups are already waiting: contention, not a bad image. */
export class ImageUploadsBusy extends Error {
  constructor() {
    super("Too many image uploads. Try again shortly.");
    this.name = "ImageUploadsBusy";
  }
}

// Admission runs on the session line. Count existing queued inputs and the proposed group
// once, then commit the group in that same transaction, leaving no asynchronous reservation.
export async function checkActive(
  tx: Parameters<typeof configure>[0],
  id: ConversationId,
  added: number,
) {
  const head = (await tx.latestHeadMarker(id))?.head;
  let total = added + imageBytes(await tx.doc(InboxDoc, id));
  if (total > MAX_ACTIVE) throw new Error(FULL);
  let cursor;
  do {
    const page = await tx.scanEntries(
      { conversationId: id, ...(head === undefined ? {} : { minEntryId: head }) },
      RAW_ENTRY_BATCH,
      cursor,
    );
    for (const entry of page.items) {
      total += imageBytes(entry.model);
      if (total > MAX_ACTIVE) throw new Error(FULL);
    }
    cursor = page.next;
  } while (cursor !== undefined);
}
