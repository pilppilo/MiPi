/**
 * Approvals (COD-173, COD-237): tool calls that wait for the owner's yes. A gate, so it lives in core: core owns the
 * signal the answer arrives on, the `beforeTool` gate, the list of pending approvals and the resolve API. Core code: it
 * names no door and no extension, and no tool.
 *
 * A tool asks in one of two ways (`ApprovalPolicy`, on its registration):
 *
 * - **`gate`**: core's `beforeTool` hook parks the call before it runs (Pi Durable's gate pattern, README "Gates before
 *   a tool runs"). Hooks get a read-only `HookApi`, so the gate only reads and returns: it writes nothing.
 * - **`self`**: the tool decides in `execute()`, from its own transaction, and parks through `awaitApproval`.
 *
 * Either way the call sleeps on `ApprovalSignal` under its task id, with the deadline as the sleep's `until`, so it
 * holds no process and a hibernated object wakes (`onWake`, the alarm) to time it out. A timeout counts as a deny.
 *
 * The pending list is not stored: it is read off Pi Durable's task graph (`approvalsIn`), as the sleeping tool tasks
 * waiting on an approval key. A call that ends any other way (abort, archive, fault, restart limit) leaves the graph,
 * and with it the list, so there is nothing to clean up. The one thing stored is which requests the owner was already
 * told about (`ApprovalNotices`), so a restart doesn't tell them twice.
 */
import {
  defineDoc,
  defineExtension,
  defineSignal,
  type ApprovalDescribeContext,
  type CallArguments,
  type ConversationId,
  type Extension,
  type Harness,
  hook,
  type TaskGraph,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
  ToolTask,
  type ToolTaskInput,
  type Tx,
  type WakeReason,
} from "./pi/durable.ts";
import type { SecretRequest } from "../lib/vault.ts";
import type { BrowserRequest } from "../lib/browser.ts";
import type { Context } from "./pi/context.ts";
import { int, obj, oneOf, opt, str } from "./pi/schema.ts";
import type { Delivery, DeliveryDestination } from "./delivery.ts";
import {
  APPROVAL_REASON_CODE,
  type ApprovalChoice,
  type ApprovalSummary,
  MAX_APPROVAL_ARGUMENTS_CHARACTERS,
} from "../protocol.ts";
import { APPROVAL_REQUESTED_KIND, type DiagSink } from "./diag.ts";
import type { Origins } from "./origin.ts";

/** The name of core's approvals extension: the gate. */
export const APPROVALS_EXTENSION_NAME = "approvals";

/** How long the owner has to answer, unless the tool says otherwise. */
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/** The most characters of the owner's note kept with a decision. */
export const MAX_APPROVAL_NOTE = 500;

export const APPROVAL_DECISIONS = ["approve", "deny"] as const;
export type ApprovalDecisionKind = (typeof APPROVAL_DECISIONS)[number];

/** The owner's answer to one request: delivered to the waiting call's task under the approval's id. */
export const ApprovalSignal = defineSignal({
  name: "app.approval",
  version: 1,
  schema: obj({
    decision: oneOf(APPROVAL_DECISIONS),
    secretId: opt(str()),
    note: opt(str({ maxLength: MAX_APPROVAL_NOTE })),
    /** The option picked with a yes (`ApprovalAsk.choice`); absent when the owner's client sent none. */
    choice: opt(str({ maxLength: 40 })),
    decidedBy: str({ minLength: 1 }),
    decidedAt: int(),
  }),
});

/** The signal name as the task graph shows it on a sleeping task. */
const APPROVAL_SIGNAL_NAME = ApprovalSignal.key("name").signal;

/** The one approval a call can wait on: one `pi.tool` task runs one call, and its id survives restarts. */
const approvalId = (taskId: TaskId): string => String(taskId);

/** What the model is told when the owner says no. */
export function deniedText(note: string | undefined): string {
  const said = note?.trim();
  return said ? `Denied by the owner. Their note: ${said}` : "Denied by the owner.";
}

/**
 * Why a card was shown, as the log counts it (MIPI-206), for reasons more than one tool has. A tool with a reason of its
 * own stamps its own code (`ApprovalSummaryDoc.reasonCode`): lower-case words with dashes, never anything from the call.
 */
export const CARD_REASON = {
  /** The tool asks every time. Logged for a card whose tool stamped no code. */
  always: "always-asks",
  /** The chat holds private data (the egress lock). */
  privateData: "private-data",
  /** The chat read outside content that the model can still see. */
  outsideContent: "outside-content",
} as const;

export const EXPIRED_TEXT = "Approval timed out without an answer; the action was not run.";

/**
 * Core's gate (`gate` policies): parks a call until the owner answers, then lets it run or blocks it. It runs again on
 * every wake, every registry change and every reopen, so it only reads: the deadline is memoized, and a second pass
 * that finds no answer sleeps again on the same key. `tools` is the composition's tool table (read lazily: the gate is
 * made before the table is resolved).
 */
