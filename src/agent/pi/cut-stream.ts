/**
 * A model response that can be cut short (MIPI-157 PR 5a-2). Pi Durable has no pause: it reads a waiting message only
 * after a tool round or a final answer, and an abort ends the run and everything it owes. So a response is cut by ending
 * it as if the model had made one tool call: Pi Durable runs its ordinary tool round and reads the message there, in the
 * same run. Why and when is `src/agent/pauses.ts`; this is only the stream.
 */
// pi-ledger L27: a made-up tool call to reach the next boundary.
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  lazyStream,
  type Model,
} from "@earendil-works/pi-ai";

export interface StreamCut {
  /** The name of the made-up call, which its id starts with. No tool has it. */
  readonly callName: string;
  /** Whether a message waits already: then nothing is sent to the provider at all. */
  readonly waiting: () => Promise<boolean>;
  /** Whether the answer goes somewhere besides the chat: then it is never cut once its text has begun. */
  readonly whole: () => Promise<boolean>;
  /** Called with what cuts the response, once it can be cut; `undefined` when it no longer can. */
  readonly listen: (cut: (() => void) | undefined) => void;
}

const startedToolCall = (message: AssistantMessage | undefined): boolean =>
  message?.content.some(({ type }) => type === "toolCall") === true;

const startedText = (message: AssistantMessage | undefined): boolean =>
  message?.content.some((part) => part.type === "text" && part.text.trim().length > 0) === true;

/**
 * The response as cut: its text so far and the made-up call. Partial thinking is left out, and so are text signatures:
 * a provider can refuse either one back incomplete.
 */
function cutMessage(
  model: Model<Api>,
  partial: AssistantMessage | undefined,
  callName: string,
): AssistantMessage {
  const text = (partial?.content ?? []).flatMap((part) =>
    part.type === "text" && part.text.trim().length > 0
      ? [{ type: "text" as const, text: part.text }]
      : [],
  );
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    role: "assistant",
    api: partial?.api ?? model.api,
    provider: partial?.provider ?? model.provider,
    model: partial?.model ?? model.id,
    usage:
      partial === undefined
        ? { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } }
        : structuredClone(partial.usage),
    timestamp: partial?.timestamp ?? Date.now(),
    stopReason: "toolUse",
    content: [
      ...text,
      { type: "toolCall", id: `${callName}_${crypto.randomUUID()}`, name: callName, arguments: {} },
    ],
  };
}

/**
 * Streams `start`'s response, which `cut` can end early while the model thinks or writes. Never once a tool call has
 * begun, or the text of an answer that must stay whole: that response runs its course, and the message is read after
 * it. A response that had ended already, or was aborted, is left as it is.
 */
export function cuttableStream(
  model: Model<Api>,
  signal: AbortSignal | undefined,
  start: (signal: AbortSignal) => AsyncIterable<AssistantMessageEvent>,
  cut: StreamCut,
) {
  return lazyStream(
    model,
    async () =>
      (async function* (): AsyncGenerator<AssistantMessageEvent> {
        const request = new AbortController();
        const asked = Promise.withResolvers<"cut">();
        const ended = (partial?: AssistantMessage): AssistantMessageEvent => ({
          type: "done",
          reason: "toolUse",
          message: cutMessage(model, partial, cut.callName),
        });
        try {
          // Listening before looking: a message stored in between is caught by one or the other.
          let heard = false;
          cut.listen(() => {
            heard = true;
            asked.resolve("cut");
          });
          const [waiting, whole] = await Promise.all([cut.waiting(), cut.whole()]);
          const mustFinish = (message: AssistantMessage | undefined) =>
            startedToolCall(message) || (whole && startedText(message));
          if ((waiting || heard) && signal?.aborted !== true) {
            yield ended();
            return;
          }
          const events = start(
            signal === undefined ? request.signal : AbortSignal.any([signal, request.signal]),
          )[Symbol.asyncIterator]();
          let partial: AssistantMessage | undefined;
          let cuttable = true;
          for (;;) {
            const next = events.next();
            // The event first: a response that ended in the same moment stands.
            const first = cuttable ? await Promise.race([next, asked.promise]) : await next;
            if (first === "cut") {
              // The provider goes on filling in the same message, so it may be ahead of the events read here.
              if (mustFinish(partial) || signal?.aborted === true) {
                cuttable = false;
                cut.listen(undefined);
              } else {
                // Made before the request ends, which may change the message.
                const event = ended(partial);
                void next.catch(() => undefined);
                request.abort();
                yield event;
                return;
              }
            }
            const { done, value } = await next;
            if (done === true) return;
            if (value.type === "done" || value.type === "error") {
              // It ended: nothing may follow, though the provider's iterator is still winding down.
              cut.listen(undefined);
              yield value;
              return;
            }
            partial = value.partial;
            if (cuttable && mustFinish(partial)) {
              cuttable = false;
              cut.listen(undefined);
            }
            yield value;
          }
        } finally {
          cut.listen(undefined);
        }
      })(),
    undefined,
    signal,
  );
}
