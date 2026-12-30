import { AgentSettings } from "./settings.ts";
/**
 * Proactive runs (M6): runs started by a reminder rather than by the owner. They may stay quiet when there is
 * nothing to say (`NO_SEND`), but never hide a failure, never swallow a message the owner sent in the same turn, and
 * stay within limits of their own.
 *
 * - **Provenance.** Pi Durable records which inputs a run answers only while it runs (`pi.live.run.inputs`). When a
 *   run that includes a reminder answers, or one that a message may have joined midway, an `onYield` hook asks for
 *   `RecordRun`, which stores those inputs and their request ids under the answer. A run is reminder-only exactly when every one is automated (`origin.ts`).
 * - **Rounds.** After each tool round of a reminder-only run, an `afterTools` hook asks for `RoundBudget`. It records
 *   the round's failed tools for the run's inputs, drops earlier ones that a call of this round did right (MIPI-239),
 *   and ends the run with `terminate` at its own limit (`run-limit`):
 *   `RUN_ROUND_LIMIT` rounds, or `BOT_RUN_ROUND_LIMIT` with bot work in it. The daily cap is bot work's alone
 *   (MIPI-213): only a run with bot work counts against it, and only a run of nothing else is ended by it
 *   (`daily-cap`), so a reminder is never held by it.
 * - **Replies (the answer policy).** One `reconcileAnswers()` turns every settled input a door expects an answer for
 *   ("direct", from the doors' pending sources) and every settled reminder ("proactive", `pending` here) into
 *   messages, grouped by the answer they share, so each answer is judged once. Inputs queued behind a run join it
 *   (`followUpMode: "all"`), so one run can answer both kinds; one settlement covers both. Messages go out through
 *   delivery, in the same commit (`delivery.ts`).
 * - **Changes.** What a reminder's run changed (`run-changes.ts`, MIPI-236) is told in a line of MiPi's own, after
 *   whatever the bot said, also when it said nothing or was stopped. The same settlement writes it for the web chat, as
 *   an entry with no model content. What another bot changed for a reminder (MIPI-246) goes with that bot's answer and is
 *   told by the chat that asked, by the same rules; when no answer goes back, the owner is told here at once.
 *
 * The document keeps its kind and every stored field name from 0.1.0-beta.1, so rolling back reads it unchanged. Code
 * treats `reminderId` as an opaque source id and `destination` as an opaque delivery destination.
 */
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  defineExtension,
  defineTask,
  type EntryId,
  type EntryRecord,
  GenerationTask,
  hook,
  type HookApi,
  hookTask,
  LiveDoc,
  type SubmissionId,
  type Tx,
} from "./pi/durable.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import { type Connectors, connectorsOf, diagOf, type PendingInput } from "./connectors.ts";
import type { DiagInput } from "./diag.ts";
import type { Delivery, DeliveryDestination, DeliveryMessage } from "./delivery.ts";
import { isNoSend, visibleAnswer } from "../lib/proactive-text.ts";
import { capDay } from "../lib/cap-day.ts";
import { noticeId } from "../lib/notice-id.ts";
import { type DailyCapsChange, RUN_CHANGES_KIND } from "../protocol.ts";
import {
  changeLine,
  changesAlone,
  type ChangeTally,
  failedText,
  reminderSubject,
  shownSubject,
  warningLine,
} from "../lib/change-line.ts";
import {
  failedCall,
  failureLines,
  outcomeUnknown,
  serviceIn,
  toldAsUncertain,
  withService,
} from "../lib/failed-call.ts";
import { fixes, type ToolAttempt } from "../lib/fixed-failures.ts";
import {
  botSubject,
  type CarriedChange,
  type ChangeEntry,
  changesOf,
  RunChanges,
  tellCarried,
} from "./run-changes.ts";
import { ConversationMeta } from "./conversations.ts";
import { ToolResultEntry } from "./pi/shared.ts";
import { isPause, isPauseResult } from "./pauses.ts";
import { holdOf, measureSpend, noticeSpend, Spend } from "./spend.ts";
import {
  ProviderLimits,
  providerHeldUntil,
  settledLimit,
  tellProviderLimit,
  TRANSIENT_REMINDER_COOLDOWN_MS,
} from "./limits.ts";
import type { Providers } from "./providers.ts";
import { contextTouched } from "./untrusted.ts";
import { originsToCarry } from "./egress-lock.ts";
import { type AddressSources, NO_ADDRESS_SOURCES, seenToCarry } from "./seen-addresses.ts";
import {
  BOT_REPLY_KIND,
  BotHops,
  BotWorkStarters,
  isBotWork,
  maxBotHop,
  type StartedBy,
} from "./bot-hops.ts";
import { startedBy } from "./origin.ts";
import { isSuperseded } from "./worker-epochs.ts";

const context = BACKGROUND_CONTEXT;

/** Model rounds bot work may take per local day, unless `MIPI_DAILY_RUN_CAP` says otherwise. */
export const DEFAULT_DAILY_RUN_CAP = 100;
/** Tool rounds one run of a reminder or a wake may take: the guard against one that loops. */
export const RUN_ROUND_LIMIT = 8;
/** Tool rounds one run with bot work in it may take. */
export const BOT_RUN_ROUND_LIMIT = 20;
/** Confirmed proactive messages kept, and shown to the next reminder so it doesn't repeat itself. */
export const RECENT_SENDS_KEPT = 10;
/** Runs, stops and tool errors kept for reconciliation; far more than are ever waiting at once. */
const RECORDS_KEPT = 100;
/** How much of a failed tool's own words is kept, with room for the fence around a service's. */
const MAX_KEPT_REASON = 320;

export const CAP_NOTICE =
  "Daily round cap reached: bot work stops until tomorrow, unless you raise it in Settings → Usage.";
/** The run cap's Web Push alert (MIPI-134): a fixed phrase. */
export const RUN_CAP_ALERT = "Daily run cap reached";
export const MIXED_FALLBACK = "I didn't produce an answer for your message; send it again.";

/** Why `RoundBudget` ended a run. An older build reads `spend-cap` and `paused` as `run-limit`. */
export type StopReason = "daily-cap" | "run-limit" | "spend-cap" | "paused" | "provider-limit";

export type ProactiveRun = {
  readonly at: number;
  readonly outcome: "sent" | "quiet" | "failed" | "stopped";
};

export type ProactiveState = {
  lastRun?: ProactiveRun;
  /** Proactive inputs (reminder occurrences) admitted and not settled yet. `reminderId` is the opaque source id. */
  pending: Array<{
    submissionId: number;
    reminderId: string;
    instruction: string;
    conversationId: number;
    destination: DeliveryDestination;
    ownerReply?: DeliveryDestination;
    /** The bot assignment this input belongs to, including its steering amendments. */
    assignmentId?: string;
    /**
     * The worker's epoch for its parent when this assignment was admitted (MIPI-157, `worker-epochs.ts`). Once a Stop
     * or Redirect moves it on, the answer is dropped. An older build ignores it.
     */
    assignmentEpoch?: number;
    /**
     * For a worker's answer admitted to its parent (MIPI-157): the worker and the assignments it answers, so a Stop
     * can still take it out of the parent's queue. An older build ignores it.
     */
    answerFrom?: { worker: number; assignments: string[] };
    repeating?: true;
    /**
     * What a notice about this input calls it, when it isn't a reminder (an extension's own wake): "The sign-in to
     * Cloud", say. Absent for a reminder, which is called by its instruction. An older build ignores it.
     */
    label?: string;
  }>;
  /** Recently settled transient failures, used to keep a recurring schedule from readmitting immediately. */
  transientFailures?: Array<{ submissionId: number; reminderId: string; until: number }>;
  /**
   * The inputs of each run that answered with a reminder among them, or with several inputs after tool rounds, by answer
   * entry. `first`: the entry the run began with. Optional: older builds wrote none.
   */
  runs: Array<{
    answer: number;
    inputs: Array<{ submissionId: number; requestId?: string }>;
    first?: number;
  }>;
  /** Inputs whose run `RoundBudget` ended, and why. */
  stopped: Array<{ submissionId: number; reason: StopReason }>;
  /**
   * Failed tools of reminder-only runs, by input, that no later call fixed. `entry` and `call` are where the call is in
   * the transcript: what it was given is read there and not copied. An older build wrote neither and ignores both.
   */
  toolErrors: Array<{
    submissionId: number;
    tool: string;
    reason: string;
    entry?: number;
    call?: string;
    /** Nobody knows whether it did its work. An older build neither writes nor reads it. */
    unknown?: true;
    /** The service a plug call went to, by its own name. An older build neither writes nor reads it. */
    service?: string;
  }>;
  /** The last confirmed proactive messages, oldest first. `chatId` is the door's numeric address (`onDelivered`). */
  recentSends: Array<{ sentAt: number; chatId: number; reminderId: string; snippet: string }>;
  /** Model rounds bot work took on `day` (an older build also counts reminders), and whether that day's notice was sent. */
  cap?: {
    day: string;
    count: number;
    noticeSent: boolean;
    /** How often a changed cap made room again after that day's notice: the next notice needs an id of its own. */
    noticeGen?: number;
  };
  /** The cap in force: the owner's, or else the lane's (`MIPI_DAILY_RUN_CAP`), written by `setRunCap`. */
  limit?: number;
  /** The owner's own cap (MIPI-180), kept over restarts and deploys. Absent: the lane's. An older build ignores it. */
  limitOverride?: number;
};