export function approvalsExtension(tools: () => ReadonlyMap<string, ToolRegistration>): Extension {
  return defineExtension({
    name: APPROVALS_EXTENSION_NAME,
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const policy = tools().get(call.name)?.approval;
          if (policy?.kind !== "gate") return undefined;
          if (policy.when !== undefined && !policy.when(call.arguments)) return undefined;
          const key = approvalId(api.taskId);
          const state = await api.readSignal(ApprovalSignal, key, context);
          if (state === undefined) {
            // One deadline per call: a pass after a reopen keeps the first.
            const until = await api.memo(
              "approval.until",
              api.now() + (policy.ttlMs ?? DEFAULT_APPROVAL_TTL_MS),
              context,
            );
            return { sleep: { signals: [ApprovalSignal.key(key)], until } };
          }
          switch (state.kind) {
            case "expired":
              return { block: EXPIRED_TEXT };
            case "value":
              return state.value.decision === "approve"
                ? undefined
                : { block: deniedText(state.value.note) };
            default: {
              const _: never = state;
              return { block: EXPIRED_TEXT };
            }
          }
        },
      }),
    ],
  });
}

/** Where a `self` tool is after `awaitApproval`: go ahead, stop with this result, or park (return `park`). */
export type ApprovalStep =
  | {
      readonly kind: "approved";
      readonly note?: string;
      readonly secretId?: string;
      /** The option the owner picked (`ApprovalAsk.choice`). Absent: the default. */
      readonly choice?: string;
      /** When the owner answered (the signal's `decidedAt`). */
      readonly decidedAt: number;
    }
  | {
      readonly kind: "refused";
      readonly reason: "denied" | "expired";
      readonly result: ToolExecutionResult;
      /** When the owner answered, for a denial; absent when nobody answered. */
      readonly decidedAt?: number;
    }
  | { readonly kind: "park"; readonly park: ToolPark };

const refused = (
  text: string,
  reason: "denied" | "expired" = "expired",
  decidedAt?: number,
): ApprovalStep => ({
  kind: "refused",
  reason,
  result: { isError: true, output: [{ type: "text", text }] },
  ...(decidedAt === undefined ? {} : { decidedAt }),
});

/**
 * For a `self` tool: on a fresh call, the park that asks the owner (return it from `execute()`); after the wake, the
 * owner's answer. Call it on every run after a park (`api.wake !== undefined`), and on a fresh call once the tool knows
 * it must ask. A wake for any reason but the answer or the deadline is refused: it can't be an approval.
 */
export async function awaitApproval(
  api: Pick<ToolExecutionApi, "taskId" | "wake" | "now" | "readSignal">,
  context: Context,
  ttlMs: number = DEFAULT_APPROVAL_TTL_MS,
): Promise<ApprovalStep> {
  const key = approvalId(api.taskId);
  const wake: WakeReason | undefined = api.wake;
  if (wake === undefined) {
    return {
      kind: "park",
      park: { kind: "sleep", signals: [ApprovalSignal.key(key)], until: api.now() + ttlMs },
    };
  }
  switch (wake.reason) {
    case "signal": {
      const state = await api.readSignal(ApprovalSignal, key, context);
      if (state?.kind !== "value") return refused(EXPIRED_TEXT);
      const { note, secretId, choice, decidedAt } = state.value;
      if (state.value.decision === "deny") return refused(deniedText(note), "denied", decidedAt);
      return {
        kind: "approved",
        ...(note === undefined ? {} : { note }),
        ...(secretId === undefined ? {} : { secretId }),
        ...(choice === undefined ? {} : { choice }),
        decidedAt,
      };
    }
    case "expired":
      return refused(EXPIRED_TEXT);
    // A sleep with signals never wakes for time alone, and an approval waits on no tasks: fail closed.
    case "time":
    case "tasks":
      return refused(EXPIRED_TEXT);
    default: {
      const _: never = wake;
      return refused(EXPIRED_TEXT);
    }
  }
}

/** One pending approval as the task graph shows it. */
export interface ApprovalRef {
  readonly id: string;
  readonly taskId: TaskId;
  readonly conversationId: ConversationId;
  readonly background: boolean;
  /** The deadline; absent only for a sleep without one, which MiPi never parks. */
  readonly expiresAt?: number;
}

/** The pending approvals: the live tool tasks sleeping on an approval key, oldest task first. */
export function approvalsIn(graph: TaskGraph): ApprovalRef[] {
  const refs: ApprovalRef[] = [];
  for (const node of Object.values(graph.tasks)) {
    if (node.kind !== ToolTask.definition.name || node.state.status !== "sleeping") continue;
    if (node.abortRequested) continue;
    const id = approvalId(node.id);
    const waits = (node.state.signals ?? []).some(
      ({ signal, key }) => signal === APPROVAL_SIGNAL_NAME && key === id,
    );
    if (!waits) continue;
    refs.push({
      id,
      taskId: node.id,
      conversationId: node.conversationId,
      background: node.background,
      ...(node.state.until === undefined ? {} : { expiresAt: node.state.until }),
    });
  }
  return refs.sort((a, b) => Number(a.taskId) - Number(b.taskId));
}

