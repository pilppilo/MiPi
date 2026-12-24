/**
 * Reading a message quickly (MIPI-157 PR 5a-2). A message that steers a run (the owner's from any door, or a parent's
 * steer of a worker) is read by Pi Durable only between tool rounds, so one sent while the model thinks or writes would
 * wait for the whole answer. Core cuts the response short instead and ends it as a made-up tool call (`cut-stream.ts`):
 * the run goes on, and its next step reads the message. Core code: it names no door.
 *
 * In the chat, what was written stays where it is, and the model goes on from there: the message that cut it says so to
 * the model (`CUT_NOTE`), the one place that knows. An answer that leaves the chat (a parent's, Telegram's, the relay's)
 * is only the run's last message, so its text is never cut: once it has begun it is finished, and the message is read
 * right after it. While the model only thinks there is no text to lose, so that is cut for everyone.
 *
 * Nothing is aborted, so nothing has to be handed over: every input of the run keeps its submission. Nothing is stored
 * either: the
 * message in `pi.inbox` is the only record, so a restart, a retry or a slow start is covered by looking there when a
 * response starts.
 *
 * The made-up call never reaches a provider (`withoutPauses`), is never offered as a tool, and is never shown.
 */
import {
  type CommitPublication,
  defineExtension,
  GenerationTask,
  type HarnessOptions,
  hook,
  type HookApi,
  InboxDoc,
  ProviderDoc,
  ToolTask,
} from "./pi/durable.ts";
import type { Message } from "./pi/ai.ts";
import { cuttableStream } from "./pi/cut-stream.ts";
import { noteKind } from "./stop-notes.ts";
import { isPauseCall, PAUSE_CALL } from "../protocol.ts";

type Models = Exclude<HarnessOptions["models"], () => unknown>;

/** What the made-up call's result says: only a compaction's summary request ever reads it. */
export const PAUSE_RESULT = "The answer stopped here to read a new message.";

/**
 * What the model reads at the end of the message that cut its answer. Without it, the half answer looks like one it
 * finished. On the message, not on the model's own words (it would take them up as its own), and after the text, since
 * a message begins with its stamp. The same words every time, for the prompt cache.
 */
export const CUT_NOTE =
  "[This message cut off the reply you were writing above. What you had written is still on screen. Deal with this " +
  "message first. Then, in the same reply, go on from exactly where you stopped, without repeating any of it, unless " +
  "this message changes or ends that reply.]";

const withCutNote = (message: Extract<Message, { role: "user" }>): Message => ({
  ...message,
  content:
    typeof message.content === "string"
      ? `${message.content}\n\n${CUT_NOTE}`
      : [...message.content, { type: "text", text: CUT_NOTE }],
});

/** Whether a message is a response cut short to read a new message. The made-up call is always its only one. */
export const isPause = (message: Message | undefined): boolean =>
  message?.role === "assistant" &&
  message.content.some((part) => part.type === "toolCall" && isPauseCall(part.id));

/** Whether a message is the made-up call's result. */
export const isPauseResult = (message: Message | undefined): boolean =>
  message?.role === "toolResult" && isPauseCall(message.toolCallId);

/**
 * The messages as a provider gets them: a cut response is what the model said, as plain text, without the made-up call
 * and its result. Some providers refuse a call they didn't make (Gemini wants its signature on it, others its tool in
 * the request). The text stays, since the owner may have written about it ("shorter"), and the message right after it
 * says that it was cut (`CUT_NOTE`). The same bytes every time, for the prompt cache.
 *
 * A cut response that no message follows is left out, now and in every later request: the message it stopped for was
 * taken back, so the model answered again from the start. So is one without any text.
 *
 * A note of MiPi's own never cut an answer, though a boundary places it before the message that did, so it never says
 * so (MIPI-196). The owner's Stop ends the cut response, whose text stays as after any Stop; a note of cancelled work
 * ends it and takes its text away; any other note is passed over.
 */
export function withoutPauses(messages: readonly Message[]): readonly Message[] {
  if (!messages.some((message) => isPause(message) || isPauseResult(message))) return messages;
  const shown: Message[] = [];
  /** Where the cut response is that no message has followed yet. */
  let open: number | undefined;
  const leaveOut = () => {
    if (open !== undefined) shown.splice(open, 1);
    open = undefined;
  };
  for (const message of messages) {
    if (isPauseResult(message)) continue;
    if (message.role === "assistant" && isPause(message)) {
      const content = message.content.filter((part) => part.type === "text");
      leaveOut();
      if (content.length === 0) continue;
      open = shown.push({ ...message, content, stopReason: "stop" }) - 1;
    } else if (message.role === "user" && open !== undefined) {
      const note = noteKind(message);
      switch (note) {
        case undefined:
          shown.push(withCutNote(message));
          open = undefined;
          break;
        case "stopped":
          shown.push(message);
          open = undefined;
          break;
        case "cancelled":
          leaveOut();
          shown.push(message);
          break;
        case "other":
          shown.push(message);
          break;
        default: {
          const _: never = note;
          throw new Error(`Unknown note: ${String(_)}`);
        }
      }
    } else {
      if (message.role !== "system") leaveOut();
      shown.push(message);
    }
  }
  leaveOut();
  return shown;
}

