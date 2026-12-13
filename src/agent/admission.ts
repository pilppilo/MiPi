import { type Conversation, type Tx, InboxDoc } from "./pi/durable.ts";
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