/** Whether a tool task waits for the owner's answer, in a commit (`approvalsIn` reads the same off the graph). */
export async function waitsForApproval(tx: Tx, taskId: TaskId): Promise<boolean> {
  const task = await tx.task(taskId);
  // Being aborted, it takes no answer any more.
  if (task === undefined || task.abortRequested) return false;
  const { state } = task;
  return (
    state.status === "sleeping" &&
    (state.signals ?? []).some(
      ({ signal, key }) => signal === APPROVAL_SIGNAL_NAME && key === approvalId(taskId),
    )
  );
}

/** One pending approval with what the owner is asked. */
export interface PendingApproval extends ApprovalRef {
  readonly tool: string;
  readonly arguments: CallArguments;
  readonly summary: string;
  readonly reason: string;
  /** Why it asks, as a stable code, when the tool stamped one (MIPI-154). */
  readonly reasonCode?: string;
  readonly secretRequest?: SecretRequest;
  /** A browser card (PR 3c): the owner is asked into the browser, or to turn it on. */
  readonly browserRequest?: BrowserRequest;
  readonly choice?: ApprovalChoice;
}

/** The call a tool task runs: from its assistant entry (a model's call) or its input (a nested call). */
async function callOf(
  harness: Harness,
  taskId: TaskId,
  context: Context,
): Promise<{ readonly name: string; readonly arguments: CallArguments } | undefined> {
  const record = await harness.getTask(taskId, context);
  // `getTask` keeps ended tasks: only one still waiting is asking.
  if (record === undefined || record.state.status !== "sleeping") return undefined;
  return callIn(harness, record, context);
}

/** The call in a tool task's record, whether or not the task still waits. */
async function callIn(
  harness: Harness,
  record: NonNullable<Awaited<ReturnType<Harness["getTask"]>>>,
  context: Context,
): Promise<{ readonly name: string; readonly arguments: CallArguments } | undefined> {
  // pi-ledger L14: a tool task's input is Pi Durable's `ToolTaskInput`; the graph names the task but not its call.
  const input = record.input as ToolTaskInput;
  switch (input.kind) {
    case "nested":
      return { name: input.call.name, arguments: input.call.arguments };
    case "model": {
      const entry = await harness.commit((tx) => tx.entry(input.assistant), context);
      for (const message of entry?.model ?? []) {
        if (message.role !== "assistant") continue;
        for (const part of message.content) {
          if (part.type === "toolCall" && part.id === input.callId) {
            return { name: part.name, arguments: part.arguments };
          }
        }
      }
      return undefined;
    }
    default: {
      const _: never = input;
      return undefined;
    }
  }
}

/**
 * A summary a tool wrote for its own approval card (`summary` above), kept for the task that asks, and the browser
 * request a browser card carries (PR 3c; additive, so the version stays).
 */
