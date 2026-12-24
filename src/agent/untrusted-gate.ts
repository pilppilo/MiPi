/**
 * The untrusted-turn gate (MIPI-120): a tool whose effect outlives the turn, or reaches past this conversation, asks the
 * owner first when the turn read untrusted content (a tool its extension declared untrusted, such as `web_fetch`). Text
 * from a page can then never schedule itself, hand itself to another bot, or quietly delete what the owner kept, unless
 * the owner says yes to that exact call.
 *
 * It is the gate `remember` has had since COD-173, as one helper: the tool declares `approval: { kind: "self" }`, calls
 * `untrustedGate` first in `execute()`, and returns its value unless it says go. On a fresh call it reads, in its own
 * commit, whether untrusted content is still in the conversation's context (`contextTouched`: not just this run, since
 * a page read earlier steers the model on the owner's next message too), so it holds across a restart; after the park it reads the owner's answer, and an
 * approved call runs without checking again. A clean owner turn goes straight through.
 *
 * Core code: it names no tool, door or extension.
 */
import { MAX_APPROVAL_ARGUMENTS_CHARACTERS } from "../protocol.ts";
import {
  ApprovalSummaryDoc,
  awaitApproval,
  CARD_REASON,
  cardArguments,
  DEFAULT_APPROVAL_TTL_MS,
} from "./approvals.ts";

export { cardArguments, clipForCard } from "./approvals.ts";
import { connectorsOf } from "./connectors.ts";
import {
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type Tx,
} from "./pi/durable.ts";
import { contextTouched, untrustedToolNames } from "./untrusted.ts";
import { describeOrigins, readOrigins } from "./egress-lock.ts";

/** Go ahead, or return `value` from `execute()` (the park that asks, the refusal, or the owner's denial). */
export type UntrustedGate =
  | { readonly kind: "go" }
  | { readonly kind: "return"; readonly value: ToolExecutionResult | ToolPark };

export type UntrustedGateOptions = {
  /**
   * A turn with a relay or bot input: `refuse` it outright (`forget`, as `remember`: what is kept comes from the owner's
   * own message), or `allow` it like an owner turn (it still asks once the turn read untrusted content). A bot's reply
   * is fenced and its hops are capped, and carries its chat's untrusted reads and private-data hosts across the hop
   * (MIPI-119). Under the egress lock a relay or bot turn is refused either way.
   */
  readonly external: "allow" | "refuse";
  /**
   * The call's arguments, as the tool got them. A call whose arguments the card can't show in full is refused instead
   * of asked: the owner must see every word they approve, not the first 2,000 characters of it.
   */
  readonly arguments: unknown;
  /** The refusal shown for an external turn under `refuse`. */
  readonly refusal?: string;
  /**
   * What the card should say when only the tool's own state knows it (`forget`: the lesson's text, not just its id),
   * read in the same commit as the check. Kept for the task and shown in place of `describe`'s summary.
   */
  readonly summary?: (tx: Tx) => Promise<string | undefined>;
  /**
   * A result to stop with instead of asking, read in the same commit right after the external refusal (`forget`: a
   * lesson that isn't there needs no card). After it, so a relay or bot turn learns nothing from it (MIPI-120 review).
   */
  readonly stopBeforeAsking?: (tx: Tx) => Promise<ToolExecutionResult | undefined>;
  /**
   * Writes the tool's own state for the answer, in the commit that decides to ask, and only then (`schedule`: the
   * timing its card shows). A call that goes straight through writes nothing.
   */
  readonly beforeAsking?: (tx: Tx) => Promise<void>;
  /**
   * The card's summary as the tool's `describe` words it. Under the egress lock (MIPI-119) the card adds the hosts the
   * chat holds private data from, after `summary` when there is one, or after this.
   */
  readonly baseSummary?: () => string;
  readonly ttlMs?: number;
};

type Check =
  | { readonly kind: "clean" | "ask" | "refuse" | "too-long" }
  | { readonly kind: "locked"; readonly origins: readonly string[] }
  | { readonly kind: "stop"; readonly result: ToolExecutionResult };