export const Proactive = defineDoc<ProactiveState>({
  kind: "app.proactive",
  version: 1,
  scope: "session",
  initial: () => ({ pending: [], runs: [], stopped: [], toolErrors: [], recentSends: [] }),
  checkpointWhen: (value) => value.pending.length === 0,
});

export const PROACTIVE_DOC_KIND = "app.proactive";

// ---- The daily cap ----

/** `MIPI_DAILY_RUN_CAP`: a whole number, 0 or more (0 pauses bot work). Anything else is the default. */
export function parseDailyRunCap(value: string | undefined): { cap: number; invalid?: string } {
  if (value === undefined || value.trim() === "") return { cap: DEFAULT_DAILY_RUN_CAP };
  const cap = Number(value.trim());
  return Number.isInteger(cap) && cap >= 0
    ? { cap }
    : { cap: DEFAULT_DAILY_RUN_CAP, invalid: value };
}

/** What the owner makes of the run cap (MIPI-180): a number of rounds, or back to the lane's. */
export type RunCapChange = NonNullable<DailyCapsChange["dailyRunCap"]>;

/**
 * Puts the run cap in force: the owner's own, or else `laneDefault`, with `change` applied first. When a new cap leaves
 * room again after today's notice went out, the next time it is reached tells the owner again. In the caller's commit.
 */
export async function setRunCap(
  tx: Tx,
  laneDefault: number,
  now: number,
  change?: RunCapChange,
): Promise<void> {
  const state = await tx.doc(Proactive);
  if (change !== undefined) {
    switch (change.kind) {
      case "value":
        if (state.limitOverride !== change.value) state.limitOverride = change.value;
        break;
      case "default":
        if (state.limitOverride !== undefined) delete state.limitOverride;
        break;
      default: {
        const _: never = change;
        throw new Error("Unknown run cap change");
      }
    }
  }
  const limit = state.limitOverride ?? laneDefault;
  if (state.limit === limit) return;
  state.limit = limit;
  const { cap } = state;
  if (
    cap?.noticeSent === true &&
    cap.day === capDay(now, (await tx.doc(AgentSettings)).timeZone) &&
    cap.count < limit
  ) {
    cap.noticeSent = false;
    cap.noticeGen = (cap.noticeGen ?? 0) + 1;
  }
}

/** Today's count, started afresh on a new day. */
function today(
  state: ProactiveState,
  now: number,
  zone?: string,
): NonNullable<ProactiveState["cap"]> {
  const day = capDay(now, zone);
  if (state.cap?.day !== day) state.cap = { day, count: 0, noticeSent: false };
  return state.cap;
}

/** Whether today's budget has room for one more model round; changes nothing. */
export function hasRound(state: ProactiveState, now: number, zone?: string): boolean {
  const count = state.cap?.day === capDay(now, zone) ? state.cap.count : 0;
  return count < (state.limit ?? DEFAULT_DAILY_RUN_CAP);
}

/** Counts one model round if today's budget has room; false at the cap, counting nothing. */
export function takeRound(state: ProactiveState, now: number, zone?: string): boolean {
  const cap = today(state, now, zone);
  if (cap.count >= (state.limit ?? DEFAULT_DAILY_RUN_CAP)) return false;
  cap.count += 1;
  return true;
}

/**
 * Today's one cap notice: at `prefer` when the blocked run answers somewhere that can push, otherwise wherever delivery
 * says the owner is. With nobody to tell, nothing is sent and the day isn't marked noticed, so a later blocked run can
 * still tell. A cap of 0 is the owner's own pause, not a cap reached: it tells nothing. In the caller's commit.
 */
export async function noticeCap(
  tx: Tx,
  state: ProactiveState,
  delivery: Delivery,
  prefer: DeliveryDestination | undefined,
  now: number,
): Promise<void> {
  if (state.limit === 0) return;
  const cap = today(state, now, (await tx.doc(AgentSettings)).timeZone);
  if (cap.noticeSent) return;
  if (
    await delivery.tellOwner(
      tx,
      {
        id: noticeId("cap", cap.day, cap.noticeGen),
        text: CAP_NOTICE,
        push: { kind: "notice", label: RUN_CAP_ALERT },
      },
      now,
      prefer,
    )
  ) {
    cap.noticeSent = true;
  }
}

/** The transient retry deadline, if settlement already observed this occurrence. */
export async function transientReminderUntil(
  tx: Tx,
  submissionId: number,
): Promise<number | undefined> {
  return (await tx.doc(Proactive)).transientFailures?.find(
    (entry) => entry.submissionId === submissionId,
  )?.until;
}

/** The last confirmed proactive messages, oldest first, for the next reminder to see (copies). */
export async function recentProactiveSends(
  tx: Tx,
): Promise<Array<{ readonly sentAt: number; readonly snippet: string }>> {
  return (await tx.doc(Proactive)).recentSends.map(({ sentAt, snippet }) => ({ sentAt, snippet }));
}

/**
 * Admits a proactive expectation: the answer to `submissionId` is judged and delivered when it settles, and bot work's
 * first model round is charged to today. Call it in the commit that submitted the input.
 */
export async function expectProactive(
  tx: Tx,
  expectation: {
    readonly submissionId: number;
    readonly sourceId: string;
    readonly instruction: string;
    readonly conversationId: number;
    readonly destination: DeliveryDestination;
    readonly ownerReply?: DeliveryDestination;
    readonly assignmentId?: string;
    readonly assignmentEpoch?: number;
    readonly answerFrom?: { readonly worker: number; readonly assignments: readonly string[] };
    readonly repeating?: true;
    /** What notices call it, when it isn't a reminder (`ProactiveState["pending"][number].label`). */
    readonly label?: string;
  },
  now: number,
): Promise<void> {
  const state = await tx.doc(Proactive);
  if (isBotWork(expectation.sourceId))
    takeRound(state, now, (await tx.doc(AgentSettings)).timeZone);
  state.pending = [
    ...state.pending,
    {
      submissionId: expectation.submissionId,
      reminderId: expectation.sourceId,
      instruction: expectation.instruction,
      conversationId: expectation.conversationId,
      destination: { ...expectation.destination },
      ...(expectation.ownerReply === undefined
        ? {}
        : { ownerReply: { ...expectation.ownerReply } }),
      ...(expectation.repeating ? { repeating: true } : {}),
      ...(expectation.assignmentId === undefined ? {} : { assignmentId: expectation.assignmentId }),
      ...(expectation.assignmentEpoch === undefined
        ? {}
        : { assignmentEpoch: expectation.assignmentEpoch }),
      ...(expectation.answerFrom === undefined
        ? {}
        : {
            answerFrom: {
              worker: expectation.answerFrom.worker,
              assignments: [...expectation.answerFrom.assignments],
            },
          }),
      ...(expectation.label === undefined ? {} : { label: expectation.label }),
    },
  ];
}

/** What a notice calls a proactive input: its own label, or the reminder by its instruction. */
const subjectOf = (input: { readonly instruction: string; readonly label?: unknown }): string =>
  // Stored data an older build may have written: a label that isn't text is no label.
  typeof input.label === "string" ? input.label : reminderSubject(input.instruction);
/** The same as the owner reads it. */
const shownName = (input: Parameters<typeof subjectOf>[0]): string =>
  shownSubject(subjectOf(input));

const bounded = <T>(items: T[]): T[] => items.slice(-RECORDS_KEPT);

// ---- Hooks ----

/** Records the inputs of the run that just answered, before the answer stands. */
export const RecordRun = defineTask<
  Record<string, never>,
  { phase: "record" },
  Record<string, never>
