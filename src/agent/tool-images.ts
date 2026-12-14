// Only light imports here: connectors build a ToolImages, and the web client reaches connectors through plug code.
import { checkActive, imageBytes, ImageUploadsBusy } from "./admission.ts";
import type { ChatImages } from "./chat-images.ts";
import type { Context } from "./pi/context.ts";
import type { ConversationId, TaskId, ToolExecutionApi, Tx } from "./pi/durable.ts";
import type { fitLimits, ImageContent } from "./pi/images.ts";
import { MAX_IMAGE } from "../lib/chat-images.ts";

export { TOOL_IMAGE_NOTICE } from "../lib/chat-images.ts";
const MAX_COUNT = 2;
export type RawToolImage = { readonly data: unknown };
type ToolModel = Parameters<typeof fitLimits>[0] & { readonly input: readonly string[] };
type ImageRequest = {
  readonly conversationId: ConversationId;
  readonly model: ToolModel | undefined;
  readonly images: readonly RawToolImage[];
  readonly maxCount?: number;
  readonly maxFittedBase64Bytes?: number;
};
const notes = {
  "text-only-model": "Images were left out because this model cannot read them.",
  disabled: "Tool images are disabled in this environment.",
  "count-limit": "Images were left out because a tool result can include at most two images.",
  invalid:
    "Images were left out because they could not be prepared. Use valid static raster images.",
  busy: "Images were left out because too many images are being prepared. Try again shortly.",
  "fitted-limit": "Images were left out because the fitted result exceeded the tool image limit.",
  "active-limit": "Images were left out because this conversation has insufficient image capacity.",
} as const;
function omitted(reason: keyof typeof notes) {
  return { kind: "omitted" as const, reason, note: notes[reason] };
}

type Reservation = { readonly conversationId: ConversationId; readonly bytes: number };
type Provenance = {
  readonly reservation: Reservation;
  readonly count: number;
  readonly index: number;
};

export class ToolImages {
  readonly #fitter: ChatImages | undefined;
  readonly #reservations = new Map<TaskId, Reservation>();
  readonly #verified = new WeakMap<ImageContent, Provenance>();

  constructor(fitter?: ChatImages) {
    this.#fitter = fitter;
  }

  async prepare(
    request: ImageRequest,
    api: Pick<ToolExecutionApi, "taskId" | "conversationId" | "commit">,
    context: Context,
  ) {
    const { model, images, conversationId } = request;
    if (!model?.input.includes("image")) return omitted("text-only-model");
    if (!this.#fitter) return omitted("disabled");
    const count = Math.min(request.maxCount ?? MAX_COUNT, MAX_COUNT);
    if (!Number.isFinite(count) || images.length > count) return omitted("count-limit");
    const limit = Math.min(request.maxFittedBase64Bytes ?? MAX_IMAGE, MAX_IMAGE);
    if (!Number.isFinite(limit) || limit < 1) return omitted("fitted-limit");
    if (!images.length || conversationId !== api.conversationId) return omitted("invalid");
    const files = [];
    for (const { data } of images) {
      if (typeof data !== "string") return omitted("invalid");
      files.push({ data });
    }
    let fitted: ImageContent[];
    try {
      fitted = await this.#fitter.fitTool(files, model);
    } catch (error) {
      return omitted(error instanceof ImageUploadsBusy ? "busy" : "invalid");
    }
    const bytes = imageBytes(fitted);
    if (bytes > limit) return omitted("fitted-limit");
    const { taskId } = api;
    const reservation = { conversationId, bytes };
    try {
      await api.commit(async (tx) => {
        if (this.#reservations.has(taskId) || (await tx.task(taskId))?.state.status !== "running")
          throw new Error("Tool image admission is no longer available.");
        await this.checkActive(tx, conversationId, bytes);
        this.#reservations.set(taskId, reservation);
      }, context);
    } catch {
      if (this.#reservations.get(taskId) === reservation) this.release(taskId);
      return omitted("active-limit");
    }
    fitted.forEach((part, index) => {
      this.#verified.set(Object.freeze(part), { reservation, count: fitted.length, index });
    });
    return { kind: "ok" as const, images: fitted };
  }

  async checkActive(tx: Tx, conversationId: ConversationId, added: number): Promise<void> {
    let used = added;
    for (const [taskId, reservation] of this.#reservations) {
      const status = (await tx.task(taskId))?.state.status;
      // pi-ledger L24. Pi commits the tool entry and task settlement on the same line.
      if (status !== "running") this.release(taskId);
      else if (reservation.conversationId === conversationId) used += reservation.bytes;
    }
    await checkActive(tx, conversationId, used);
  }

  accepts(taskId: TaskId, parts: readonly ImageContent[]): boolean {
    const reservation = this.#reservations.get(taskId);
    return (
      reservation !== undefined &&
      parts.length <= MAX_COUNT &&
      imageBytes(parts) === reservation.bytes &&
      reservation.bytes <= MAX_IMAGE &&
      parts.every((part, index) => {
        const stamp = this.#verified.get(part);
        return (
          stamp?.reservation === reservation &&
          stamp.count === parts.length &&
          stamp.index === index
        );
      })
    );
  }

  release(taskId: TaskId): void {
    this.#reservations.delete(taskId);
  }
}