export const ApprovalSummaryDoc = defineDoc<{
  summary?: string;
  /**
   * Why this call asks, as the tool decided it when it parked (MIPI-154): one line that replaces its `describe`
   * reason, and a stable code for it. Additive, so the version stays.
   */
  reason?: string;
  reasonCode?: string;
  /**
   * For a call to a tool of an outside service: the service and that tool, by the names MiPi has stored for them, never
   * as the model wrote them. For the log (MIPI-206); additive, so the version stays.
   */
  service?: { name: string; tool: string };
  browserRequest?: BrowserRequest;
}>({
  kind: "app.approval-summary",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/** The longest a call's own text runs on an approval card; the full arguments stay under Arguments. */
export const CARD_TEXT_LIMIT = 240;

/** The longest an approval's summary may be, whatever a tool's `describe` returned. */
const SUMMARY_LIMIT = 600;

/** A call's text cut to fit a card (and a Telegram notice), marked where it was cut. */
export function clipForCard(text: string, limit = CARD_TEXT_LIMIT): string {
  const characters = [...text];
  return characters.length <= limit ? text : `${characters.slice(0, limit - 1).join("")}…`;
}

/**
 * What the owner is asked about `ref`, worded by its tool's policy; undefined when the task no longer waits. The
 * arguments are the call as the model (or the calling tool) made it: no MiPi `beforeTool` hook rewrites arguments, so
 * they are also what the gate approves (pi-ledger L14).
 */
export async function describeApproval(
  harness: Harness,
  ref: ApprovalRef,
  tools: ReadonlyMap<string, ToolRegistration>,
  context: Context,
  describeContext?: ApprovalDescribeContext,
): Promise<PendingApproval | undefined> {
  const call = await callOf(harness, ref.taskId, context);
  if (call === undefined) return undefined;
  const policy = tools.get(call.name)?.approval;
  const ask = policy?.describe(call.arguments, describeContext) ?? {
    summary: `Run ${call.name}`,
    reason: "This tool needs your approval.",
  };
  // A summary the tool wrote for this call wins (MIPI-120); either way it is cut to fit a card and a notice.
  const doc = await harness.snapshot(ApprovalSummaryDoc, ref.taskId, context);
  const browserRequest = browserRequestOf(doc?.browserRequest);
  const reasonCode = reasonCodeOf(doc?.reasonCode);
  return {
    ...ref,
    tool: call.name,
    arguments: policy?.hideArguments === true ? {} : call.arguments,
    ...ask,
    summary: clipForCard(doc?.summary ?? ask.summary, SUMMARY_LIMIT),
    // A reason the tool stamped for this call wins over its general one (MIPI-154). Stored data: checked.
    ...(typeof doc?.reason === "string" ? { reason: doc.reason } : {}),
    ...(reasonCode === undefined ? {} : { reasonCode }),
    ...(browserRequest === undefined ? {} : { browserRequest }),
  };
}

/** A stored reason code as read back: one that isn't shaped like a code is dropped, never shown or logged. */
const reasonCodeOf = (stored: unknown): string | undefined =>
  typeof stored === "string" && APPROVAL_REASON_CODE.test(stored) ? stored : undefined;

/** What the log keeps of a card (MIPI-206): which tool asked and why. Never its arguments, its words or an address. */
export type LoggedCard = {
  readonly tool: string;
  readonly reason?: string;
  readonly service?: string;
  readonly serviceTool?: string;
};

/**
 * Which tool shows the card for `ref`, and why. Also for a card already answered or ended, whose tool is still known;
 * its reason is left out when what the tool stamped went with the task. Undefined when the call can't be read.
 */
export async function loggedCard(
  harness: Harness,
  ref: ApprovalRef,
  context: Context,
): Promise<LoggedCard | undefined> {
  const record = await harness.getTask(ref.taskId, context);
  if (record === undefined) return undefined;
  const call = await callIn(harness, record, context);
  if (call === undefined) return undefined;
  const doc = await harness.snapshot(ApprovalSummaryDoc, ref.taskId, context);
  const reason =
    doc?.reasonCode === undefined && record.state.status === "sleeping"
      ? CARD_REASON.always
      : reasonCodeOf(doc?.reasonCode);
  const service = doc?.service;
  return {
    tool: call.name,
    ...(reason === undefined ? {} : { reason }),
    ...(typeof service?.name === "string" && typeof service.tool === "string"
      ? { service: service.name, serviceTool: service.tool }
      : {}),
  };
}

/** A stored browser request as read back: one this build doesn't know (written by a newer one) is dropped. */
function browserRequestOf(value: BrowserRequest | undefined): BrowserRequest | undefined {
  // Stored data a newer build may have written: checked by its tag (persisted format).
  if (value === undefined || value === null || typeof value !== "object") return undefined;
  switch (value.kind) {
    case "takeover":
      return typeof value.site === "string" && typeof value.reason === "string" ? value : undefined;
    case "enable":
      return typeof value.backendId === "string" &&
        typeof value.backendLabel === "string" &&
        typeof value.hoursPerMonth === "number" &&
        (value.lockedFrom === undefined || typeof value.lockedFrom === "string")
        ? value
        : undefined;
    default:
      return undefined;
  }
}

export type ApprovalAnswer = {
  readonly decision: ApprovalDecisionKind;
  readonly secretId?: string;
  readonly note?: string;
  readonly choice?: string;
  /** Who decided: the door and person, such as `web:owner`. */
  readonly decidedBy: string;
};

/** What happened to an answer: delivered, or why not. */
export type ResolveResult =
  | { readonly kind: "resolved" }
  | { readonly kind: "not_found" }
  | { readonly kind: "already_decided" };

/**
 * Delivers the owner's answer to approval `id`, if `graph` (the current task graph) shows it pending: an id that names
 * no waiting approval is refused here, so an answer never lands early in a task that may ask later. Enables
 * scheduling, so the host arms its recovery wakeup first, as before `submit()`.
 */
export async function resolveApproval(
  harness: Harness,
  graph: TaskGraph,
  id: string,
  answer: ApprovalAnswer,
  now: number,
  context: Context,
): Promise<ResolveResult> {
  const ref = approvalsIn(graph).find((pending) => pending.id === id);
  if (ref === undefined) return { kind: "not_found" };
  const note = answer.note?.trim().slice(0, MAX_APPROVAL_NOTE);
  const result = await harness.signal(
    ref.taskId,
    ApprovalSignal,
    id,
    {
      decision: answer.decision,
      ...(answer.secretId === undefined ? {} : { secretId: answer.secretId }),
      ...(note ? { note } : {}),
      ...(answer.choice === undefined ? {} : { choice: answer.choice }),
      decidedBy: answer.decidedBy,
      decidedAt: Math.floor(now),
    },
    context,
  );
  switch (result) {
    case "delivered":
      return { kind: "resolved" };
    // Answered already, or the call ended (timed out, aborted) since the graph was read.
    case "duplicate":
    case "closed":
      return { kind: "already_decided" };
    case "not_found":
      return { kind: "not_found" };
    case "invalid":
      throw new Error("The approval answer did not match its schema");
    default: {
      const _: never = result;
      throw new Error("Unknown signal result");
    }
  }
}

/** How a pending approval left the list. */
export type ApprovalEnd = "resolved" | "expired" | "canceled";

export type ApprovalChange =
  | { readonly kind: "requested"; readonly ref: ApprovalRef }
  | { readonly kind: "ended"; readonly ref: ApprovalRef; readonly how: ApprovalEnd };

/**
 * Follows the pending list across task-graph updates, for diagnostics and owner notices. In memory only: the Durable
 * Object seeds it from the graph when it opens (`seed`), so a restart neither loses nor re-announces a request.
 *
 * A request that stops sleeping while its task is still live is kept, unless it was answered: a gate checks again on
 * every wake and reopen (`pending`, `running`, then asleep once more), and that is not the request ending. It ends
 * when its task leaves the graph (or, once answered, when it stops sleeping), and is told apart by whether this
 * object answered it and by its deadline.
 */
export class ApprovalTracker {
  readonly #pending = new Map<string, ApprovalRef>();
  readonly #answered = new Set<string>();

  /** The approvals waiting for an answer as of the last update. */
  get pending(): readonly ApprovalRef[] {
    return [...this.#pending.values()].filter(({ id }) => !this.#answered.has(id));
  }

  /** Marks `id` answered, so it is no longer pending and its leaving reads as `resolved`. */
  answered(id: string): void {
    if (this.#pending.has(id)) this.#answered.add(id);
  }

  /** Takes `graph` as the starting point: what it shows pending is pending, with no change to report. */
  seed(graph: TaskGraph): void {
    this.#pending.clear();
    this.#answered.clear();
    for (const ref of approvalsIn(graph)) this.#pending.set(ref.id, ref);
  }

  update(graph: TaskGraph, now: number): ApprovalChange[] {
    const current = new Map(approvalsIn(graph).map((ref) => [ref.id, ref]));
    const next = new Map(current);
    const changes: ApprovalChange[] = [];
    for (const [id, ref] of this.#pending) {
      if (current.has(id)) continue;
      const answered = this.#answered.has(id);
      // Still live and not answered: a gate checking again, or an abort under way. Not ended yet.
      if (!answered && graph.tasks[String(ref.taskId)] !== undefined) {
        next.set(id, ref);
        continue;
      }
      const how: ApprovalEnd = answered
        ? "resolved"
        : ref.expiresAt !== undefined && ref.expiresAt <= now
          ? "expired"
          : "canceled";
      this.#answered.delete(id);
      changes.push({ kind: "ended", ref, how });
    }
    for (const [id, ref] of current) {
      if (!this.#pending.has(id)) changes.push({ kind: "requested", ref });
    }
    this.#pending.clear();
    for (const [id, ref] of next) this.#pending.set(id, ref);
    return changes;
  }
}

/** The diagnostic event for one change. `card` says which tool asked and why, for a request (MIPI-206). */
export function emitApprovalChange(
  diag: DiagSink,
  change: ApprovalChange,
  now: number,
  card?: LoggedCard,
): void {
  const { ref } = change;
  const base = {
    source: "gate",
    convId: ref.conversationId,
    taskId: String(ref.taskId),
    ts: now,
  } as const;
  if (change.kind === "requested") {
    diag.emit({
      ...base,
      level: "info",
      kind: APPROVAL_REQUESTED_KIND,
      outcome: "held",
      summary: "A tool call waits for the owner's approval",
      detail: {
        ...card,
        ...(ref.expiresAt === undefined ? {} : { expiresAt: ref.expiresAt }),
      },
    });
    return;
  }
  switch (change.how) {
    case "resolved":
      diag.emit({
        ...base,
        level: "info",
        kind: "approval.resolved",
        outcome: "ok",
        summary: "The owner answered an approval",
      });
      return;
    case "expired":
      diag.emit({
        ...base,
        level: "info",
        kind: "approval.expired",
        outcome: "refused",
        summary: "An approval timed out; the call was not run",
      });
      return;
    case "canceled":
      diag.emit({
        ...base,
        level: "info",
        kind: "approval.canceled",
        outcome: "quiet",
        summary: "A call waiting for approval ended without an answer",
      });
      return;
    default: {
      const _: never = change.how;
    }
  }
}

/** The approvals the owner was told about, so a restart doesn't tell them again. Kept to the pending ones. */
export const ApprovalNotices = defineDoc<{ notified: string[] }>({
  kind: "app.approval-notices",
  version: 1,
  scope: "session",
  initial: () => ({ notified: [] }),
  checkpointWhen: () => false,
});

export function noticeText(
  approval: Pick<PendingApproval, "summary" | "secretRequest" | "browserRequest">,
): string {
  const browser = approval.browserRequest;
  if (browser !== undefined) {
    switch (browser.kind) {
      // The site only: no address, path, link or page text, which a page could have shaped.
      case "takeover":
        return `MiPi needs you in the browser on ${browser.site}. Open MiPi's Workbench to take over.`;
      case "enable":
        return "MiPi wants to turn on the browser. Open MiPi on the web to allow or deny.";
      default: {
        const _: never = browser;
        return _;
      }
    }
  }
  const request = approval.secretRequest;
  if (request === undefined) {
    return `Approval needed: ${approval.summary}. Open MiPi on the web to approve or deny.`;
  }
  switch (request.kind) {
    case "secret":
      return "A bot needs a Vault secret. Open MiPi on the web to enter it or deny the request. Never paste a secret in Telegram.";
    // A login card is answered on the web only (MIPI-117): a password never goes through Telegram.
    case "login":
      return `A bot needs a login for ${request.site}. Open MiPi on the web to enter it or deny the request. Never send a password in Telegram.`;
    default: {
      const _: never = request;
      return _;
    }
  }
}

/**
 * Tells the owner about each of `approvals` not told yet, where they can be reached (`Delivery.tellOwner`), and forgets
 * the ones no longer in `pending`. Returns the ids told now; one with nowhere to go is not marked told.
 */
export async function noticeApprovals(
  harness: Harness,
  delivery: Pick<Delivery, "tellOwner">,
  approvals: readonly PendingApproval[],
  pending: readonly ApprovalRef[],
  now: number,
  context: Context,
  destination: (tx: Tx, approval: PendingApproval) => Promise<boolean | DeliveryDestination>,
): Promise<string[]> {
  return harness.commit(async (tx) => {
    const state = await tx.doc(ApprovalNotices);
    const live = new Set(pending.map(({ id }) => id));
    const kept = state.notified.filter((id) => live.has(id));
    if (kept.length !== state.notified.length) state.notified = kept;
    const told: string[] = [];
    for (const approval of approvals) {
      if (!live.has(approval.id) || state.notified.includes(approval.id)) continue;
      const target = await destination(tx, approval);
      if (target === false) continue;
      // Nobody to tell yet (no door knows where the owner is): left untold, as the cap notice is.
      // Web Push (MIPI-134) says only which bot asks: never the tool, its arguments, a secret's name or a site.
      const notice = {
        id: `approval:${approval.id}`,
        text: noticeText(approval),
        push: { kind: "approval" as const, conversationId: approval.conversationId },
      };
      if (!(await delivery.tellOwner(tx, notice, now, target === true ? undefined : target)))
        continue;
      state.notified.push(approval.id);
      told.push(approval.id);
    }
    return told;
  }, context);
}

export interface ApprovalWatchOptions {
  readonly harness: Harness;
  readonly delivery: Pick<Delivery, "tellOwner">;
  /** The composition's tool table, for wording a request. */
  readonly tools: ReadonlyMap<string, ToolRegistration>;
  readonly diag: DiagSink;
  /** Whether a web socket is open. Background calls notify the owner even when one is open. */
  readonly watched: () => boolean;
  readonly origins?: Pick<Origins, "runAutomatedOnly" | "replyTo">;
  readonly now: () => number;
  readonly report: (error: unknown) => void;
  /** The pending approvals as the owner is shown them, each time that list changes. */
  readonly onList?: (approvals: readonly PendingApproval[]) => void;
  readonly describeContext?: (conversationId: ConversationId) => Promise<ApprovalDescribeContext>;
}

/** A call's arguments as the approval card shows them, before they are cut to fit. */
export const cardArguments = (args: unknown): string => JSON.stringify(args, null, 2) ?? "{}";

/**
 * An approval as it goes on the socket (MIPI-117 review): a login card's request moves to `loginRequest`, which a
 * client built before login cards ignores, where its `secretRequest` parser would refuse the whole list and close the
 * socket. The parser folds it back, so the web reads `secretRequest` as before.
 */
export function wireApprovalSummary(approval: PendingApproval): ApprovalSummary {
  const { secretRequest, ...summary } = approvalSummary(approval);
  if (secretRequest === undefined) return summary;
  return secretRequest.kind === "login"
    ? { ...summary, loginRequest: secretRequest }
    : { ...summary, secretRequest };
}

/** One pending approval for the web: what it asks, with its arguments as bounded JSON text. */
export function approvalSummary(approval: PendingApproval): ApprovalSummary {
  const json = cardArguments(approval.arguments);
  return {
    id: approval.id,
    conversationId: approval.conversationId,
    tool: approval.tool,
    summary: approval.summary,
    reason: approval.reason,
    ...(approval.reasonCode === undefined ? {} : { reasonCode: approval.reasonCode }),
    ...(approval.secretRequest === undefined ? {} : { secretRequest: approval.secretRequest }),
    ...(approval.browserRequest === undefined ? {} : { browserRequest: approval.browserRequest }),
    ...(approval.choice === undefined ? {} : { choice: approval.choice }),
    arguments:
      json.length <= MAX_APPROVAL_ARGUMENTS_CHARACTERS
        ? json
        : `${json.slice(0, MAX_APPROVAL_ARGUMENTS_CHARACTERS - 1)}…`,
    ...(approval.expiresAt === undefined ? {} : { expiresAt: approval.expiresAt }),
  };
}

/**
 * How a Done or Cancel went: delivered; the card is over (answered elsewhere, timed out, its call ended), so the
 * browser can be handed back anyway; or refused for now (not ready, archived, not a browser card), so the owner keeps
 * the browser and can try again.
 */
export type BrowserTakeoverResult =
  | { readonly kind: "answered" }
  | { readonly kind: "ended"; readonly reason: string }
  | { readonly kind: "refused"; readonly reason: string };

const TAKEOVER_ENDED: BrowserTakeoverResult = {
  kind: "ended",
  reason: "That request already ended.",
};

/** What `answerBrowserTakeover` needs of the agent. */
export interface BrowserTakeoverAnswer {
  readonly approvals: Pick<ApprovalWatch, "pending" | "list" | "settled" | "answered">;
  readonly harness: Harness;
  /** The task graph as the agent watches it now. */
  readonly graph: () => TaskGraph;
  /** Why the conversation can't be answered in (archived), in the caller's commit; undefined when it can. */
  readonly archived: (tx: Tx, conversationId: ConversationId) => Promise<string | undefined>;
  /** Arms the agent's alarm before the answer wakes the call, as before `submit()`. */
  readonly arm: () => Promise<void>;
  readonly approvalId: string;
  readonly decision: ApprovalDecisionKind;
  readonly note?: string;
  readonly now: number;
  readonly context: Context;
}

/**
 * Done or Cancel in the Workbench's Browser (MIPI-118 PR 3c): answers a `browser_ask_owner` card as its own buttons
 * would, and only a card that asks the owner into the browser.
 *
 * The agent may have just woken (the owner worked in the browser while it hibernated): its list of what each card asks
 * is filled after the pending ids, off the watch, so this waits for it (`settled`) before deciding a card isn't a
 * browser one. An archived conversation is refused, as for every other answer.
 */
export async function answerBrowserTakeover(
  options: BrowserTakeoverAnswer,
): Promise<BrowserTakeoverResult> {
  const { approvals, harness, approvalId, context } = options;
  if (!approvals.pending.some(({ id }) => id === approvalId)) return TAKEOVER_ENDED;
  await approvals.settled();
  const ref = approvals.pending.find(({ id }) => id === approvalId);
  if (ref === undefined) return TAKEOVER_ENDED;
  const ask = approvals.list.find(({ id }) => id === approvalId);
  if (ask === undefined) {
    return { kind: "refused", reason: "That request isn't ready yet. Try again." };
  }
  if (ask.browserRequest?.kind !== "takeover") {
    return { kind: "refused", reason: "That request isn't a browser one." };
  }
  const archived = await harness.commit((tx) => options.archived(tx, ref.conversationId), context);
  if (archived !== undefined) return { kind: "refused", reason: archived };
  await options.arm();
  const result = await resolveApproval(
    harness,
    options.graph(),
    approvalId,
    {
      decision: options.decision,
      decidedBy: "web",
      ...(options.note === undefined ? {} : { note: options.note }),
    },
    options.now,
    context,
  );
  if (result.kind !== "resolved") return TAKEOVER_ENDED;
  approvals.answered(approvalId);
  return { kind: "answered" };
}

/** How a web answer (a card's buttons, over the socket) went: delivered, or refused with the owner's reason. */
export type WebAnswerResult =
  | { readonly kind: "answered"; readonly conversationId: ConversationId }
  | { readonly kind: "refused"; readonly reason: string };

const ANSWER_ENDED: WebAnswerResult = {
  kind: "refused",
  reason: "That approval was already answered or has ended.",
};

/** What `answerFromWeb` needs of the agent: as `answerBrowserTakeover`, and how to hand the browser back. */
export interface WebAnswer extends BrowserTakeoverAnswer {
  /** Gives the browser back to the agent (the owner had taken it over). */
  readonly releaseTakeover: () => Promise<void>;
  /** The option picked with a yes, checked against the ones the card offered. */
  readonly choice?: string;
}

/**
 * A card's own Approve or Deny (or Done and Cancel on a "needs you" card), from the web over the socket.
 *
 * The agent may have just woken: the owner was away, or working in the browser, which never wakes it. What each card
 * asks is described off the watch, after the pending ids, so this waits for it (`settled`) before deciding, as
 * `answerBrowserTakeover` does. A secret or login card is answered only at the Vault's endpoint, never here. An
 * archived conversation is refused. Answering a "needs you" card hands the browser back at once, as the Browser's own
 * Done does, not only once `browser_ask_owner` wakes, so the Browser shows it handed back right away.
 */
export async function answerFromWeb(options: WebAnswer): Promise<WebAnswerResult> {
  const { approvals, harness, approvalId, decision, context } = options;
  if (!approvals.pending.some(({ id }) => id === approvalId)) return ANSWER_ENDED;
  await approvals.settled();
  const ref = approvals.pending.find(({ id }) => id === approvalId);
  if (ref === undefined) return ANSWER_ENDED;
  const ask = approvals.list.find(({ id }) => id === approvalId);
  if (decision === "approve") {
    if (ask === undefined) {
      return { kind: "refused", reason: "That approval is not ready. Try again." };
    }
    // A card's value goes to the Vault's approval endpoint, never over the socket (MIPI-117 for logins).
    if (ask.secretRequest !== undefined) {
      return {
        kind: "refused",
        reason:
          ask.secretRequest.kind === "login"
            ? "Enter the login in the login card."
            : "Enter the secret in the Vault approval card.",
      };
    }
  }
  const { choice } = options;
  if (choice !== undefined && !ask?.choice?.options.some(({ id }) => id === choice)) {
    return { kind: "refused", reason: "That isn't one of this approval's options." };
  }
  // Archiving aborts what a bot was doing, so this only catches the moment in between.
  const archived = await harness.commit((tx) => options.archived(tx, ref.conversationId), context);
  if (archived !== undefined) return { kind: "refused", reason: archived };
  // The answer wakes the call: armed first, as before `submit()`.
  await options.arm();
  const result = await resolveApproval(
    harness,
    options.graph(),
    approvalId,
    {
      decision,
      decidedBy: "web",
      ...(options.note === undefined ? {} : { note: options.note }),
      ...(choice === undefined ? {} : { choice }),
    },
    options.now,
    context,
  );
  if (result.kind !== "resolved") return ANSWER_ENDED;
  approvals.answered(approvalId);
  if (ask?.browserRequest?.kind === "takeover") await options.releaseTakeover();
  return { kind: "answered", conversationId: ref.conversationId };
}

/**
 * What the Durable Object runs on its task-graph watch: the diagnostics of the pending list's changes, and a notice to
 * the owner for each request not told yet while nobody watches. `seed` takes the graph as the watch opens (a watch
 * only delivers later frames); `observe` each frame after. Notices run one after another, off the watch callback, and
 * read the pending list again when their turn comes, so a request answered or ended meanwhile isn't announced.
 */
export class ApprovalWatch {
  readonly #options: ApprovalWatchOptions;
  readonly #tracker = new ApprovalTracker();
  /** The pending approvals described, by id, in the order they were asked. */
  readonly #described = new Map<string, PendingApproval>();
  /** The notices and the owner's list, one after another. */
  #queue: Promise<void> = Promise.resolve();
  /** The log's own order, apart from the notices: a slow delivery must not hold up reading why a card asks. */
  #logQueue: Promise<void> = Promise.resolve();

  constructor(options: ApprovalWatchOptions) {
    this.#options = options;
  }

  get pending(): readonly ApprovalRef[] {
    return this.#tracker.pending;
  }

  /** The pending approvals with what each asks, as last described. */
  get list(): readonly PendingApproval[] {
    return [...this.#described.values()];
  }

  /** Marks `id` answered: it leaves the pending list and the owner's list at once. */
  answered(id: string): void {
    this.#tracker.answered(id);
    if (this.#described.delete(id)) this.#options.onList?.(this.list);
  }

  /**
   * Takes the graph as the watch opens: what it shows pending is pending, with no diagnostic, and the owner is told
   * about any request a crash kept from being told. The promise settles when that is done. Never rejects.
   */
  seed(graph: TaskGraph, context: Context): Promise<void> {
    this.#tracker.seed(graph);
    return this.#notice(this.#tracker.pending, context);
  }

  /** Takes one graph update; the promise settles when it is logged and its notices are sent. Never rejects. */
  observe(graph: TaskGraph, context: Context): Promise<void> {
    const at = this.#options.now();
    const changes = this.#tracker.update(graph, at);
    if (changes.length === 0) return this.settled();
    this.#log(changes, at, context);
    void this.#notice(
      changes.flatMap((change) => (change.kind === "requested" ? [change.ref] : [])),
      context,
    );
    return this.settled();
  }

  /** Settles when every queued notice and log entry has: awaited before the harness closes. */
  async settled(): Promise<void> {
    await Promise.all([this.#queue, this.#logQueue]);
  }

  /**
   * Logs `changes` in their order, on the log's own queue: which tool asked and why is read off the call first
   * (MIPI-206). A request is logged even when that can't be read.
   */
  #log(changes: readonly ApprovalChange[], at: number, context: Context): void {
    const { harness, diag, report } = this.#options;
    this.#logQueue = this.#logQueue
      .then(async () => {
        for (const change of changes) {
          let card: LoggedCard | undefined;
          if (change.kind === "requested") {
            try {
              card = await loggedCard(harness, change.ref, context);
            } catch (error) {
              report(error);
            }
          }
          emitApprovalChange(diag, change, at, card);
        }
      })
      .catch(report);
  }

  #notice(requested: readonly ApprovalRef[], context: Context): Promise<void> {
    const { harness, delivery, tools, watched, origins, now, report, onList } = this.#options;
    const tell = !watched();
    this.#queue = this.#queue
      .then(async () => {
        // As of now, not as of the frame: a request answered or ended since isn't described or announced.
        const pending = this.#tracker.pending;
        const live = new Set(pending.map(({ id }) => id));
        let changed = false;
        for (const id of this.#described.keys()) {
          if (!live.has(id)) changed = this.#described.delete(id) || changed;
        }
        const asked: PendingApproval[] = [];
        for (const ref of requested) {
          if (!live.has(ref.id) || this.#described.has(ref.id)) continue;
          const approval = await describeApproval(
            harness,
            ref,
            tools,
            context,
            await this.#options.describeContext?.(ref.conversationId),
          );
          if (approval === undefined || !this.#tracker.pending.some(({ id }) => id === ref.id)) {
            continue;
          }
          this.#described.set(ref.id, approval);
          asked.push(approval);
          changed = true;
        }
        if (changed) onList?.(this.list);
        await noticeApprovals(
          harness,
          delivery,
          asked,
          this.#tracker.pending,
          now(),
          context,
          async (tx, approval) => {
            // A card answered only on the web, or in the browser: told where the run's owner wrote from, even with a
            // web tab open, since a run started from Telegram has nobody looking at that tab.
            const preferred =
              approval.secretRequest === undefined && approval.browserRequest === undefined
                ? undefined
                : await origins?.replyTo(tx, approval.conversationId);
            return (
              preferred ??
              (tell ||
                approval.background ||
                (await origins?.runAutomatedOnly(tx, approval.conversationId)) === true)
            );
          },
        );
      })
      .catch(report);
    return this.#queue;
  }
}