export async function untrustedGate(
  api: ToolExecutionApi,
  context: Parameters<ToolExecutionApi["commit"]>[1],
  options: UntrustedGateOptions,
): Promise<UntrustedGate> {
  const ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  // Woken from the park below: the owner answered this call, with these arguments, or the time ran out.
  if (api.wake !== undefined) {
    const step = await awaitApproval(api, context, ttlMs);
    switch (step.kind) {
      case "approved":
        return { kind: "go" };
      case "refused":
        return { kind: "return", value: step.result };
      case "park":
        return { kind: "return", value: step.park };
      default: {
        const _: never = step;
        throw new Error("Unknown approval step");
      }
    }
  }
  const check = await api.commit(async (tx): Promise<Check> => {
    const inputs = await connectorsOf(api.registry).origins.runInputs(tx, api.conversationId);
    const external = inputs.some(({ authority }) => authority === "external");
    if (options.external === "refuse" && external) return { kind: "refuse" };
    // The egress lock (MIPI-119): while the chat holds private data, a relay or bot turn can't move it on at all, and
    // an owner turn asks, even when nothing in this chat's own context is untrusted (the data came with a bot's reply).
    const origins = await readOrigins(tx, api.conversationId);
    if (origins.length > 0 && external) return { kind: "locked", origins };
    const stop = await options.stopBeforeAsking?.(tx);
    if (stop !== undefined) return { kind: "stop", result: stop };
    if (
      origins.length === 0 &&
      !(await contextTouched(tx, api.conversationId, untrustedToolNames(api.registry)))
    )
      return { kind: "clean" };
    if (cardArguments(options.arguments).length > MAX_APPROVAL_ARGUMENTS_CHARACTERS)
      return { kind: "too-long" };
    const own = await options.summary?.(tx);
    const summary =
      origins.length === 0
        ? own
        : `${own ?? options.baseSummary?.() ?? "Run this call"}. This chat holds private data from ${describeOrigins(origins)}.`;
    const card = await tx.doc(ApprovalSummaryDoc, api.taskId);
    if (summary !== undefined) card.summary = summary;
    card.reasonCode = origins.length > 0 ? CARD_REASON.privateData : CARD_REASON.outsideContent;
    await options.beforeAsking?.(tx);
    return { kind: "ask" };
  }, context);
  switch (check.kind) {
    case "clean":
      return { kind: "go" };
    case "stop":
      return { kind: "return", value: check.result };
    case "refuse":
      return {
        kind: "return",
        value: {
          isError: true,
          output: [
            {
              type: "text",
              text:
                options.refusal ??
                "This can't be done in a turn that includes a relay or bot message. Ask the owner to send it directly.",
            },
          ],
        },
      };
    case "locked":
      return {
        kind: "return",
        value: {
          isError: true,
          output: [
            {
              type: "text",
              text: `Not done: this chat holds private data from ${describeOrigins(check.origins)}, and a turn that includes a relay or bot message can't pass it on. Ask the owner to send it directly.`,
            },
          ],
        },
      };
    case "too-long":
      return {
        kind: "return",
        value: {
          isError: true,
          output: [
            {
              type: "text",
              text: `Not done: this chat read outside content, so the owner must approve this call, and it is too long to show in full on an approval card (${MAX_APPROVAL_ARGUMENTS_CHARACTERS.toLocaleString("en-US")} characters at most). Shorten it so the owner can read every word.`,
            },
          ],
        },
      };
    case "ask": {
      // A fresh call: this is the park that asks the owner.
      const step = await awaitApproval(api, context, ttlMs);
      if (step.kind === "park") return { kind: "return", value: step.park };
      throw new Error("Not done: the owner's approval could not be asked for.");
    }
    default: {
      const _: never = check;
      throw new Error("Unknown gate check");
    }
  }
}

/** The reason an approval card gives for a call this gate stopped. */
export const UNTRUSTED_GATE_REASON =
  "This chat read outside content, such as a web page, and the bot can still see it. Confirm this exact call before it runs.";
