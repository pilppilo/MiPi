/**
 * Worker Stop and Redirect (MIPI-157 PR 3): a parent (MiPi or a purpose bot) cancels what it handed a worker (one of its
 * cobots, or for MiPi a purpose bot) without archiving it, and for a Redirect hands it replacement work in its place.
 * Core code: it names no door or extension.
 *
 * Never `abort()` then `submit()`: bot work is admitted with `onAbort: "keep"`, so the parent's own queued assignments
 * would survive the abort and start again first, and a restart between the two calls would lose the replacement. A
 * control is one durable record (`app.worker-control`), keyed by the tool call's request id, in steps each safe to
 * repeat:
 *
 * 1. **Begin**, in the caller's commit: check the target, withdraw the queued inputs this parent sent the worker (and
 *    only those: a Telegram message, a relay request, a reminder or another bot's reply stays queued), bump the worker's
 *    epoch for this parent (`worker-epochs.ts`) and drop the replies it already queued for the parent, and note which of
 *    the parent's submissions are in the worker's live run.
 * 2. **Abort** the worker's run, only while it still holds one of those submissions: a retried or resumed control never
 *    stops work that started after it.
 * 3. **Restart** (Stop): start what stayed queued, as the web's Stop does (pi-ledger L19). **Admit** (Redirect): admit
 *    the replacement under the control's own request id, which also starts the queue, so no empty write is needed.
 *
 * `RunControl.resume()` finishes a control a restart cut short; the tool that began it finishes it too when it replays.
 */
import { admitChecked } from "./admission.ts";
import { isArchived } from "./archive.ts";
import {
  admitBotInput,
  BotReplies,
  type BotWorkInput,
  parentRequestPrefix,
} from "./bot-messages.ts";
import type { DeliveryDestination } from "./delivery.ts";
import type { PrivateOriginEntry } from "./egress-lock.ts";
import { isPaused } from "./gates.ts";
import { noteHalt } from "./halts.ts";
import { BACKGROUND_CONTEXT, type Context } from "./pi/context.ts";
import {
  abortConversation,
  type Conversation,
  type ConversationId,
  defineDoc,
  type Harness,
  InboxDoc,
  LiveDoc,
  settleWithdrawn,
  type SubmissionId,
  takeQueuedInputs,
  type Tx,
} from "./pi/durable.ts";
import { Proactive } from "./proactive.ts";
import { bumpWorkerEpoch, workerEpoch } from "./worker-epochs.ts";
import { KeyedSerialQueue } from "../lib/serial.ts";
import { QUEUE_RESUMED_KIND } from "../protocol.ts";

/** Finished controls kept for a retried call: how many, and for how long. Unfinished ones are always kept. */
const MAX_FINISHED = 16;
const FINISHED_TTL_MS = 10 * 60_000;

/** The replacement a Redirect admits once the worker's run is aborted: everything `admitBotInput` needs but its ids. */
export type WorkerReplacement = {
  assignmentId: string;
  input: {
    sender: string;
    text: string;
    destination: DeliveryDestination;
    hop: number;
    ownerReply?: DeliveryDestination;
    privateOrigins?: string[];
    privateOriginSources?: PrivateOriginEntry[];
    tainted?: boolean;
  };
};

/** The replacement as stored: plain JSON, without the fields `admitBotInput` would read as absent. */
export function replacementOf(
  assignmentId: string,
  input: Omit<BotWorkInput, "requestId" | "mode" | "expectedAssignmentId" | "assignmentId">,
): WorkerReplacement {
  return { assignmentId, input: JSON.parse(JSON.stringify(input)) as WorkerReplacement["input"] };
}