>({
  name: "app.proactive-record-run",
  version: 1,
  initial: () => ({ phase: "record" }),
  phases: {
    record: async (_task, runtime, taskContext) => {
      await runtime.commit(async (tx) => {
        const run = (await tx.doc(LiveDoc, runtime.conversationId)).run;
        const answer = run?.yield?.answer;
        if (run !== undefined && answer !== undefined) {
          const inputs: ProactiveState["runs"][number]["inputs"] = [];
          for (const id of run.inputs) {
            const record = await tx.submission(id);
            inputs.push({
              submissionId: id,
              ...(record?.requestId === undefined ? {} : { requestId: record.requestId }),
            });
          }
          const state = await tx.doc(Proactive);
          const ids = new Set<number>(run.inputs);
          // Nobody waits for a web chat's own answer: its record would only stay behind.
          const awaited = (await pendingSubmissions(tx, connectorsOf(runtime.registry))).some(
            (id) => ids.has(id),
          );
          if (awaited) {
            state.runs = bounded([
              ...state.runs.filter((entry) => entry.answer !== answer),
              { answer, inputs, ...(run.first === undefined ? {} : { first: Number(run.first) }) },
            ]);
          }
        }
        // No decision: the answer stands.
        return { status: "terminal", outcome: { status: "completed", result: {} } };
      }, taskContext);
    },
  },
  abort: async (_task, runtime, taskContext) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      taskContext,
    );
  },
});

/** A call an assistant entry made, by its id. */
function attemptOf(entry: EntryRecord | undefined, callId: string): ToolAttempt | undefined {
  for (const message of entry?.model ?? []) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "toolCall" && part.id === callId) {
        return { name: part.name, args: part.arguments };
      }
    }
  }
  return undefined;
}

/** Records proactive tool failures and budgets fully proactive rounds. */
export const RoundBudget = defineTask<
  {
    readonly results: number[];
    /** The entry whose calls these are. Absent on a task that an older build made. */
    readonly assistant?: number;
    readonly recordOnly?: true;
  },
  { phase: "count" },
  { terminate?: true }
>({
  name: "app.proactive-round-budget",
  version: 1,
  initial: () => ({ phase: "count" }),
  phases: {
    count: async (task, runtime, taskContext) => {
      const { assistant } = task.input;
      const asked =
        assistant === undefined
          ? undefined
          : await runtime.entry(assistant as EntryId, taskContext);
      const failed: Array<Omit<ProactiveState["toolErrors"][number], "submissionId">> = [];
      const worked: ToolAttempt[] = [];
      // A response cut short to read a message (`pauses.ts`) ends in a round of its own that did no work: it is never
      // charged or counted against the run's limit here, though a hold still ends the run.
      let paused = false;
      for (const id of task.input.results) {
        const stored = await runtime.entry(id as never, taskContext);
        const message = stored?.model?.[0];
        if (isPauseResult(message)) paused = true;
        if (message?.role !== "toolResult") continue;
        if (!message.isError) {
          const attempt = attemptOf(asked, message.toolCallId);
          if (attempt !== undefined) worked.push(attempt);
          continue;
        }
        const text = message.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        const service = serviceIn(message.details);
        failed.push({
          tool: message.toolName,
          reason: text.slice(0, MAX_KEPT_REASON) || "failed",
          ...(assistant === undefined ? {} : { entry: assistant, call: message.toolCallId }),
          ...(outcomeUnknown(
            message.details,
            stored !== undefined && ToolResultEntry.is(stored) ? stored.data.diagnostics : [],
          )
            ? { unknown: true as const }
            : {}),
          ...(service === undefined ? {} : { service }),
        });
      }
      // What this round decided, for the diagnostic log after the commit (never the tools' output).
      let stopped: { reason: StopReason; inputs: number } | undefined;
      let recorded = 0;
      await runtime.commit(async (tx) => {
        stopped = undefined;
        recorded = 0;
        const run = (await tx.doc(LiveDoc, runtime.conversationId)).run;
        const inputs = run?.inputs ?? [];
        const state = await tx.doc(Proactive);
        // Before this round's own failures join them: a call never fixes one beside it, which it can't have known of.
        const fixed = await fixedBy(tx, state.toolErrors, new Set<number>(inputs), worked);
        if (fixed.size > 0) state.toolErrors = state.toolErrors.filter((_, at) => !fixed.has(at));
        if (failed.length > 0) {
          recorded = inputs.length;
          state.toolErrors = bounded([
            ...state.toolErrors,
            ...inputs.flatMap((submissionId) =>
              failed.map((error) => ({ submissionId, ...error })),
            ),
          ]);
        }
        if (task.input.recordOnly) {
          return { status: "terminal", outcome: { status: "completed", result: {} } };
        }
        // pi-ledger L7. Rounds are counted here, after each tool round, because `beforeRequest` can't write. The spend
        // cap and a pause are checked here too, with today's spend measured first (M9).
        const now = runtime.now();
        const zone = (await tx.doc(AgentSettings)).timeZone;
        const hold =
          holdOf(await measureSpend(tx, now), now, zone) ??
          (providerHeldUntil(await tx.doc(ProviderLimits), now) === undefined
            ? undefined
            : "provider-limit");
        const ids = new Set<number>(inputs);
        const active = state.pending.filter(({ submissionId }) => ids.has(submissionId));
        const botWork = active.some(({ reminderId }) => isBotWork(reminderId));
        // A run that also answers a reminder or a wake counts, but the cap never ends it: that would end those too.
        const onlyBotWork = botWork && active.every(({ reminderId }) => isBotWork(reminderId));
        // The run's own limit first: a round it won't take is never charged to the day.
        const reason: StopReason | undefined =
          !paused && (run?.turns ?? 0) >= roundLimit(botWork)
            ? "run-limit"
            : hold !== undefined
              ? hold
              : !paused && botWork && !takeRound(state, now, zone) && onlyBotWork
                ? "daily-cap"
                : undefined;
        if (reason === undefined) {
          return { status: "terminal", outcome: { status: "completed", result: {} } };
        }
        state.stopped = bounded([
          ...state.stopped,
          ...inputs.map((submissionId) => ({ submissionId, reason })),
        ]);
        stopped = { reason, inputs: inputs.length };
        return {
          status: "terminal",
          outcome: { status: "completed", result: { terminate: true } },
        };
      }, taskContext);
      const diag = diagOf(runtime.registry);
      for (const event of roundEvents(failed, recorded, stopped, runtime.conversationId)) {
        diag.emit(event);
      }
    },
  },
  abort: async (_task, runtime, taskContext) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      taskContext,
    );
  },
});

/** Which of `errors`, by their place, a call that worked in this round of these inputs' run did right. */
async function fixedBy(
  tx: Tx,
  errors: ProactiveState["toolErrors"],
  inputs: ReadonlySet<number>,
  worked: readonly ToolAttempt[],
): Promise<ReadonlySet<number>> {
  const fixed = new Set<number>();
  if (worked.length === 0) return fixed;
  // One entry can hold several failed calls, and each is stored once for every input of its run.
  const entries = new Map<number, EntryRecord | undefined>();
  for (const [at, { submissionId, entry, call }] of errors.entries()) {
    if (!inputs.has(submissionId) || entry === undefined || call === undefined) continue;
    if (!entries.has(entry)) entries.set(entry, await tx.entry(entry as EntryId));
    const attempt = attemptOf(entries.get(entry), call);
    if (attempt !== undefined && worked.some((later) => fixes(later, attempt))) fixed.add(at);
  }
  return fixed;
}

/** What failed, a sentence each, by the calls themselves where they are known. Not what `changes` tell of already. */
async function failuresOf(
  tx: Tx,
  errors: ProactiveState["toolErrors"],
  changes: readonly ChangeTally[],
): Promise<readonly string[]> {
  const failures: string[] = [];
  const entries = new Map<number, EntryRecord | undefined>();
  for (const { tool, reason, entry, call, unknown, service } of errors) {
    if (entry !== undefined && !entries.has(entry)) {
      entries.set(entry, await tx.entry(entry as EntryId));
    }
    const attempt =
      entry === undefined || call === undefined ? undefined : attemptOf(entries.get(entry), call);
    const asked = withService(attempt ?? { name: tool, args: undefined }, service);
    if (unknown === true && toldAsUncertain(asked, changes)) continue;
    const words = tool.replace(/[_.-]+/g, " ").trim();
    failures.push(
      failedCall(
        asked,
        reason === "failed" ? "" : reason,
        `${words.slice(0, 1).toUpperCase()}${words.slice(1)}`,
      ),
    );
  }
  return failureLines(failures);
}

/** Tool rounds a run may take, by whether it has bot work in it. */
const roundLimit = (botWork: boolean): number => (botWork ? BOT_RUN_ROUND_LIMIT : RUN_ROUND_LIMIT);

