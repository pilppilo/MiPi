import { imagePayloadSize } from "./pi/images.ts";
import { MAX_ACTIVE, MAX_IMAGE } from "../lib/chat-images.ts";
import type { Message } from "./pi/ai.ts";
import type { HarnessOptions } from "./pi/durable.ts";

type Models = Exclude<HarnessOptions["models"], () => unknown>;

function bytes(message: Message) {
  if (
    (message.role !== "user" && message.role !== "toolResult") ||
    typeof message.content === "string"
  )
    return 0;
  return message.content.reduce((n, p) => n + (p.type === "image" ? p.data.length : 0), 0);
}

/** Project only older, complete groups. Never omit attachments on the current turn. */
export function requestImages(messages: readonly Message[], budget = MAX_ACTIVE) {
  const newest = messages.findLastIndex((m) => m.role === "user");
  let left = budget;
  const result = [...messages];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const size = bytes(m);
    if (!size) continue;
    left -= size;
    if (left >= 0 || i >= newest) continue;
    if ((m.role === "user" || m.role === "toolResult") && typeof m.content !== "string") {
      const content = m.content.map((p) =>
        p.type === "image"
          ? { type: "text" as const, text: "[Earlier image omitted for size]" }
          : p,
      );
      result[i] = { ...m, content };
    }
  }
  return result;
}

// pi-ledger L23. A failed beforeRequest hook falls back to the original messages.
// Guard both dispatch methods, binding other calls to the real models instance (private fields).
const guarded = new WeakMap<Models, Models>();
export function guardImages(models: Models): Models {
  const existing = guarded.get(models);
  if (existing) return existing;
  function withBudget<M, T extends { onPayload?: (payload: unknown, model: M) => unknown }>(
    _model: M,
    messages: readonly Message[],
    options: T | undefined,
  ): T | undefined {
    const total = messages.reduce((n, m) => n + bytes(m), 0);
    if (total > MAX_ACTIVE) throw new Error("Image request exceeds the active budget.");
    if (!total) return options;
    // A 1M-token text context can be much larger than the image budget.
    // Count only binary parts and the wrappers providers add to those parts.
    const check = (body: unknown) => {
      const { dataBytes, envelopeBytes } = imagePayloadSize(body);
      if (dataBytes > MAX_ACTIVE || envelopeBytes > MAX_IMAGE)
        throw new Error("Provider image payload exceeds the image budget.");
    };
    return {
      ...options,
      onPayload: async (payload: unknown, model: M) => {
        const updated = await options?.onPayload?.(payload, model);
        check(updated === undefined ? payload : updated);
        return updated;
      },
    } as T;
  }
  const dispatch: Pick<Models, "stream" | "streamSimple"> = {
    stream(model, context, options) {
      return models.stream(model, context, withBudget(model, context.messages, options));
    },
    streamSimple(model, context, options) {
      return models.streamSimple(model, context, withBudget(model, context.messages, options));
    },
  };
  const proxy = new Proxy(models, {
    get(target, key) {
      if (key === "stream" || key === "streamSimple") return dispatch[key];
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  guarded.set(models, proxy);
  return proxy;
}