export type WorkerControlRecord = {
  /** The parent's tool call: `bot:<parent>:<call>`, also the replacement's request id. */
  readonly requestId: string;
  readonly kind: "stop" | "redirect";
  readonly parent: number;
  readonly worker: number;
  readonly at: number;
  /** The worker's epoch for this parent after the bump. */
  readonly epoch: number;
  /** The parent's submissions in the worker's live run at Begin: the run is aborted only while it holds one. */
  readonly aborts: number[];
  /** The parent's assignments this control cancelled, running or queued. */
  readonly superseded: string[];
  /** How many queued inputs of the parent it withdrew. */
  readonly withdrawn: number;
  readonly replacement?: WorkerReplacement;
  /** The replacement's submission, once admitted. */
  readonly submission?: number;
  /**
   * Why a Redirect ended without admitting its replacement: the worker was archived first, or a newer Stop or Redirect
   * of this parent superseded it (its epoch moved on) before the replacement could start.
   */
  readonly skipped?: "archived" | "superseded";
  /**
   * `stopping`: the run is still to abort. `restarting`: what stayed queued is still to start (Stop). `admitting`: the
   * replacement is still to admit (Redirect).
   */
  readonly phase: "stopping" | "restarting" | "admitting" | "done";
};

export const WorkerControlDoc = defineDoc<{ records: WorkerControlRecord[] }>({
  kind: "app.worker-control",
  version: 1,
  scope: "session",
  initial: () => ({ records: [] }),
  checkpointWhen: () => true,
});

/** A deep copy: a stored record leaves a commit only as a copy. */
const copy = (record: WorkerControlRecord): WorkerControlRecord =>
  JSON.parse(JSON.stringify(record)) as WorkerControlRecord;

/** The work a parent has on a worker now: its submissions running and queued, and their assignments. */
async function parentWork(tx: Tx, worker: ConversationId, parent: number) {
  const prefix = parentRequestPrefix(parent);
  const owned = async (id: number) =>
    (await tx.submission(id as SubmissionId))?.requestId?.startsWith(prefix) === true;
  const run = (await tx.doc(LiveDoc, worker)).run;
  const running: number[] = [];
  for (const id of run?.inputs ?? []) if (await owned(id)) running.push(id);
  const queued: number[] = [];
  for (const item of (await tx.doc(InboxDoc, worker)).items) {
    if (item.mode !== "write" && (await owned(item.id))) queued.push(item.id);
  }
  const ids = new Set([...running, ...queued]);
  const assignments = [
    ...new Set(
      (await tx.doc(Proactive)).pending.flatMap((input) =>
        input.conversationId === worker &&
        ids.has(input.submissionId) &&
        typeof input.assignmentId === "string"
          ? [input.assignmentId]
          : [],
      ),
    ),
  ];
  return { running, queued, assignments };
}

/**
 * Whether a Stop or Redirect aimed at `expected` would hit other work: only when this parent still has work on the worker
 * (running or queued) and `expected` isn't part of it, so the worker moved on to the parent's next assignment. With
 * none of the parent's work left the target isn't a miss, even while the worker runs another sender's turn: the
 * assignment finished, its answer may still be on the way, and the control drops it without touching that turn. No
 * target is never a miss either (a plain Stop).
 */
export async function workerTargetStale(
  tx: Tx,
  worker: ConversationId,
  parent: number,
  expected: string | undefined,
): Promise<boolean> {
  if (expected === undefined) return false;
  return missesTarget(await parentWork(tx, worker, parent), expected);
}

function missesTarget(
  work: Awaited<ReturnType<typeof parentWork>>,
  expected: string | undefined,
): boolean {
  if (expected === undefined) return false;
  const live = work.running.length > 0 || work.queued.length > 0;
  return live && !work.assignments.includes(expected);
}

export type WorkerControlRequest = {
  readonly requestId: string;
  readonly kind: "stop" | "redirect";
  readonly parent: number;
  readonly worker: ConversationId;
  readonly expectedAssignmentId?: string | undefined;
  readonly replacement?: WorkerReplacement | undefined;
};

export type BeganControl =
  | { readonly kind: "begun"; readonly record: WorkerControlRecord }
  | { readonly kind: "stale" };

/**
 * Step 1, in the caller's commit (the tool's, with its receipt). A known request id returns its record unchanged, so a
 * replay never bumps the epoch or withdraws again. Ends with the withdrawn inputs' settlement, a table write: call it
 * after any admission of the caller's own.
 */