/** What gate a stop reason is, for `gate.held`; `run-limit` is the run's own limit, not a gate. */
const GATE_OF: Readonly<Record<StopReason, string | undefined>> = {
  "daily-cap": "run-cap",
  "spend-cap": "spend-cap",
  paused: "paused",
  "provider-limit": "provider-limit",
  "run-limit": undefined,
};

/** A round's diagnostic events: failed tools by name only, and why the run was ended. */
function roundEvents(
  failed: readonly { readonly tool: string }[],
  recorded: number,
  stopped: { readonly reason: StopReason; readonly inputs: number } | undefined,
  conversationId: number,
): DiagInput[] {
  const events: DiagInput[] = [];
  if (failed.length > 0 && recorded > 0) {
    const tools = [...new Set(failed.map(({ tool }) => tool))].join(", ");
    events.push({
      level: "warn",
      source: "gate",
      kind: "proactive.tool_error",
      outcome: "fault",
      summary: `A proactive run's tool failed: ${tools}`,
      convId: conversationId,
      detail: { tools, failed: failed.length, inputs: recorded },
    });
  }
  if (stopped !== undefined) {
    const gate = GATE_OF[stopped.reason];
    if (gate !== undefined) {
      events.push({
        level: "info",
        source: "gate",
        kind: "gate.held",
        outcome: "held",
        summary: `A proactive run is held by the ${gate} gate`,
        convId: conversationId,
        detail: { gate, at: "round" },
      });
    }
    events.push({
      level: stopped.reason === "run-limit" ? "warn" : "info",
      source: "gate",
      kind: "proactive.terminated",
      outcome: "held",
      summary: `A proactive run was ended (${stopped.reason})`,
      convId: conversationId,
      detail: { reason: stopped.reason, inputs: stopped.inputs },
    });
  }
  return events;
}

/** Match proactive work to the live run, including bot work grouped with a door input. */
async function proactiveRunKind(api: HookApi): Promise<"only" | "mixed-bot" | "mixed" | "none"> {
  const inputs = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.inputs ?? [];
  if (inputs.length === 0) return "none";
  const pending = (await api.snapshot(Proactive, context))?.pending ?? [];
  const inputIds = new Set<number>(inputs);
  const active = pending.filter(({ submissionId }) => inputIds.has(submissionId));
  if (active.length === inputs.length) return "only";
  if (active.some(({ reminderId }) => isBotWork(reminderId))) return "mixed-bot";
  return active.length > 0 ? "mixed" : "none";
}

/**
 * Whether the running answer goes somewhere besides its chat (MIPI-157): to a parent bot, or to a door that pushes it or
 * whose client reads it back. Whoever gets it there gets the run's last message alone, so its text is never cut
 * (`pauses.ts`). Bot work and reminders whose answer stays in the chat don't count.
 */
