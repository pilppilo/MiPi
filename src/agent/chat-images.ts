import { FULL, imageBytes } from "./admission.ts";
import {
  type Attachment,
  cleanRaster,
  decodedLength,
  MAX_ACTIVE,
  MAX_FILES,
  MAX_IMAGE,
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

type Tx = Parameters<typeof configure>[0];

/** Thrown when too many image groups are already waiting: contention, not a bad image. */
export class ImageUploadsBusy extends Error {
  constructor() {
    super("Too many image uploads. Try again shortly.");
    this.name = "ImageUploadsBusy";
  }
}

export class ChatImages {
  readonly #processor: ReturnType<typeof createCloudflarePiImages>;
  constructor(processor = createCloudflarePiImages()) {
    this.#processor = processor;
  }
  readonly #queue = new KeyedSerialQueue<number>();
  #waiting = 0;
  fit(files: readonly Attachment[], limits: ReturnType<typeof fitLimits>) {
    return this.#fit(files, limits, false, MAX_UPLOAD);
  }

  fitTool(files: readonly { readonly data: string }[], limits: ReturnType<typeof fitLimits>) {
    return this.#fit(files, limits, true, 3 * MAX_IMAGE);
  }

  async #fit(
    files: readonly { readonly data: string; readonly mimeType?: string }[],
    limits: ReturnType<typeof fitLimits>,
    sniff: boolean,
    maxUpload: number,
  ) {
    if (this.#waiting >= 3) throw new ImageUploadsBusy();
    if (
      !files.length ||
      files.length > MAX_FILES ||
      files.reduce((n, f) => n + decodedLength(f.data), 0) > maxUpload
    )
      throw new Error("Send up to four images totaling at most 2 MiB.");
    this.#waiting++;
    try {
      return await this.#queue.run(0, async () => {
        const parts: ImageContent[] = [];
        let total = 0;
        const inspect = (file: (typeof files)[number]) => {
          const bytes = fromBase64(file.data);
          if (!bytes) throw new Error("Invalid image data.");
          const { mimeType } = raster(bytes);
          if (!sniff && mimeType !== file.mimeType)
            throw new Error("Image type does not match its bytes.");
          return { bytes, mimeType };
        };
        // Validate the whole external group before the first decode. Uploads retain one decoded input at a time.
        const inputs: (ReturnType<typeof inspect> | undefined)[] | undefined = sniff
          ? files.map(inspect)
          : undefined;
        for (const [index, file] of files.entries()) {
          const { bytes, mimeType: inputMime } = inputs?.[index] ?? inspect(file);
          // Drop each decoded input once it is used, so only the image being fitted stays held.
          if (inputs) inputs[index] = undefined;
          const result = await fitImage(bytes, inputMime, limits, this.#processor);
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
          // fitImage decodes even unchanged images. Never persist a damaged splice,
          // a second orientation change, or another unverified transcoding.
          const verified = await fitImage(clean, mimeType, limits, this.#processor);
          if (verified.kind !== "fitted" || verified.image.mimeType !== mimeType)
            throw new Error("Cannot verify the cleaned image.");
          const data = verified.image.data;
          const decoded = atob(data);
          if (
            decoded.length !== clean.length ||
            clean.some((byte, index) => byte !== decoded.charCodeAt(index))
          )
            throw new Error("Image changed during verification.");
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
    // Entry subpaths can write a bare image string. Streamed pi.live content can
    // stay a delta, so a folded frame retains its projected entry splices.
    if (op[1][0] === "entries" && op[1].length > 1)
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