export async function beginWorkerControl(
  tx: Tx,
  request: WorkerControlRequest,
  now: number,
): Promise<BeganControl> {
  const state = await tx.doc(WorkerControlDoc);
  const known = state.records.find((record) => record.requestId === request.requestId);
  if (known !== undefined) {
    if (known.worker !== request.worker) {
      throw new Error(`Request ${request.requestId} was already used for another worker`);
    }
    return { kind: "begun", record: copy(known) };
  }
  if (request.kind === "redirect" && request.replacement === undefined) {
    throw new Error("A redirect needs its replacement work.");
  }
  const { worker, parent } = request;
  const work = await parentWork(tx, worker, parent);
  if (missesTarget(work, request.expectedAssignmentId)) return { kind: "stale" };
  // pi-ledger L18: the parent's own queued work leaves in this commit, with the record; an abort keeps it (`keep`).
  const queued = new Set(work.queued);
  const taken = await takeQueuedInputs(tx, worker, (id) => queued.has(id));
  const epoch = await bumpWorkerEpoch(tx, worker, parent);
  // Answers the worker already finished for this parent, not yet delivered: all older than the new epoch.
  const replies = await tx.doc(BotReplies);
  replies.pending = replies.pending.filter(
    (reply) => !(reply.from === worker && reply.target === parent),
  );
  // A Stop of the worker's run ends what the owner allowed it for a while, as the web's Stop does (`halts.ts`).
  if (work.running.length > 0) await noteHalt(tx, worker);
  const record: WorkerControlRecord = {
    requestId: request.requestId,
    kind: request.kind,
    parent,
    worker,
    at: now,
    epoch,
    aborts: work.running,
    superseded: work.assignments,
    withdrawn: taken.length,
    ...(request.replacement === undefined ? {} : { replacement: request.replacement }),
    phase: "stopping",
  };
  const finished = state.records
    .filter(({ phase, at }) => phase === "done" && now - at < FINISHED_TTL_MS)
    .slice(-MAX_FINISHED);
  state.records = [
    ...state.records.filter(({ phase }) => phase !== "done"),
    ...finished,
    record,
  ].map(copy);
  settleWithdrawn(tx, taken);
  return { kind: "begun", record: copy(record) };
}

type WorkerHandle = Pick<Conversation, "id" | "admit" | "abort">;

/** What drives a control: a tool's execution API, or the harness after a restart. */
export interface WorkerControlHost {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
  conversation(id: ConversationId, context: Context): Promise<WorkerHandle | undefined>;
}

export type FinishOptions = {
  /** Arms the alarm before anything can start a run (the harness after a restart). A tool runs inside a live turn. */
  readonly arm?: () => Promise<void>;
  readonly now?: () => number;
};

/**
 * One driver per worker at a time (as `RunControl` keys its queue by conversation): a replaying tool and `resume()` may
 * pick up the same record, and two controls of one worker (parallel calls in one turn) must not interleave, or an older
 * one's abort, checked before a newer one admitted its replacement, could land after it and cancel that replacement.
 */
const drivers = new KeyedSerialQueue<number>();

/**
 * Steps 2 and 3. Returns the record as it ends (`done`, or `admitting`/`restarting` while MiPi is paused, which the
 * next start finishes), or undefined once it has been pruned.
 */