export async function answerLeavesChat(
  api: Pick<HookApi, "snapshot" | "conversationId">,
  { awaited, delivery }: Pick<Connectors, "awaited" | "delivery">,
): Promise<boolean> {
  const inputs = new Set<number>(
    (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.inputs ?? [],
  );
  if (inputs.size === 0) return false;
  const pending = (await api.snapshot(Proactive, context))?.pending ?? [];
  if (
    pending.some(
      ({ submissionId, destination }) => inputs.has(submissionId) && delivery.canPush(destination),
    )
  )
    return true;
  for (const isAwaited of awaited) if (await isAwaited(api, inputs)) return true;
  return false;
}

/** Whether a message may have joined the run after a tool round (`saidMidRun`): it took one, for several inputs. */
async function mayHaveBeenJoined(api: HookApi): Promise<boolean> {
  const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
  return run !== undefined && run.turns > 0 && run.inputs.length > 1;
}

export const proactiveExtension = defineExtension({
  name: "proactive",
  tasks: [RecordRun, RoundBudget],
  hooks: [
    hook(GenerationTask, {
      onYield: async (_answer, api) =>
        (await proactiveRunKind(api)) !== "none" || (await mayHaveBeenJoined(api))
          ? { kind: "tasks" as const, tasks: [hookTask(RecordRun, {})] }
          : undefined,
      afterTools: async (assistant, results, api) => {
        const kind = await proactiveRunKind(api);
        const round = { results: results.map(Number), assistant: Number(assistant) };
        if (kind === "only") return { tasks: [hookTask(RoundBudget, round)] };
        if (kind === "mixed-bot")
          return { tasks: [hookTask(RoundBudget, { ...round, recordOnly: true })] };
        return undefined;
      },
    }),
  ],
});

// ---- Replies ----

/** The visible text of an answer entry: its text parts, without thinking. */
export function answerText(entry: EntryRecord | undefined): string {
  const message = entry?.model?.find((candidate) => candidate.role === "assistant");
  if (message === undefined || message.role !== "assistant") return "";
  return visibleAnswer(
    message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
  );
}

/**
 * What the model said to messages that joined a run before the run's answer (MIPI-157, section 1b): it answers a side
 * question beside its next tool call and works on, and only the answer itself is delivered. A door that can only push
 * gets these with it, or the side answer would never arrive there. Everything said from the first such message on, since
 * which part answers which message can't be read off the text. `first` is where the run began: a message placed there,
 * before the model said anything, started the run.
 */
async function saidMidRun(
  tx: Tx,
  inputs: readonly PendingInput[],
  first: number | undefined,
  answer: number,
): Promise<string[]> {
  if (first === undefined || inputs.length === 0) return [];
  const placed = new Set<number>();
  for (const { submissionId } of inputs) {
    const entry = (await tx.submission(submissionId as SubmissionId))?.entry;
    if (entry !== undefined) placed.add(Number(entry));
  }
  const said: string[] = [];
  let begun = false;
  let joined = false;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      {
        conversationId: inputs[0]!.conversationId as ConversationId,
        minEntryId: first as EntryId,
        maxEntryId: (answer - 1) as EntryId,
        order: "ascending",
      },
      RAW_ENTRY_BATCH,
      cursor,
    );
    for (const entry of page.items) {
      if (begun && placed.has(Number(entry.id))) joined = true;
      const message = entry.model?.[0];
      // A failed or cut-off response isn't something it said: the retry says it again.
      if (message?.role !== "assistant" || message.stopReason !== "toolUse") continue;
      begun = true;
      // Cut short to read a message: a piece of the chat's own answer, never something said to this one.
      if (isPause(message)) continue;
      const text = joined ? answerText(entry).trim() : "";
      if (text.length > 0 && !isNoSend(text)) said.push(text);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return said;
}

/**
 * Whether an answer already holds what was said earlier, as whole lines of its own. Never by a looser match: a short
 * side answer ("No") is also part of other words ("Note"), and losing it is worse than saying something twice.
 */
function repeats(answer: string, part: string): boolean {
  const lines = (value: string) =>
    value
      .trim()
      .split("\n")
      .map((line) => `${line.trim()}\n`)
      .join("");
  return `\n${lines(answer)}`.includes(`\n${lines(part)}`);
}

type Settled =
  | {
      readonly source: "direct";
      readonly input: PendingInput;
      readonly record: SettledRecord;
    }
  | {
      readonly source: "proactive";
      readonly input: ProactiveState["pending"][number];
      readonly record: SettledRecord;
    };

type SettledRecord =
  | { readonly status: "done"; readonly answer: number }
  | { readonly status: "unanswered"; readonly reason: string; readonly detail?: string };

async function settledRecord(tx: Tx, submissionId: number): Promise<SettledRecord | "open"> {
  const stored = await tx.submission(submissionId as SubmissionId);
  const record = stored?.type === "input" ? stored : undefined;
  if (record === undefined) return { status: "unanswered", reason: "its record is gone" };
  switch (record.status) {
    case "queued":
    case "placed":
      return "open";
    case "done":
      return { status: "done", answer: record.answer };
    case "unanswered":
      return {
        status: "unanswered",
        reason: record.reason,
        ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
      };
    default: {
      const _: never = record;
      throw new Error("Unknown submission status");
    }
  }
}

/** Every input waiting for a delivered answer: the doors' and the reminders'. */
export async function pendingSubmissions(tx: Tx, connectors: Connectors): Promise<number[]> {
  const ids: number[] = [];
  for (const source of connectors.pending) {
    for (const { submissionId } of await source.readPending(tx)) ids.push(submissionId);
  }
  for (const { submissionId } of (await tx.doc(Proactive)).pending) ids.push(submissionId);
  return ids;
}

/**
 * Turns every settled input a door expects an answer for, and every settled reminder, into messages, in the commit
 * that clears them. Returns whether anything changed. Destinations that can't push (the web) get nothing: their
 * answer is in the transcript.
 *
 * - An answer to a door's input goes to its destination once, as an answer, after what the model said to messages that
 *   joined the run before it (`saidMidRun`); `NO_SEND` or an empty one there means the model produced nothing for the
 *   owner, so the owner is told so.
 * - A reminder in a reminder-only run sends its answer to its destination, unless the answer is `NO_SEND` and no tool
 *   failed for good. Such a tool always sends a notice, with any real answer; one that the bot then got right doesn't
 *   (MIPI-239), nor does a change whose line says that it may not have gone through (MIPI-240). A run whose inputs
 *   weren't recorded is never quiet.
 * - A reminder in a mixed run is answered like the message beside it, once per destination.
 * - A reminder whose run changed something is never quiet: without an answer a line says what, once per run and
 *   destination (MIPI-236). An answer gets one only for a change that may not have gone through (MIPI-241).
 * - A stopped run sends today's cap notice (`daily-cap`, `spend-cap`) or a notice for that reminder (`run-limit`).
 * - Inputs that ended without an answer get one notice per destination and conversation.
 */
export async function reconcileAnswers(
  tx: Tx,
  now: number,
  connectors: Connectors,
  providers?: Providers,
  /** Collects a `proactive.settled` event per settled reminder, for the caller to emit once the commit stands. */
  events?: DiagInput[],
  /** The composition's untrusted tools: a bot's answer carries whether its chat could still see them (MIPI-119). */
  untrustedTools: ReadonlySet<string> = new Set(),
  /**
   * Whether the owner is looking at MiPi now (MIPI-134). When not, a reminder or wake whose answer stays in a web
   * transcript is alerted by the doors that alert (Web Push): redacted, never as a message, never in another chat.
   */
  watched: () => boolean = () => true,
  /** Where addresses come from: a bot's answer takes along those in it that its chat had seen (MIPI-202). */
  addressSources: AddressSources = NO_ADDRESS_SOURCES,
): Promise<boolean> {
  const { delivery, origins } = connectors;
  const sources: Array<{
    readonly source: Connectors["pending"][number];
    readonly inputs: readonly PendingInput[];
  }> = [];
  for (const source of connectors.pending) {
    sources.push({ source, inputs: await source.readPending(tx) });
  }
  const proactive = await tx.doc(Proactive);
  if (sources.every(({ inputs }) => inputs.length === 0) && proactive.pending.length === 0) {
    return false;
  }

  const settled: Settled[] = [];
  const settledDirect: Array<{ source: Connectors["pending"][number]; ids: Set<number> }> = [];
  for (const { source, inputs } of sources) {
    const ids = new Set<number>();
    for (const input of inputs) {
      const record = await settledRecord(tx, input.submissionId);
      if (record === "open") continue;
      ids.add(input.submissionId);
      settled.push({
        source: "direct",
        input: { ...input, destination: { ...input.destination } },
        record,
      });
    }
    if (ids.size > 0) settledDirect.push({ source, ids });
  }
  const keptPending: ProactiveState["pending"] = [];
  for (const input of proactive.pending) {
    const record = await settledRecord(tx, input.submissionId);
    if (record === "open") keptPending.push(input);
    else settled.push({ source: "proactive", input: JSON.parse(JSON.stringify(input)), record });
  }
  if (settled.length === 0) return false;

  const stopOf = new Map(
    proactive.stopped.map(({ submissionId, reason }) => [submissionId, reason]),
  );
  const errorsOf = (submissionId: number) =>
    proactive.toolErrors.filter((error) => error.submissionId === submissionId);
  // A batch settles at one time. Use admission order to break ties across answer and failure groups.
  let latestSubmission = -1;
  const recordOutcome = (
    input: ProactiveState["pending"][number],
    outcome: ProactiveRun["outcome"],
    reason?: string,
  ) => {
    events?.push(settledEvent(input, outcome, isBot(input), reason));
    const { submissionId } = input;
    if (submissionId <= latestSubmission) return;
    latestSubmission = submissionId;
    proactive.lastRun = { at: now, outcome };
  };
  const send = (destination: DeliveryDestination, message: DeliveryMessage) =>
    delivery.send(tx, destination, message, now);
  const noted = await tx.doc(RunChanges);
  /** What one settled run changed, for its reminders. Undefined when it changed nothing. */
  type Changed = {
    readonly key: string;
    readonly changes: readonly ChangeTally[];
    /** For under a notice of MiPi's own. */
    readonly line: string;
    /** For under the bot's answer, which tells the rest itself (MIPI-241). Often empty. */
    readonly warning: string;
    /** For a message of its own: it names the reminders that were in the run when it changed something. */
    readonly alone: string;
    /** The inputs that were. One that only waited behind the run, or joined it later, isn't here. */
    readonly inputs: ReadonlySet<number>;
    /** The destinations that have the line already. */
    readonly told: Set<string>;
  };
  /** The transcript's own copies of the lines. Appended last: a commit can't read a table after it wrote one. */
  const entries: ChangeEntry[] = [];
  /** Whether the owner reads the answer to it: everything but work for another bot, whose answer goes to that bot. */
  const forOwner = (input: ProactiveState["pending"][number]) =>
    input.destination.kind !== BOT_REPLY_KIND;
  const nameOf = async (conversationId: number) =>
    botSubject((await tx.doc(ConversationMeta, conversationId as ConversationId)).name);
  const changedBy = async (
    items: readonly Settled[],
    answer?: number,
  ): Promise<Changed | undefined> => {
    const reminders = items.flatMap((item) =>
      item.source === "proactive" && forOwner(item.input) ? [item.input] : [],
    );
    const {
      tallies: changes,
      inputs: took,
      by,
    } = changesOf(noted.changes, new Set(reminders.map(({ submissionId }) => submissionId)));
    const inputs = reminders.filter(({ submissionId }) => took.has(submissionId));
    const first = inputs[0];
    if (first === undefined) return undefined;
    const conversationId = first.conversationId as ConversationId;
    // A reminder by its words; an answer that brought changes, or led to some, by the bot that made them.
    const reminded = inputs.filter((input) => !isBot(input)).map(subjectOf);
    const bots = new Set<string>();
    for (const name of by) {
      if (name !== undefined) bots.add(name);
      else if (reminded.length === 0) bots.add(await nameOf(conversationId));
    }
    const subject = [...reminded, ...(bots.size === 0 ? [] : [[...bots].join(" and ")])].join(", ");
    if ((await tx.conversation(conversationId)) !== undefined) {
      entries.push({
        conversationId,
        data: { subject, changes, ...(answer === undefined ? {} : { answer }) },
      });
    }
    return {
      key: answer === undefined ? `run:${first.submissionId}` : `answer:${answer}`,
      changes,
      line: changeLine(changes),
      warning: warningLine(changes),
      alone: changesAlone({ subject, changes }),
      inputs: took,
      told: new Set(),
    };
  };
  /** `text` with the run's line after it, the first time this destination hears of the run. `answered`: it is an answer. */
  const withLine = (
    changed: Changed | undefined,
    destination: DeliveryDestination,
    text: string,
    answered = false,
  ): string => {
    const identity = delivery.identity(destination);
    if (changed === undefined || changed.told.has(identity)) return text;
    changed.told.add(identity);
    const line = answered ? changed.warning : changed.line;
    return line === "" ? text : `${text}\n\n${line}`;
  };
  /** The line by itself, wherever a reminder of the run answers and no message took it along. */
  const tellRest = async (changed: Changed | undefined, items: readonly Settled[]) => {
    if (changed === undefined) return;
    for (const item of items) {
      if (item.source !== "proactive" || !changed.inputs.has(item.input.submissionId)) continue;
      if (!forOwner(item.input)) continue;
      const destination = pushable(item.input.destination);
      if (destination === undefined) continue;
      const identity = delivery.identity(destination);
      if (changed.told.has(identity)) continue;
      changed.told.add(identity);
      await send(destination, {
        id: `changes:${changed.key}:${keyOf(destination)}`,
        text: changed.alone,
      });
    }
  };
  /** Alerts for a reminder whose answer, or line, is in a web transcript, while nobody is looking. */
  const alertWeb = async (input: ProactiveState["pending"][number], key: string) => {
    if (watched()) return;
    await delivery.notify(
      tx,
      `${key}:${delivery.identity(input.destination)}`,
      {
        // A labelled wake (an extension's, such as a sign-in's return) is no reminder (MIPI-142).
        kind: isBot(input) || typeof input.label === "string" ? "activity" : "reminder",
        conversationId: input.conversationId,
      },
      now,
    );
  };
  /**
   * The same for one whose run ended without an answer: only for what it changed, or a tool that failed. The owner's own
   * pause stops a run without a word, unless it had changed something.
   */
  const alertStopped = async (
    input: ProactiveState["pending"][number],
    stop: StopReason | undefined,
    changed: Changed | undefined,
  ) => {
    if (!forOwner(input) || pushable(input.destination) !== undefined) return;
    const failed = !isBot(input) && stop !== "paused" && errorsOf(input.submissionId).length > 0;
    // One alert for a run, however many reminders it answered.
    if (changed !== undefined || failed)
      await alertWeb(input, `stopped:${changed?.key ?? input.submissionId}`);
  };
  /** A destination's part of a message id, kept as 0.1.0-beta.1 built it (Telegram: the chat id). */
  const keyOf = (destination: DeliveryDestination) => delivery.key(destination);
  const spend = await tx.doc(Spend);
  const pushable = (destination: DeliveryDestination) =>
    delivery.canPush(destination) ? destination : undefined;
  const isBot = (input: ProactiveState["pending"][number]) => isBotWork(input.reminderId);
  const ownerReply = (input: ProactiveState["pending"][number]) =>
    input.destination.kind === BOT_REPLY_KIND ? input.ownerReply : pushable(input.destination);
  /** A worker's assignment its parent stopped or redirected since (MIPI-157): its answer goes nowhere. */
  const superseded = (input: ProactiveState["pending"][number]) =>
    input.destination.kind === BOT_REPLY_KIND
      ? isSuperseded(tx, {
          worker: input.conversationId,
          parent: input.destination.conversationId,
          epoch: input.assignmentEpoch,
        })
      : Promise.resolve(false);
  /**
   * Which worker, assignment and epoch a message to the parent comes from (MIPI-157): on every message a worker's
   * assignment sends back, its answer or a notice, so a later Stop or Redirect purges or drops it like an answer.
   */
  const botAssignmentOf = (
    input: ProactiveState["pending"][number],
    alsoAnswers: readonly string[] = [],
  ): Pick<DeliveryMessage, "botAssignment"> =>
    input.destination.kind !== BOT_REPLY_KIND || input.assignmentEpoch === undefined
      ? {}
      : {
          botAssignment: {
            from: input.conversationId,
            epoch: input.assignmentEpoch,
            ...(input.assignmentId === undefined ? {} : { assignmentId: input.assignmentId }),
            ...(alsoAnswers.length === 0 ? {} : { alsoAnswers }),
          },
        };
  /** Who started these inputs, for a message back to the bot that sent them (MIPI-246). */
  const starterFor = async (
    submissionIds: readonly number[],
  ): Promise<{ readonly startedBy?: StartedBy }> => {
    const starter = startedBy(await origins.inputsOf(tx, submissionIds));
    return starter === undefined ? {} : { startedBy: starter };
  };
  /**
   * What was changed in work handed over by other bots (MIPI-246), by the way back to the owner: the asking chat and the
   * chat the owner asked from. A change goes the way of an input that was in its run, one a reminder started before any
   * other, since that is who it is for. Not one an input of the owner's own chat was in the run for, which tells it.
   */
  type HandedChanges = {
    readonly input: ProactiveState["pending"][number];
    readonly changes: CarriedChange[];
  };
  const routeOf = ({ destination, ownerReply }: ProactiveState["pending"][number]): string =>
    `${delivery.identity(destination)}${ownerReply === undefined ? "" : `:${delivery.identity(ownerReply)}`}`;
  const handedChanges = async (items: readonly Settled[]): Promise<Map<string, HandedChanges>> => {
    const routes = new Map<string, HandedChanges>();
    const inputs = items.flatMap((item) => (item.source === "proactive" ? [item.input] : []));
    const ours = new Set(inputs.filter(forOwner).map(({ submissionId }) => submissionId));
    const handed = inputs.filter((input) => !forOwner(input));
    const ids = new Set(handed.map(({ submissionId }) => submissionId));
    const theirs = noted.changes.filter(
      (change) =>
        change.inputs.some((id) => ids.has(id)) && !change.inputs.some((id) => ours.has(id)),
    );
    if (theirs.length === 0) return routes;
    const starters = await tx.doc(BotWorkStarters);
    for (const { call, service, tool, action, outcome, by, inputs: ran } of theirs) {
      const took = handed.filter(({ submissionId }) => ran.includes(submissionId));
      const input =
        took.find(({ submissionId }) => starters[submissionId] === "owner-automated") ?? took[0]!;
      const route = routeOf(input);
      const change: CarriedChange = {
        call,
        service,
        tool,
        outcome,
        by: by ?? (await nameOf(input.conversationId)),
        ...(action === undefined ? {} : { action }),
      };
      const known = routes.get(route);
      if (known === undefined) routes.set(route, { input, changes: [change] });
      else known.changes.push(change);
    }
    return routes;
  };
  /** Tells what was changed for another bot whose answer won't bring it to the owner. */
  const tellHanded = async (handed: ReadonlyMap<string, HandedChanges>) => {
    for (const { input, changes } of handed.values()) {
      const entry = await tellCarried(
        tx,
        delivery,
        { chat: Number(input.destination.conversationId), ownerReply: input.ownerReply, changes },
        watched,
        now,
      );
      if (entry !== undefined) entries.push(entry);
    }
  };
  /** The other live assignments of the same worker and parent that one answer covers: a run can answer several together. */
  const alsoAnswered = async (
    input: ProactiveState["pending"][number],
    group: readonly Settled[],
  ): Promise<string[]> => {
    const ids = new Set<string>();
    for (const item of group) {
      if (item.source !== "proactive") continue;
      const { assignmentId, conversationId, destination } = item.input;
      if (conversationId !== input.conversationId) continue;
      if (assignmentId === undefined || assignmentId === input.assignmentId) continue;
      if (destination.kind !== BOT_REPLY_KIND) continue;
      if (destination.conversationId !== input.destination.conversationId) continue;
      if (!(await superseded(item.input))) ids.add(assignmentId);
    }
    return [...ids];
  };
  /** Tells what a stopped run owes for one input; `group` is what the run answered, and `told` who knows already. */
  const stopNotice = async (
    input: ProactiveState["pending"][number],
    reason: StopReason,
    group: readonly Settled[],
    told: Set<string>,
    changed: Changed | undefined,
  ) => {
    const prefer = ownerReply(input);
    switch (reason) {
      case "daily-cap":
        await noticeCap(tx, proactive, delivery, prefer, now);
        return;
      case "spend-cap":
        await noticeSpend(tx, spend, delivery, prefer, now);
        return;
      case "provider-limit":
        await tellProviderLimit(tx, delivery, prefer, now);
        return;
      case "paused":
        // The owner paused MiPi: the run stops without a word.
        return;
      case "run-limit": {
        const rounds = roundLimit(
          group.some((item) => item.source === "proactive" && isBot(item.input)),
        );
        if (isBot(input)) {
          const notice = {
            id: `bot-run-limit:${input.submissionId}`,
            text: `The bot's work stopped after ${rounds} rounds.`,
          };
          // One run can answer several assignments: the owner hears of it once in each chat the work came from.
          const chat = `${input.conversationId}:${prefer === undefined ? "" : delivery.identity(prefer)}`;
          if (!told.has(`owner:${chat}`)) {
            told.add(`owner:${chat}`);
            await delivery.tellOwner(tx, notice, now, prefer);
          }
          // The parent too, or it would wait for an answer that never comes (MIPI-213). Once per parent and owner
          // chat, as an answer goes: reading it is a turn of the parent's own.
          if (input.destination.kind !== BOT_REPLY_KIND) return;
          const parent = `parent:${delivery.identity(input.destination)}:${chat}`;
          if (told.has(parent)) return;
          told.add(parent);
          await send(input.destination, {
            ...notice,
            // The highest hop of the run, as an answer carries: this one notice may stand for several assignments.
            botHop: await maxBotHop(
              tx,
              group.map((item) => item.input),
            ),
            ...(prefer === undefined ? {} : { ownerReply: prefer }),
            // The weakest of the work it is about: everything from this parent in the run.
            ...(await starterFor(
              group.flatMap((item) =>
                item.input.destination.kind === BOT_REPLY_KIND &&
                item.input.conversationId === input.conversationId &&
                item.input.destination.conversationId === input.destination.conversationId
                  ? [item.input.submissionId]
                  : [],
              ),
            )),
            ...botAssignmentOf(input, await alsoAnswered(input, group)),
          });
          return;
        }
        if (prefer !== undefined) {
          await send(prefer, {
            id: `run-limit:${input.submissionId}`,
            text: withLine(changed, prefer, `${shownName(input)} stopped after ${rounds} rounds.`),
          });
        }
        return;
      }
      default: {
        const _: never = reason;
        throw new Error("Unknown stop reason");
      }
    }
  };

  // Answered: one judgement per answer, over every input it answered.
  const groups = new Map<number, Settled[]>();
  const unanswered: Array<Settled & { record: { status: "unanswered" } }> = [];
  for (const item of settled) {
    if (item.record.status === "done") {
      groups.set(item.record.answer, [...(groups.get(item.record.answer) ?? []), item]);
    } else {
      unanswered.push(item as Settled & { record: { status: "unanswered" } });
    }
  }
  for (const [answer, group] of groups) {
    const text = answerText(await tx.entry(answer as never));
    const quiet = isNoSend(text) || text.length === 0;
    const run = proactive.runs.find((entry) => entry.answer === answer);
    const reminderOnly =
      run !== undefined &&
      run.inputs.length > 0 &&
      run.inputs.every(({ requestId }) => origins.originOf(requestId).automated);
    const answered = new Set<string>();
    const told = new Set<string>();
    // A run that `RoundBudget` ended has its last tool calls as its answer: there is nothing to put a line under.
    const cut = group.some(({ input }) => stopOf.has(input.submissionId));
    const changed = await changedBy(group, cut ? undefined : answer);
    // Taken along by the first answer that goes back the same way; told here when none does.
    const handed = await handedChanges(group);
    for (const item of group) {
      if (item.source !== "direct") continue;
      const destination = pushable(item.input.destination);
      if (destination === undefined) continue;
      const identity = delivery.identity(destination);
      if (answered.has(identity)) continue;
      answered.add(identity);
      // `NO_SEND` is never an answer to the owner; an empty answer in a mixed run isn't one either.
      const nothing = isNoSend(text) || (text.length === 0 && group.length > 1);
      const said = await saidMidRun(
        tx,
        group.flatMap((other) =>
          other.source === "direct" && delivery.identity(other.input.destination) === identity
            ? [other.input]
            : [],
        ),
        run?.first,
        answer,
      );
      const parts = [
        ...said.filter((part) => !repeats(text, part)),
        ...(nothing || (text.length === 0 && said.length > 0) ? [] : [text]),
      ];
      await send(destination, {
        id: `answer:${answer}:${keyOf(destination)}`,
        text: withLine(
          changed,
          destination,
          parts.length === 0 ? MIXED_FALLBACK : parts.join("\n\n"),
          parts.length > 0,
        ),
      });
    }
    for (const item of group) {
      if (item.source !== "proactive") continue;
      const { input } = item;
      // Only for a reminder that was in the run when it changed something: one that joined later changed nothing. The
      // owner's own message, above, has the line whenever it shares the answer.
      const own = forOwner(input) && changed?.inputs.has(input.submissionId) ? changed : undefined;
      if (await superseded(input)) {
        recordOutcome(input, "stopped", "superseded");
        continue;
      }
      const stop = stopOf.get(input.submissionId);
      if (stop !== undefined) {
        recordOutcome(input, "stopped", stop);
        // Only reminder-only runs are stopped; the run ended on a tool call, with no answer of its own (and no
        // `onYield`, so no run record). The notice is the whole message.
        await stopNotice(input, stop, group, told, own);
        await alertStopped(input, stop, own);
        continue;
      }
      const errors = reminderOnly || isBot(input) ? errorsOf(input.submissionId) : [];
      let outcome: ProactiveRun["outcome"] = "sent";
      if (errors.length > 0) outcome = "failed";
      else if (reminderOnly && isNoSend(text) && own === undefined) outcome = "quiet";
      recordOutcome(input, outcome, errors.length > 0 ? "tool-error" : undefined);
      const destination = pushable(input.destination);
      if (destination === undefined) {
        // Its answer is in a web transcript: with nobody looking, an alert says there is something to read.
        // Whatever it answered, a failed tool or a change is something to read (MIPI-236).
        if (own !== undefined || (!isBot(input) && (!quiet || errors.length > 0))) {
          await alertWeb(input, `answer:${answer}`);
        }
        continue;
      }
      const identity = delivery.identity(destination);
      const id = `answer:${answer}:${keyOf(destination)}`;
      if (destination.kind === BOT_REPLY_KIND) {
        if (reminderOnly && isNoSend(text) && errors.length === 0) continue;
        const route =
          input.ownerReply === undefined ? "" : `:${delivery.identity(input.ownerReply)}`;
        if (answered.has(identity + route)) continue;
        answered.add(identity + route);
        const takes = handed.get(identity + route);
        handed.delete(identity + route);
        const tools = [...new Set(errors.map(({ tool }) => tool))].join(", ");
        const notice =
          errors.length > 0
            ? `The bot hit a failed tool (${tools}): ${errors[0]!.reason}`
            : undefined;
        await send(destination, {
          id: id + route,
          text: quiet
            ? (notice ?? "The bot produced no answer.")
            : notice === undefined
              ? text
              : `${notice}\n\n${text}`,
          botHop: await maxBotHop(tx, run?.inputs ?? group.map(({ input }) => input)),
          ...(input.ownerReply === undefined ? {} : { ownerReply: input.ownerReply }),
          // Every input of the run counts, the relay's beside it too. One that wasn't recorded is nobody's.
          ...(await starterFor(run?.inputs.map(({ submissionId }) => submissionId) ?? [])),
          // What the answering bot's chat holds goes with its answer (MIPI-119): read now, as it answered.
          ...((await contextTouched(tx, input.conversationId as ConversationId, untrustedTools))
            ? { tainted: true as const }
            : {}),
          ...(await originsToCarry(tx, input.conversationId as ConversationId)),
          ...(await seenToCarry(tx, input.conversationId as ConversationId, addressSources, text)),
          ...(takes === undefined ? {} : { changes: takes.changes }),
          ...botAssignmentOf(input, await alsoAnswered(input, group)),
        });
        continue;
      }
      if (!reminderOnly) {
        // Mixed, or not recorded: answered like a message, once per destination, never quietly.
        if (answered.has(identity)) continue;
        answered.add(identity);
        await send(destination, {
          id,
          text: withLine(own, destination, quiet ? MIXED_FALLBACK : text, !quiet),
        });
        continue;
      }
      // A change that may not have gone through says so in its own line, and isn't told as a failed tool too.
      const failures = await failuresOf(tx, errors, own?.changes ?? []);
      if (failures.length > 0) {
        const subject = isBot(input) ? "The bot follow-up" : subjectOf(input);
        const notice = failedText(subject, failures);
        await send(destination, {
          id: `tool-error:${input.submissionId}`,
          text: withLine(own, destination, quiet ? notice : `${notice}\n\n${text}`, !quiet),
        });
        continue;
      }
      if (isNoSend(text)) continue;
      if (text.length === 0) {
        // Thinking only, or nothing: a reminder is never dropped without a word.
        await send(destination, {
          id: `empty:${input.submissionId}`,
          text: withLine(
            own,
            destination,
            isBot(input)
              ? "The bot follow-up produced no answer."
              : `${shownName(input)} ran but produced no answer.`,
          ),
        });
        continue;
      }
      await send(destination, {
        id,
        text: withLine(own, destination, text, true),
        // A reminder's answer joins the recent sends its next occurrences read; a labelled wake isn't a reminder's.
        ...(isBot(input) || typeof input.label === "string"
          ? {}
          : { proactive: { sourceId: input.reminderId } }),
      });
    }
    await tellRest(changed, group);
    await tellHanded(handed);
  }

  // Unanswered: a stopped reminder's notice, or one failure notice per destination and conversation.
  const failures = new Map<
    string,
    {
      destination: DeliveryDestination;
      first: number;
      reason: string;
      notice?: string;
      reminder?: string;
      changed?: Changed;
    }
  >();
  // A chat has one run at a time, so what its unanswered reminders changed is one run's.
  const cutShort = new Map<number, { items: Settled[]; changed?: Changed }>();
  for (const item of unanswered) {
    const { conversationId } = item.input;
    const chat = cutShort.get(conversationId) ?? { items: [] };
    chat.items.push(item);
    cutShort.set(conversationId, chat);
  }
  for (const chat of cutShort.values()) {
    const changed = await changedBy(chat.items);
    if (changed !== undefined) chat.changed = changed;
    await tellHanded(await handedChanges(chat.items));
  }
  const toldUnanswered = new Set<string>();
  for (const item of unanswered) {
    const its = cutShort.get(item.input.conversationId)?.changed;
    // Only an input of the run that changed something: another may have waited behind it. Never work for another bot
    // that shared the run: that bot's notice is no place for the owner's line.
    const changed =
      (item.source === "direct" || forOwner(item.input)) &&
      its?.inputs.has(item.input.submissionId) === true
        ? its
        : undefined;
    if (
      item.source === "proactive" &&
      isBot(item.input) &&
      (item.record.reason === "aborted" || item.record.reason === "withdrawn")
    ) {
      // Quiet, but for what it changed or brought (`tellRest`, below).
      await alertStopped(item.input, undefined, changed);
      recordOutcome(item.input, "stopped", item.record.reason);
      continue;
    }
    if (item.source === "proactive" && (await superseded(item.input))) {
      recordOutcome(item.input, "stopped", "superseded");
      continue;
    }
    const stop = item.source === "proactive" ? stopOf.get(item.input.submissionId) : undefined;
    if (item.source === "proactive") {
      await alertStopped(item.input, stop, changed);
      recordOutcome(
        item.input,
        stop === undefined ? "failed" : "stopped",
        stop ?? item.record.reason,
      );
    }
    if (item.source === "proactive" && stop !== undefined) {
      // `unanswered` spans every chat: only what this chat's run was stopped with stands for the run.
      // Work cancelled since stays in: it was part of the run, so it counts for the run's limit and its hop.
      const stoppedWith = unanswered.filter(
        (other) =>
          other.source === "proactive" &&
          other.input.conversationId === item.input.conversationId &&
          stopOf.get(other.input.submissionId) === stop,
      );
      await stopNotice(item.input, stop, stoppedWith, toldUnanswered, changed);
      continue;
    }
    const destination = pushable(item.input.destination);
    const notice =
      item.record.reason === "model_error"
        ? await settledLimit(tx, providers, item.record.detail, now)
        : undefined;
    if (item.source === "proactive" && isBot(item.input)) {
      const { input, record } = item;
      const prefer = ownerReply(input);
      if (
        notice?.limit.kind === "usage" &&
        (await tellProviderLimit(tx, delivery, prefer, now, notice.limit.provider)) === "active"
      )
        continue;
      const message = {
        id: `bot-unanswered:${input.submissionId}`,
        text: notice?.text ?? `The bot couldn't answer (${record.reason}).`,
      };
      if (notice !== undefined) {
        await delivery.tellOwner(tx, message, now, prefer);
      } else if (destination !== undefined) {
        await send(destination, {
          ...message,
          text: withLine(changed, destination, message.text),
          ...(prefer === undefined ? {} : { ownerReply: prefer }),
          ...(await starterFor([input.submissionId])),
          ...botAssignmentOf(input),
        });
      }
      continue;
    }
    if (item.source === "proactive" && item.input.repeating) {
      if (notice?.limit.kind === "rate") {
        const { reminderId, submissionId } = item.input;
        proactive.transientFailures = bounded([
          ...(proactive.transientFailures ?? []).filter(
            (failure) => failure.reminderId !== reminderId,
          ),
          { reminderId, submissionId, until: now + TRANSIENT_REMINDER_COOLDOWN_MS },
        ]);
      }
      if (notice?.limit.kind === "usage") {
        const status = await tellProviderLimit(
          tx,
          delivery,
          destination,
          now,
          notice.limit.provider,
        );
        if (status === "active") continue;
      }
    }
    if (destination === undefined) continue;
    if (
      item.source === "proactive" &&
      !item.input.repeating &&
      typeof item.input.label !== "string" &&
      notice?.limit.kind === "usage"
    ) {
      await send(destination, {
        id: `reminder-limit:${item.input.submissionId}`,
        text: withLine(
          changed,
          destination,
          `Reminder: ${item.input.instruction} (sent without MiPi: ${notice.text.replace(/\.$/, "")}).`,
        ),
      });
      continue;
    }
    const key = `${delivery.identity(destination)}:${item.input.conversationId}`;
    const group = failures.get(key);
    if (group === undefined || item.input.submissionId < group.first) {
      failures.set(key, {
        destination,
        first: item.input.submissionId,
        reason: item.record.reason,
        ...(notice === undefined ? {} : { notice: notice.text }),
        ...(item.source === "proactive" ? { reminder: shownName(item.input) } : {}),
        ...(changed === undefined ? {} : { changed }),
      });
    }
  }
  for (const { destination, first, reason, notice, reminder, changed } of failures.values()) {
    await send(destination, {
      id: `unanswered:${first}:${keyOf(destination)}`,
      text: withLine(
        changed,
        destination,
        notice ??
          (reminder === undefined
            ? `I couldn't answer that (${reason}). Send it again to retry.`
            : `${reminder} couldn't run (${reason}).`),
      ),
    });
  }
  for (const { items, changed } of cutShort.values()) await tellRest(changed, items);

  const done = new Set(settled.map((item) => item.input.submissionId));
  const botIds = settled.flatMap((item) =>
    item.source === "proactive" && isBot(item.input) ? [item.input.submissionId] : [],
  );
  if (botIds.length > 0) {
    const hops = await tx.doc(BotHops);
    const starters = await tx.doc(BotWorkStarters);
    for (const id of botIds) {
      delete hops[id];
      delete starters[id];
    }
  }
  for (const { source, ids } of settledDirect) await source.clearSettled(tx, ids);
  proactive.pending = keptPending;
  proactive.runs = proactive.runs.filter((entry) => !groups.has(entry.answer));
  proactive.stopped = proactive.stopped.filter(({ submissionId }) => !done.has(submissionId));
  proactive.toolErrors = proactive.toolErrors.filter(({ submissionId }) => !done.has(submissionId));
  // Told now, or of an input nobody waits for: only what a run still going noted stays.
  if (noted.changes.length > 0) {
    const waiting = new Set(keptPending.map(({ submissionId }) => submissionId));
    noted.changes = noted.changes.filter(({ inputs }) => inputs.some((id) => waiting.has(id)));
  }
  // Data only, so it shows at once, also while the next run goes on, and changes nothing the model sees.
  for (const { conversationId, data } of entries) {
    await tx.appendEntry(conversationId, { kind: RUN_CHANGES_KIND, data });
  }
  return true;
}

/** One settled reminder's outcome, as a diagnostic: never its instruction or answer, only what became of it. */
function settledEvent(
  input: ProactiveState["pending"][number],
  outcome: ProactiveRun["outcome"],
  bot: boolean,
  reason: string | undefined,
): DiagInput {
  // A labelled input is an extension's own wake, not a reminder; its label stays out of the log, like an instruction.
  const kind = bot ? "bot" : typeof input.label === "string" ? "wake" : "reminder";
  const what = kind === "bot" ? "A bot follow-up" : kind === "wake" ? "A wake" : "A reminder";
  const detail = {
    outcome,
    origin: kind,
    submission: input.submissionId,
    ...(reason === undefined ? {} : { reason }),
  };
  switch (outcome) {
    case "sent":
      return {
        level: "info",
        source: "gate",
        kind: "proactive.settled",
        outcome: "ok",
        summary: `${what} was answered`,
        convId: input.conversationId,
        detail,
      };
    case "quiet":
      return {
        level: "info",
        source: "gate",
        kind: "proactive.settled",
        outcome: "quiet",
        summary: `${what} ran and stayed quiet (NO_SEND)`,
        convId: input.conversationId,
        detail,
      };
    case "failed":
      return {
        level: "warn",
        source: "gate",
        kind: "proactive.settled",
        outcome: "fault",
        summary: `${what} failed${reason === undefined ? "" : ` (${reason})`}`,
        convId: input.conversationId,
        detail,
      };
    case "stopped":
      return {
        level: "info",
        source: "gate",
        kind: "proactive.settled",
        outcome: "held",
        summary: `${what} was stopped${reason === undefined ? "" : ` (${reason})`}`,
        convId: input.conversationId,
        detail,
      };
    default: {
      const _: never = outcome;
      throw new Error("Unknown proactive outcome");
    }
  }
}

/**
 * The delivery connector's `onDelivered`: a door confirmed the first part of a proactive message. It joins the recent
 * sends, which the next reminder sees so it doesn't repeat itself. The door calls it once per message (Telegram marks
 * its reply recorded), in the commit that records the send. `address` is the door's numeric address, stored as
 * `chatId` as 0.1.0-beta.1 stored it.
 */
export async function onDelivered(
  tx: Tx,
  delivered: { readonly sourceId: string; readonly address: number; readonly text: string },
  now: number,
): Promise<void> {
  const state = await tx.doc(Proactive);
  state.recentSends = [
    ...state.recentSends,
    {
      sentAt: now,
      chatId: delivered.address,
      reminderId: delivered.sourceId,
      snippet: delivered.text.replace(/\s+/g, " ").trim().slice(0, 80),
    },
  ].slice(-RECENT_SENDS_KEPT);
}