type Inbox = { readonly items: readonly { readonly mode: string }[] };

/** Whether a message waits that steers the run. A follow-up (the relay's, a reminder's, new bot work) waits its turn. */
const steers = (inbox: Inbox | undefined): boolean =>
  inbox?.items.some(({ mode }) => mode === "steer") === true;

/** The agent's running responses, by conversation, and how a waiting message cuts one. One per composition. */
export class Pauses {
  /** Responses that can be cut now. A conversation has one at a time. */
  readonly #running = new Map<number, () => void>();
  /**
   * The conversation each provider session is about to answer in: set as the request is prepared and taken as it starts,
   * so only an answer is ever cut. Compaction and side calls use the same session, and don't come through here.
   */
  readonly #next = new Map<
    string,
    { id: number; waiting: () => Promise<boolean>; whole: () => Promise<boolean> }
  >();
  readonly #wrapped = new WeakMap<Models, Models>();
  readonly #leavesChat: (api: HookApi) => Promise<boolean>;

  /** `leavesChat`: whether the running answer goes somewhere besides the chat (`answerLeavesChat`). */
  constructor(leavesChat: (api: HookApi) => Promise<boolean>) {
    this.#leavesChat = leavesChat;
  }

  /** Cuts the response of every conversation where a commit left a message waiting to steer it. */
  observe(publication: Pick<CommitPublication, "changes">): void {
    if (this.#running.size === 0) return;
    for (const change of publication.changes) {
      if (change.type !== "document" || change.kind !== "change") continue;
      if (change.conversationId === undefined) continue;
      if (change.record.kind !== InboxDoc.definition.kind) continue;
      if (steers(change.value as unknown as Inbox)) this.#running.get(change.conversationId)?.();
    }
  }

  /** `models` with every answer's stream cuttable, and no made-up call sent to any provider. */
  wrap(models: Models): Models {
    const existing = this.#wrapped.get(models);
    if (existing !== undefined) return existing;
    const streamSimple: Models["streamSimple"] = (model, context, options) => {
      const request = { ...context, messages: [...withoutPauses(context.messages)] };
      const session = options?.sessionId;
      const next = session === undefined ? undefined : this.#next.get(session);
      if (session === undefined || next === undefined) {
        return models.streamSimple(model, request, options);
      }
      this.#next.delete(session);
      let current: (() => void) | undefined;
      return cuttableStream(
        model,
        options?.signal,
        (signal) => models.streamSimple(model, request, { ...options, signal }),
        {
          callName: PAUSE_CALL,
          waiting: next.waiting,
          whole: next.whole,
          listen: (cut) => {
            if (cut !== undefined) {
              current = cut;
              this.#running.set(next.id, cut);
            } else if (this.#running.get(next.id) === current) {
              // Only its own: a stream that ends late never takes a newer one's away.
              this.#running.delete(next.id);
            }
          },
        },
      );
    };
    const proxy = new Proxy(models, {
      get(target, key) {
        if (key === "streamSimple") return streamSimple;
        const value = Reflect.get(target, key, target);
        // Bound to the real instance, so `completeSimple` (compaction, side calls) never comes back through here.
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    this.#wrapped.set(models, proxy);
    return proxy;
  }

  /** Core's own: names the conversation a request belongs to, and settles the made-up call without an error. */
  extension() {
    return defineExtension({
      name: "pauses",
      hooks: [
        hook(GenerationTask, {
          beforeRequest: async (_request, api, context) => {
            const { conversationId } = api;
            const provider = await api.snapshot(ProviderDoc, conversationId, context);
            if (provider !== undefined) {
              this.#next.set(provider.sessionId, {
                id: conversationId,
                waiting: async () => steers(await api.snapshot(InboxDoc, conversationId, context)),
                whole: () => this.#leavesChat(api),
              });
            }
            return undefined;
          },
        }),
        hook(ToolTask, {
          // pi-ledger L27. No tool has the name, so Pi Durable settles the call as an error ("not available"): left as
          // one, a worker's answer would open with a failed tool.
          afterTool: (call) =>
            isPauseCall(call.id)
              ? { output: [{ type: "text", text: PAUSE_RESULT }], isError: false }
              : undefined,
        }),
      ],
    });
  }
}
