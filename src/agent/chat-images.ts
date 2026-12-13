import {
  type Attachment,
  cleanRaster,
  decodedLength,
  MAX_ACTIVE,
  MAX_FILES,
  MAX_UPLOAD,
  raster,
} from "../lib/chat-images.ts";
import { fromBase64 } from "../lib/vault-key.ts";
import { KeyedSerialQueue } from "../lib/serial.ts";
import {
  createCloudflarePiImages,
  fitImage,
  type ImageContent,
  type fitLimits,
} from "./pi/images.ts";
import { type ConversationId, type configure, InboxDoc } from "./pi/durable.ts";
import type { ConversationView, Op, JsonValue } from "./pi/shared.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";

export const FULL = "Start a new chat or reset this chat. Compaction keeps recent images.";
type Tx = Parameters<typeof configure>[0];

export class ChatImages {
  readonly #processor = createCloudflarePiImages();
  readonly #queue = new KeyedSerialQueue<number>();
  #waiting = 0;
  async fit(files: readonly Attachment[], limits: ReturnType<typeof fitLimits>) {
    if (this.#waiting >= 3) throw new Error("Too many image uploads. Try again shortly.");
    if (
      !files.length ||
      files.length > MAX_FILES ||
      files.reduce((n, f) => n + decodedLength(f.data), 0) > MAX_UPLOAD
    )
      throw new Error("Send up to four images totaling at most 2 MiB.");
    this.#waiting++;
    try {
      return await this.#queue.run(0, async () => {
        const parts: ImageContent[] = [];
        let total = 0;
        for (const file of files) {
          const bytes = fromBase64(file.data);
          if (!bytes || raster(bytes).mimeType !== file.mimeType)
            throw new Error("Image type does not match its bytes.");
          const result = await fitImage(bytes, file.mimeType, limits, this.#processor);
          if (result.kind === "omitted") throw new Error("Could not prepare this image.");
          const fitted = fromBase64(result.image.data);
          if (!fitted) throw new Error("Invalid fitted image.");
          const clean = cleanRaster(fitted, result.image.mimeType);
          const { width, height, mimeType } = raster(clean);
          if (
            width > limits.maxWidth ||
            height > limits.maxHeight ||
            mimeType !== result.image.mimeType
          )
            throw new Error("Invalid fitted dimensions.");
          const chunks: string[] = [];
          for (let i = 0; i < clean.length; i += 8192)
            chunks.push(String.fromCharCode(...clean.subarray(i, i + 8192)));
          const data = btoa(chunks.join(""));
          total += data.length;
          if (data.length > limits.maxBytes || total > MAX_ACTIVE)
            throw new Error("Fitted images are too large. Remove an image and retry.");
          parts.push({ type: "image", mimeType, data });
        }
        return parts;
      });
    } finally {
      this.#waiting--;
    }
  }
}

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

// Admission runs on the session line. Count existing queued inputs and the proposed group
// once, then commit the group in that same transaction, leaving no asynchronous reservation.
export async function checkActive(tx: Tx, id: ConversationId, added: number) {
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

export function checkInbox(doc: unknown) {
  if (imageBytes(doc) > MAX_ACTIVE) throw new Error(FULL);
  if (new TextEncoder().encode(JSON.stringify(doc)).length > 6 * 1024 * 1024)
    throw new Error("Queue is full. Wait for the current answer.");
}

/** Project a separate display tree, leaving immutable Pi records intact. */
export function display<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(display) as T;
  const record = value as Record<string, unknown>;
  if (
    record.type === "image" &&
    typeof record.mimeType === "string" &&
    typeof record.data === "string"
  )
    return { ...value, data: "" };
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, display(v)])) as T;
}
export function displayOps(ops: readonly Op[], view: ConversationView): Op[] {
  const result: Op[] = [];
  let inbox = false;
  for (const op of ops) {
    if (op[0] === "r" || op[1].length === 0 || (op[1][0] === "docs" && op[1].length === 1))
      return [["r", display(view) as unknown as JsonValue]];
    if (op[1][0] === "docs" && op[1][1] === "pi.inbox") {
      inbox = true;
      continue;
    }
    if (op[1].includes("data") || op[1].includes("content"))
      return [["r", display(view) as unknown as JsonValue]];
    result.push(display(op));
  }
  if (inbox) {
    const path = ["docs", "pi.inbox"] as const;
    const doc = view.docs["pi.inbox"];
    result.push(doc === undefined ? ["d", path] : ["s", path, display(doc) as JsonValue]);
  }
  return result;
}