export async function finishWorkerControl(
  host: WorkerControlHost,
  requestId: string,
  context: Context,
  options: FinishOptions = {},
): Promise<WorkerControlRecord | undefined> {
  const now = options.now ?? Date.now;
  const queued = await host.commit((tx) => findRecord(tx, requestId), context);
  if (queued === undefined || queued.phase === "done") return queued;
  return drivers.run(queued.worker, async () => {
    // Read again in turn: another driver may have finished it meanwhile.
    let record = await host.commit((tx) => findRecord(tx, requestId), context);
    if (record === undefined || record.phase === "done") return record;
    const worker = await host.conversation(record.worker as ConversationId, context);
    if (record.phase === "stopping") {
      const aborts = new Set(record.aborts);
      if (worker !== undefined && aborts.size > 0) {
        const holds = await host.commit(
          async (tx) =>
            ((await tx.doc(LiveDoc, worker.id)).run?.inputs ?? []).some((id) => aborts.has(id)),
          context,
        );
        if (holds) await abortConversation(worker, context);
      }
      const next = record.replacement === undefined ? "restarting" : "admitting";
      record = await host.commit((tx) => setPhase(tx, requestId, next), context);
    }
    await options.arm?.();
    return host.commit(async (tx) => {
      const current = await findRecord(tx, requestId);
      if (current === undefined || current.phase === "done") return current;
      const { replacement } = current;
      if (worker === undefined || (await isArchived(tx, worker.id))) {
        return setPhase(
          tx,
          requestId,
          "done",
          replacement === undefined ? {} : { skipped: "archived" },
        );
      }
      // A newer Stop or Redirect of this parent moved the epoch on while this one waited (a pause, a parallel call):
      // its replacement is cancelled work too, and admitted now it would carry the newer epoch and never be dropped.
      if (
        replacement !== undefined &&
        current.epoch < (await workerEpoch(tx, worker.id, current.parent))
      ) {
        return setPhase(tx, requestId, "done", { skipped: "superseded" });
      }
      // Paused holds every model call: the next start without the pause goes on from here.
      if (await isPaused(tx)) return current;
      if (replacement !== undefined) {
        // pi-ledger L12: the replacement is ordinary bot work, admitted with its hop and expectation, under the
        // control's request id so a retry finds it. Its admission starts the queue: no empty write (pi-ledger L19).
        const existing = await tx.submissionByRequest(worker.id, requestId);
        const submission =
          existing?.id ??
          (await admitBotInput(
            tx,
            worker,
            { ...replacement.input, requestId, assignmentId: replacement.assignmentId },
            now(),
          ));
        return setPhase(tx, requestId, "done", { submission });
      }
      const waiting = (await tx.doc(InboxDoc, worker.id)).items.some(
        ({ mode }) => mode !== "write",
      );
      const running = (await tx.doc(LiveDoc, worker.id)).run !== undefined;
      if (waiting && !running) {
        // pi-ledger L19: a write with empty `edits` runs what stayed queued (another door's input, a reminder).
        await admitChecked(worker, tx, {
          type: "write",
          entry: { kind: QUEUE_RESUMED_KIND, edits: [] },
        });
      }
      return setPhase(tx, requestId, "done");
    }, context);
  });
}

/** Finishes every control a restart cut short (`RunControl.resume()`). */
export async function resumeWorkerControls(
  harness: Harness,
  options: FinishOptions = {},
): Promise<void> {
  // A snapshot: every start looks, and one with nothing to finish writes nothing.
  const records = (await harness.snapshot(WorkerControlDoc, BACKGROUND_CONTEXT))?.records ?? [];
  for (const { requestId, phase } of records) {
    if (phase !== "done") {
      await finishWorkerControl(harness, requestId, BACKGROUND_CONTEXT, options);
    }
  }
}

async function findRecord(tx: Tx, requestId: string): Promise<WorkerControlRecord | undefined> {
  const record = (await tx.doc(WorkerControlDoc)).records.find(
    (entry) => entry.requestId === requestId,
  );
  return record === undefined ? undefined : copy(record);
}

async function setPhase(
  tx: Tx,
  requestId: string,
  phase: "restarting" | "admitting" | "done",
  end: { readonly submission?: number; readonly skipped?: "archived" | "superseded" } = {},
): Promise<WorkerControlRecord | undefined> {
  const state = await tx.doc(WorkerControlDoc);
  let updated: WorkerControlRecord | undefined;
  state.records = state.records.map((record) => {
    if (record.requestId !== requestId) return copy(record);
    updated = { ...copy(record), phase, ...end };
    return updated;
  });
  return updated === undefined ? undefined : copy(updated);
}
