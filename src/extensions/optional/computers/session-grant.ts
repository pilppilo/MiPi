/**
 * The owner's yes to changing files and running commands on a PC (MIPI-153 Milestone 4; AGENTS.md, "The owner's own
 * computers"): asked on one approval card, for one chat and one PC, for 15 minutes or an hour, never longer.
 *
 * A call with no grant asks and waits. Once approved, the time counts from the owner's answer, and every later call in
 * that chat on that PC runs without asking until it is over. It also ends with a Stop, an archive or a reset of the chat
 * (`halts.ts`), with "End now" in Settings, and when the PC is revoked or removed or Computers is paused (`store.ts`). A
 * fork and a new chat are other conversations, so they have none. A call that already started may finish: it has its
 * own time limit, and a Stop ends it.
 *
 * Only the owner's own turns get this far (`WorkspaceOf` checks that on every run, the one after the answer too).
 */
import {
  type ApprovalStep,
  ApprovalSummaryDoc,
  awaitApproval,
  clipForCard,
} from "../../../agent/approvals.ts";
import { haltedSince, type HaltMark, haltMark } from "../../../agent/halts.ts";
import type { Context } from "../../../agent/pi/context.ts";
import type {
  ApprovalPolicy,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolPark,
} from "../../../agent/pi/durable.ts";
import { contextTouched, untrustedToolNames } from "../../../agent/untrusted.ts";
import type { ApprovalChoice } from "../../../protocol.ts";
import { type AuditLog, visible } from "./audit.ts";
import type { ComputerRecord, SessionGrant } from "./store.ts";

const MINUTE = 60_000;
const DURATIONS: Readonly<Record<string, number>> = { "15m": 15 * MINUTE, "1h": 60 * MINUTE };
const DEFAULT_DURATION = "15m";

const HOW_LONG: ApprovalChoice = {
  label: "For how long",
  options: [
    { id: "15m", label: "15 minutes" },
    { id: "1h", label: "1 hour" },
  ],
};

const RISK =
  "This chat won't ask again there until the time is up. To end it sooner, stop the chat or use Settings → Computers. " +
  "Commands run with your full permissions: they can reach files outside these folders, and MiPi can't see what they send over the network.";
const UNTRUSTED =
  "This chat read outside content, such as a web page or a file, which may have suggested this. ";

/**
 * How the tools that change something ask. The card names the PC and its folders (below, once the call knows them) and
 * never the call's arguments: it approves a stretch of time, not one call, and Pi's `edit` may repair its arguments after
 * the card read them.
 */
// pi-ledger L14
export const SESSION_GRANT_APPROVAL: ApprovalPolicy = {
  kind: "self",
  hideArguments: true,
  describe: () => ({
    summary: "Change files and run commands on your computer",
    reason: RISK,
    choice: HOW_LONG,
  }),
};

/** What a grant needs of the computers' runtime. */
export interface SessionGrants extends AuditLog {
  enabled(): boolean;
  paired(id: string): boolean;
  sessionGrant(conversationId: number, computer: string, now: number): SessionGrant | undefined;
  putSessionGrant(grant: SessionGrant, now: number): void;
}

export type GrantStep =
  | { readonly kind: "granted" }
  | { readonly kind: "park"; readonly park: ToolPark }
  | { readonly kind: "refused"; readonly result: ToolExecutionResult };

/** What the card named, kept for the answer. `name` is absent on a card an older build asked. */
type Asked = { computer: string; name?: string; count: number; entry: number };

const refused = (body: string): GrantStep => ({
  kind: "refused",
  result: { output: [{ type: "text", text: `Not done: ${body}` }], isError: true },
});

export type Approved = Extract<ApprovalStep, { kind: "approved" }>;

const WHAT = "change files and run commands";

/** A row in the activity list for a card that gave nothing, on the PC it named, which the chat may have left since. */
export async function recordNoGrant(
  api: ToolExecutionApi,
  context: Context,
  log: AuditLog | undefined,
  outcome: "denied" | "refused",
  why?: string,
): Promise<void> {
  const asked = await api.memo<Asked>("grant", context);
  log?.record({
    kind: "grant",
    outcome,
    ...(asked === undefined ? {} : { computer: { id: asked.computer, name: asked.name } }),
    conversationId: api.conversationId,
    summary: `Asked to ${WHAT}${why === undefined ? "" : `: ${why}`}`,
  });
}

/**
 * Whether this call may change something on `computer` now; asks the owner when it may not yet. `approved` is the
 * owner's yes to this call's card, read before any other check (`pi-tools.ts`).
 */
export async function requireSessionGrant(
  api: ToolExecutionApi,
  context: Context,
  grants: SessionGrants,
  computer: Pick<ComputerRecord, "id" | "name" | "roots">,
  approved: Approved | undefined,
): Promise<GrantStep> {
  const { conversationId } = api;
  if (approved === undefined) {
    const held = grants.sessionGrant(conversationId, computer.id, api.now());
    const mark = await api.commit(
      async (tx): Promise<HaltMark | undefined> =>
        held !== undefined && !(await haltedSince(tx, conversationId, held.mark))
          ? undefined
          : haltMark(tx, conversationId),
      context,
    );
    if (mark === undefined) return { kind: "granted" };
    await api.memo<Asked>(
      "grant",
      { computer: computer.id, name: computer.name, ...mark },
      context,
    );
    await api.commit(async (tx) => {
      const card = await tx.doc(ApprovalSummaryDoc, api.taskId);
      card.summary = `Change files and run commands on ${visible(computer.name)} (${computer.id.slice(0, 8)})`;
      const folders = clipForCard(computer.roots.map(visible).join(", ") || "none", 600);
      const touched = await contextTouched(tx, conversationId, untrustedToolNames(api.registry));
      card.reasonCode = "no-grant";
      card.reason = `${touched ? UNTRUSTED : ""}Folders: ${folders}. ${RISK}`;
    }, context);
    const step = await awaitApproval(api, context);
    if (step.kind === "park") return step;
    throw new Error("Not done: the owner's approval could not be asked for.");
  }
  const asked = await api.memo<Asked>("grant", context);
  if (asked === undefined) throw new Error("What the card asked was not kept.");
  const lapsed = async (body: string): Promise<GrantStep> => {
    await recordNoGrant(api, context, grants, "refused", `approved, but ${body}`);
    return refused(body);
  };
  if (asked.computer !== computer.id) {
    return lapsed("the chat's computer changed while the card waited. Ask again.");
  }
  const { count, entry } = asked;
  const mark = { count, entry };
  if (await api.commit((tx) => haltedSince(tx, conversationId, mark), context)) {
    return lapsed("the chat was stopped or reset while the card waited.");
  }
  // Read and written with no await between, so a switch or a revoke can't slip past.
  if (!grants.enabled()) return lapsed("Computers was turned off while the card waited.");
  if (!grants.paired(computer.id)) {
    return lapsed(`${computer.name} was revoked or removed while the card waited.`);
  }
  const picked =
    DURATIONS[approved.choice ?? ""] === undefined ? DEFAULT_DURATION : approved.choice!;
  const expiresAt = approved.decidedAt + DURATIONS[picked]!;
  const now = api.now();
  if (expiresAt <= now) return lapsed("the time the owner allowed is already over. Ask again.");
  grants.putSessionGrant({ conversationId, computer: computer.id, expiresAt, mark }, now);
  grants.record({
    kind: "grant",
    outcome: "approved",
    computer,
    conversationId,
    summary: `May ${WHAT} for ${HOW_LONG.options.find(({ id }) => id === picked)!.label}`,
  });
  return { kind: "granted" };
}
