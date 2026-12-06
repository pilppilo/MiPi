/**
 * The untrusted-turn gate (MIPI-120): a tool whose effect outlives the turn, or reaches past this conversation, asks the
 * owner first when the turn read untrusted content (a tool its extension declared untrusted, such as `web_fetch`). Text
 * from a page can then never schedule itself, hand itself to another bot, or quietly delete what the owner kept, unless
 * the owner says yes to that exact call.
 *
 * It is the gate `remember` has had since COD-173, as one helper: the tool declares `approval: { kind: "self" }`, calls
 * `untrustedGate` first in `execute()`, and returns its value unless it says go. On a fresh call it reads the run's
 * committed entries in its own commit, so it holds across a restart; after the park it reads the owner's answer, and an
 * approved call runs without checking again. A clean owner turn goes straight through.
 *
 * Core code: it names no tool, door or extension.
 */
import { ApprovalSummaryDoc, awaitApproval, DEFAULT_APPROVAL_TTL_MS } from "./approvals.ts";

export { clipForCard } from "./approvals.ts";
import { connectorsOf } from "./connectors.ts";
import {
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type Tx,
} from "./pi/durable.ts";
import { runTouched, untrustedToolNames } from "./untrusted.ts";

/** Go ahead, or return `value` from `execute()` (the park that asks, the refusal, or the owner's denial). */
export type UntrustedGate =
  | { readonly kind: "go" }
  | { readonly kind: "return"; readonly value: ToolExecutionResult | ToolPark };

export type UntrustedGateOptions = {
  /**
   * A turn with a relay or bot input: `refuse` it outright (`forget`, as `remember`: what is kept comes from the owner's
   * own message), or `allow` it like an owner turn (it still asks once the turn read untrusted content). A bot's reply
   * is fenced and its hops are capped; carrying a bot's untrusted reads across the hop is MIPI-119's taint work.
   */
  readonly external: "allow" | "refuse";
  /** The refusal shown for an external turn under `refuse`. */
  readonly refusal?: string;
  /**
   * What the card should say when only the tool's own state knows it (`forget`: the lesson's text, not just its id),
   * read in the same commit as the check. Kept for the task and shown in place of `describe`'s summary.
   */
  readonly summary?: (tx: Tx) => Promise<string | undefined>;
  readonly ttlMs?: number;
};

type Check = "clean" | "ask" | "refuse";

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
    if (options.external === "refuse" && inputs.some(({ authority }) => authority === "external"))
      return "refuse";
    if (!(await runTouched(tx, api.conversationId, untrustedToolNames(api.registry))))
      return "clean";
    const summary = await options.summary?.(tx);
    if (summary !== undefined) (await tx.doc(ApprovalSummaryDoc, api.taskId)).summary = summary;
    return "ask";
  }, context);
  switch (check) {
    case "clean":
      return { kind: "go" };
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
  "This turn read outside content, such as a web page. Confirm this exact call before it runs.";
