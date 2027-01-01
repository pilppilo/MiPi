/**
 * The untrusted-turn gate (MIPI-120): a tool whose effect outlives the turn, or reaches past this conversation, asks the
 * owner first when the turn read untrusted content (a tool its extension declared untrusted, such as `web_fetch`). Text
 * a turn reads can then never schedule itself or quietly delete what the owner kept in that turn, unless the owner says
 * yes to that exact call. A turn that isn't the owner's (the relay, an unknown sender, or work neither the owner nor
 * their reminder started) is refused, never asked.
 *
 * Handing work to one of the owner's own bots never asks (MIPI-246, `handoffGate`): the mark of what the turn read goes
 * with the work instead (`sendBotWork`), and the bot that gets it then acts as if it had read the page itself.
 *
 * It is the gate `remember` has had since COD-173, as one helper: the tool declares `approval: { kind: "self" }`, calls
 * `untrustedGate` first in `execute()`, and returns its value unless it says go. On a fresh call it reads, in its own
 * commit, whether outside content counts (`outsideContentCounts`: this run on the owner's turns, MIPI-224, and the whole
 * chat on any other), so it holds across a restart; after the park it reads the owner's answer, and an approved call runs
 * without checking again. A clean owner turn goes straight through, whatever the chat read or holds from before.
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
import { ownersRun } from "./origin.ts";
import { outsideContentCounts } from "./untrusted.ts";

/** Go ahead, or return `value` from `execute()` (the park that asks, the refusal, or the owner's denial). */
export type UntrustedGate =
  | { readonly kind: "go" }
  | { readonly kind: "return"; readonly value: ToolExecutionResult | ToolPark };

export type UntrustedGateOptions = {
  /**
   * The call's arguments, as the tool got them. A call whose arguments the card can't show in full is refused instead
   * of asked: the owner must see every word they approve, not the first 2,000 characters of it.
   */
  readonly arguments: unknown;
  /** The refusal shown for a turn that isn't the owner's. */
  readonly refusal?: string;
  /**
   * What the card should say when only the tool's own state knows it (`forget`: the lesson's text, not just its id),
   * read in the same commit as the check. Kept for the task and shown in place of `describe`'s summary.
   */
  readonly summary?: (tx: Tx) => Promise<string | undefined>;
  /**
   * A result to stop with instead of asking, read in the same commit right after the external refusal (`forget`: a
   * lesson that isn't there needs no card). After it, so such a turn learns nothing from it (MIPI-120 review).
   */
  readonly stopBeforeAsking?: (tx: Tx) => Promise<ToolExecutionResult | undefined>;
  /**
   * Writes the tool's own state for the answer, in the commit that decides to ask, and only then (`schedule`: the
   * timing its card shows). A call that goes straight through writes nothing.
   */
  readonly beforeAsking?: (tx: Tx) => Promise<void>;
  readonly ttlMs?: number;
};

/** Said to a turn that isn't the owner's. */
const NOT_THE_OWNERS =
  "This can't be done in a turn that includes a relay message, or bot work that the owner didn't start. Ask the owner to send it directly.";

const refused = (text: string): UntrustedGate => ({
  kind: "return",
  value: { isError: true, output: [{ type: "text", text }] },
});

/** What a call woken from a card does: the owner answered it, with these arguments, or the time ran out. */
async function answered(
  api: ToolExecutionApi,
  context: Parameters<ToolExecutionApi["commit"]>[1],
  ttlMs: number,
): Promise<UntrustedGate> {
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

/**
 * The gate for handing work to the owner's own bots (MIPI-246): it runs on the owner's work, whatever the turn read, and
 * is refused on any other. It never asks. `stop`: a result to end with instead, read in the same commit after the refusal.
 */
export async function handoffGate(
  api: ToolExecutionApi,
  context: Parameters<ToolExecutionApi["commit"]>[1],
  stop?: (tx: Tx) => Promise<ToolExecutionResult | undefined>,
): Promise<UntrustedGate> {
  // The card is from the build before the upgrade, and its answer still counts.
  if (api.wake !== undefined) return answered(api, context, DEFAULT_APPROVAL_TTL_MS);
  return api.commit(async (tx): Promise<UntrustedGate> => {
    const inputs = await connectorsOf(api.registry).origins.runInputs(tx, api.conversationId);
    if (!ownersRun(inputs)) return refused(NOT_THE_OWNERS);
    const result = await stop?.(tx);
    return result === undefined ? { kind: "go" } : { kind: "return", value: result };
  }, context);
}

type Check =
  | { readonly kind: "clean" | "ask" | "refuse" | "too-long" }
  | { readonly kind: "stop"; readonly result: ToolExecutionResult };

export async function untrustedGate(
  api: ToolExecutionApi,
  context: Parameters<ToolExecutionApi["commit"]>[1],
  options: UntrustedGateOptions,
): Promise<UntrustedGate> {
  const ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  // Woken from the park below.
  if (api.wake !== undefined) return answered(api, context, ttlMs);
  const check = await api.commit(async (tx): Promise<Check> => {
    const inputs = await connectorsOf(api.registry).origins.runInputs(tx, api.conversationId);
    // Private data the chat holds is no reason to ask on the owner's work (MIPI-224).
    if (!ownersRun(inputs)) return { kind: "refuse" };
    const stop = await options.stopBeforeAsking?.(tx);
    if (stop !== undefined) return { kind: "stop", result: stop };
    if (!(await outsideContentCounts(tx, api.registry, api.conversationId, inputs)))
      return { kind: "clean" };
    if (cardArguments(options.arguments).length > MAX_APPROVAL_ARGUMENTS_CHARACTERS)
      return { kind: "too-long" };
    const summary = await options.summary?.(tx);
    const card = await tx.doc(ApprovalSummaryDoc, api.taskId);
    if (summary !== undefined) card.summary = summary;
    card.reasonCode = CARD_REASON.outsideContent;
    await options.beforeAsking?.(tx);
    return { kind: "ask" };
  }, context);
  switch (check.kind) {
    case "clean":
      return { kind: "go" };
    case "stop":
      return { kind: "return", value: check.result };
    case "refuse":
      return refused(options.refusal ?? NOT_THE_OWNERS);
    case "too-long":
      return refused(
        `Not done: the bot read outside content, so the owner must approve this call, and it is too long to show in full on an approval card (${MAX_APPROVAL_ARGUMENTS_CHARACTERS.toLocaleString("en-US")} characters at most). Shorten it so the owner can read every word.`,
      );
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
  "The bot read outside content, such as a web page, that could have led to this. Confirm this exact call before it runs.";
