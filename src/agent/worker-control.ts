/**
 * Worker Stop and Redirect (MIPI-157 PR 3): a parent (MiPi or a purpose bot) cancels what it handed a worker (one of its
 * cobots, or for MiPi a purpose bot) without archiving it, and for a Redirect hands it replacement work in its place.
 * Core code: it names no door or extension.
 *
 * A control cancels one assignment, or all of the parent's when the caller says so, and leaves the rest alone: the
 * parent's other assignments, and every input anyone else queued on the worker, whichever door it came through. When none
 * of several is named (`choose`), or the worker answers the one named together with others (`merged`), it cancels nothing
 * and gives the list. Which one the owner means, and whether to ask, is for the model to judge (MIPI-184).
 *
 * Never `abort()` then `submit()`: bot work is admitted with `onAbort: "keep"`, so the parent's own queued assignments
 * would survive the abort and start again first, and a restart between the two calls would lose the replacement. A
 * control is one durable record (`app.worker-control`), keyed by the tool call's request id, in steps each safe to
 * repeat:
 *
 * 1. **Begin**, in the caller's commit: check the target, withdraw its queued inputs, bump the worker's epoch for this
 *    parent (`worker-epochs.ts`) and move the parent's other assignments on to it, so only the target's answers are
 *    stale. Drop the target's undelivered answers, also one already waiting in the parent's own queue, and note which of
 *    its submissions are in the worker's live run.
 * 2. **Abort** the worker's run, only while it still holds one of those submissions: a retried or resumed control never
 *    stops work that started after it. What is queued then stays queued (`keepQueuedInputs`), whoever sent it. The
 *    commit just before the abort queues a note for the worker's model that this work is cancelled: the transcript keeps
 *    the cancelled messages, and the next run would otherwise answer them too.
 * 3. **Restart** (Stop): start what stayed queued, as the web's Stop does (pi-ledger L19). **Admit** (Redirect): admit
 *    the replacement under the control's own request id, which also starts the queue, so no empty write is needed.
 *
 * `RunControl.resume()` finishes a control a restart cut short; the tool that began it finishes it too when it replays.
 *
 * The owner's own Stop uses the same control (PR 4, `beginOwnerStop`), begun by `RunControl` in the commit that also
 * takes their unread messages back. Nobody asked the parent, so once the run is aborted the parent's chat gets a note of
 * what the owner stopped: it was promised an answer that won't come.
 *
 * A worker may answer several parents in one run (MIPI-177). An abort ends all of it, so a parent whose work ended with
 * another's Stop or Redirect gets a note too (`SharedWork`), and that work isn't started again: part of it may be done.
 * Every control of the worker that is still to abort ends its part before any of them starts what waits, so that none
 * reads the next run's tools as its own.
 */
import { admitChecked } from "./admission.ts";
import { isArchived } from "./archive.ts";
import {
  admitBotInput,
  answeredBy,
  BotReplies,
  type BotWorkInput,
  parentRequestPrefix,
  workParent,
} from "./bot-messages.ts";
import { BOT_REPLY_KIND, type StartedBy } from "./bot-hops.ts";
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
  keepQueuedInputs,
  LiveDoc,
  releaseQueuedInputs,
  settleWithdrawn,
  type SubmissionId,
  type TakenInput,
  takeQueuedInputs,
  type Tx,
} from "./pi/durable.ts";
import { ConversationMeta } from "./conversations.ts";
import { Proactive } from "./proactive.ts";
import { AgentSettings } from "./settings.ts";
import { stampInput } from "./stamp.ts";
import { cancelledNote, queueStopNote } from "./stop-notes.ts";
import { outcomeUnknownSince } from "./stopped-tools.ts";
import { bumpWorkerEpoch, isSuperseded, workerEpoch } from "./worker-epochs.ts";
import { quoted, snippet } from "../lib/fence.ts";
import type { KeyedSerialQueue } from "../lib/serial.ts";
import { QUEUE_RESUMED_KIND, WORK_CANCELLED_KIND } from "../protocol.ts";

/** Finished controls kept for a retried call: how many, and for how long. Unfinished ones are always kept. */
const MAX_FINISHED = 16;
const FINISHED_TTL_MS = 10 * 60_000;
/** How much of each stopped task is kept for a parent's note. */
const STOPPED_TEXT = 200;
/** The replacement a Redirect admits once the worker's run is aborted: everything `admitBotInput` needs but its ids. */
export type WorkerReplacement = {
  assignmentId: string;
  input: {
    sender: string;
    text: string;
    destination: DeliveryDestination;
    hop: number;
    ownerReply?: DeliveryDestination;
    startedBy?: StartedBy;
    privateOrigins?: string[];
    privateOriginSources?: PrivateOriginEntry[];
    seenAddresses?: string[];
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

/** What another parent had in a run that a parent's own Stop or Redirect ended (MIPI-177). */
export type SharedWork = {
  readonly parent: number;
  readonly work: { submission: number; id: string; text: string }[];
};

export type WorkerSkip = "archived" | "superseded" | "refused";

export type WorkerControlRecord = {
  /** The parent's tool call: `bot:<parent>:<call>`, also the replacement's request id. The owner's: `ownerStopId`. */
  readonly requestId: string;
  readonly kind: "stop" | "redirect";
  readonly parent: number;
  readonly worker: number;
  readonly at: number;
  /** The worker's epoch for this parent after the bump. */
  readonly epoch: number;
  /**
   * The parent's submissions in the worker's live run at Begin: the run is aborted only while it holds one. For the
   * owner's Stop, every input of that run, since all of it was stopped.
   */
  readonly aborts: number[];
  /** The parent's assignments this control cancelled, running or queued. */
  readonly superseded: string[];
  /** Those that had finished already, whose undelivered answers it dropped. */
  readonly dropped?: string[];
  /** The parent's other running or queued assignments, which go on. */
  readonly continuing?: string[];
  /** How many queued inputs of the parent it withdrew. */
  readonly withdrawn: number;
  /** Inputs from anyone else that the aborted run was answering too: they end with it. */
  readonly othersEnded?: number;
  /** Queued inputs marked to outlast the abort, to unmark after it (`keepQueuedInputs`). */
  readonly kept?: number[];
  /**
   * The worker's newest entry at Begin, when there is a run to abort: the results after it tell which tools the abort
   * stopped, or a restart cut off before it.
   */
  readonly abortedAfter?: number;
  /** Tools stopped or cut off while they ran, whose effect may have happened anyway (`stopped-tools.ts`). */
  readonly uncertain?: string[];
  /** The owner's own Stop (PR 4): the work it cancelled, as the parent worded it, for the note the parent gets. */
  readonly ownerStopped?: { id: string; text: string }[];
  /**
   * A parent's own Stop or Redirect: the other parents' work in the run, read in the commit just before the abort. Each
   * of them is told once the run has ended. Optional: older builds wrote none.
   */
  readonly shared?: SharedWork[];
  readonly replacement?: WorkerReplacement;
  /** The replacement's submission, once admitted. */
  readonly submission?: number;
  /**
   * Why a Redirect ended without admitting its replacement: the worker was archived first, or a newer Stop or Redirect
   * of this parent superseded it (its epoch moved on) before the replacement could start, or the worker's queue refused
   * it (`reason`). Never tried again: the caller was told, and may have sent the work again.
   */
  readonly skipped?: WorkerSkip;
  readonly reason?: string;
  /**
   * `stopping`: the run is still to abort. `restarting`: what stayed queued is still to start (a Stop, or a Redirect
   * whose replacement was `skipped`). `admitting`: the
   * replacement is still to admit (Redirect).
   */
  readonly phase: "stopping" | "restarting" | "admitting" | "done";
};

/** Older builds also kept `listed`, `stoppedIn` and `noAllIn` here (MIPI-182); nothing reads them (MIPI-184). */
export const WorkerControlDoc = defineDoc<{
  records: WorkerControlRecord[];
}>({
  kind: "app.worker-control",
  version: 1,
  scope: "session",
  initial: () => ({ records: [] }),
  checkpointWhen: () => true,
});

/** A deep copy: a stored record leaves a commit only as a copy. */
const copy = (record: WorkerControlRecord): WorkerControlRecord =>
  JSON.parse(JSON.stringify(record)) as WorkerControlRecord;

/** One assignment a parent has with a worker. */
export type WorkerAssignment = {
  readonly id: string;
  /** `queued`: also a Redirect's replacement not admitted yet. `finished`: its answer hasn't reached the parent. */
  readonly state: "running" | "queued" | "finished";
  /** The work, as the parent worded it: what the tool shows when it asks which one is meant. */
  readonly text: string;
  /** The assignments the worker answers together with it (when a refusal lists them): these stop only as one. */
  readonly together?: readonly string[];
};

/** Why a control cancels nothing. */
export type WorkerTargetRefusal =
  /** The named assignment has nothing left to stop. */
  | { readonly kind: "stale" }
  /** No assignment was named, and there are several. */
  | { readonly kind: "choose"; readonly assignments: readonly WorkerAssignment[] }
  /** The worker answers the one meant together with others (`together`), so it can't be stopped alone. Lists them all. */
  | { readonly kind: "merged"; readonly assignments: readonly WorkerAssignment[] };

/** Everything a parent has with a worker now, by assignment. */
type ParentWork = {
  readonly assignments: Map<string, WorkerAssignment>;
  /** The parent's submissions on the worker, running or queued, and the assignment each belongs to. */
  readonly running: Map<number, string>;
  readonly queued: Map<number, string>;
  /** Inputs of the worker's live run that aren't the parent's. */
  readonly others: number;
  /** Every input of the worker's live run, whoever sent it. */
  readonly live: readonly number[];
  /** Finished, its answer not settled into a reply yet: the assignments each answer covers, by its entry. */
  readonly answers: ReadonlyMap<number, readonly string[]>;
  /** Undelivered answers: in the reply queue (by reply id), and admitted to the parent but still in its inbox. */
  readonly replies: Map<string, readonly string[]>;
  readonly inbox: Map<number, readonly string[]>;
};

/** The part of `ParentWork` that is still open, and what reading the rest builds on. */
async function openWork(tx: Tx, worker: ConversationId, parent: number) {
  const prefix = parentRequestPrefix(parent);
  const owned = async (id: number) =>
    (await tx.submission(id as SubmissionId))?.requestId?.startsWith(prefix) === true;
  const pending = (await tx.doc(Proactive)).pending;
  const inputOf = (id: number) =>
    pending.find((input) => input.conversationId === worker && input.submissionId === id);
  // An older build's work has no assignment id: each of its messages counts as one of its own.
  const assignmentOf = (id: number) => inputOf(id)?.assignmentId ?? `message-${id}`;
  const assignments = new Map<string, WorkerAssignment>();
  // The first look wins: running before queued before finished, and an assignment before the steers that amend it.
  const note = (id: string, state: WorkerAssignment["state"], text = "") => {
    if (!assignments.has(id)) assignments.set(id, { id, state, text });
  };

  const running = new Map<number, string>();
  let others = 0;
  const live = [...((await tx.doc(LiveDoc, worker)).run?.inputs ?? [])];
  for (const id of live) {
    if (!(await owned(id))) {
      others++;
      continue;
    }
    // Cancelled already, its abort still to land: that control ends it, and nothing is left of it to stop.
    if (await isSuperseded(tx, { worker, parent, epoch: inputOf(id)?.assignmentEpoch })) continue;
    running.set(id, assignmentOf(id));
    note(assignmentOf(id), "running", inputOf(id)?.instruction);
  }
  const queued = new Map<number, string>();
  for (const item of (await tx.doc(InboxDoc, worker)).items) {
    if (item.mode === "write" || !(await owned(item.id))) continue;
    queued.set(item.id, assignmentOf(item.id));
    note(assignmentOf(item.id), "queued", inputOf(item.id)?.instruction);
  }
  const epoch = await workerEpoch(tx, worker, parent);
  for (const record of (await tx.doc(WorkerControlDoc)).records) {
    if (record.phase === "done" || record.worker !== worker || record.parent !== parent) continue;
    // A replacement refused, or superseded by a newer control, never starts: nothing is left of it to stop.
    if (record.replacement === undefined || record.skipped !== undefined) continue;
    if (record.epoch < epoch) continue;
    note(record.replacement.assignmentId, "queued", record.replacement.input.text);
  }
  return { assignments, running, queued, others, live, pending, assignmentOf, note };
}

async function parentWork(tx: Tx, worker: ConversationId, parent: number): Promise<ParentWork> {
  const { assignments, running, queued, others, live, pending, assignmentOf, note } =
    await openWork(tx, worker, parent);
  const prefix = parentRequestPrefix(parent);
  const answers = new Map<number, string[]>();
  for (const input of pending) {
    if (input.conversationId !== worker || !input.reminderId.startsWith(prefix)) continue;
    if (running.has(input.submissionId) || queued.has(input.submissionId)) continue;
    if (await isSuperseded(tx, { worker, parent, epoch: input.assignmentEpoch })) continue;
    const settled = await tx.submission(input.submissionId as SubmissionId);
    // Taken back or stopped by the owner: it goes quietly, so there is no answer to drop (as `reconcileAnswers`).
    if (
      settled?.status === "unanswered" &&
      (settled.reason === "aborted" || settled.reason === "withdrawn")
    ) {
      continue;
    }
    const id = assignmentOf(input.submissionId);
    note(id, "finished", input.instruction);
    if (settled?.type === "input" && settled.status === "done") {
      answers.set(settled.answer, [...(answers.get(settled.answer) ?? []), id]);
    }
  }
  const replies = new Map<string, readonly string[]>();
  for (const reply of (await tx.doc(BotReplies)).pending) {
    if (reply.from !== worker || reply.target !== parent) continue;
    if (await isSuperseded(tx, { worker, parent, epoch: reply.assignmentEpoch })) continue;
    const ids = answeredBy(reply);
    replies.set(reply.id, ids.length === 0 ? [reply.id] : ids);
  }
  const inbox = new Map<number, readonly string[]>();
  const waiting = new Set<number>(
    (await tx.doc(InboxDoc, parent as ConversationId)).items.map(({ id }) => id),
  );
  for (const input of pending) {
    if (input.conversationId !== parent || !waiting.has(input.submissionId)) continue;
    if (input.answerFrom?.worker !== worker) continue;
    const ids = [...input.answerFrom.assignments];
    inbox.set(input.submissionId, ids.length === 0 ? [input.reminderId] : ids);
  }
  for (const ids of [...replies.values(), ...inbox.values()]) {
    for (const id of ids) note(id, "finished");
  }
  return { assignments, running, queued, others, live, answers, replies, inbox };
}

/** What `parent` has running or queued on `worker`, for its list tools. */
export async function openAssignments(
  tx: Tx,
  worker: ConversationId,
  parent: number,
): Promise<readonly WorkerAssignment[]> {
  return [...(await openWork(tx, worker, parent)).assignments.values()];
}

/**
 * The assignments `parent` has with `worker`: running, queued, or finished with an answer it hasn't begun to read. Of an
 * archived worker only the finished ones, whose answers still come: from the archive on the rest is over, though its run
 * may still be ending and a Redirect's replacement may wait to be turned away.
 */
export async function openOrUnread(
  tx: Tx,
  worker: ConversationId,
  parent: number,
): Promise<readonly string[]> {
  const assignments = [...(await parentWork(tx, worker, parent)).assignments.values()];
  const over = await isArchived(tx, worker);
  return assignments.filter(({ state }) => !over || state === "finished").map(({ id }) => id);
}

/**
 * What an unfinished control is still to do on `worker`, whichever parent began it (MIPI-183), or undefined: abort its
 * run, or hand it a Redirect's replacement, which waits only here (MiPi may be paused) and an archive would drop.
 */
export async function unfinishedControl(
  tx: Tx,
  worker: number,
): Promise<WorkerControlRecord["kind"] | undefined> {
  for (const record of (await tx.doc(WorkerControlDoc)).records) {
    if (record.phase === "done" || record.worker !== worker) continue;
    // A replacement refused, or superseded by a newer control, never starts (`openWork`).
    const replaces =
      record.replacement !== undefined &&
      record.skipped === undefined &&
      record.epoch >= (await workerEpoch(tx, worker, record.parent));
    if (replaces || record.phase === "stopping") return record.kind;
  }
  return undefined;
}

/**
 * Whether an answer from a worker is still to reach `parent` (MIPI-183): in the reply queue, or finished and not settled
 * into it yet. One to work that was stopped or redirected goes nowhere, so it doesn't count.
 */
export async function replyWaitingFor(tx: Tx, parent: ConversationId): Promise<boolean> {
  for (const reply of (await tx.doc(BotReplies)).pending) {
    if (reply.target !== parent) continue;
    if (!(await isSuperseded(tx, { worker: reply.from, parent, epoch: reply.assignmentEpoch })))
      return true;
  }
  for (const input of (await tx.doc(Proactive)).pending) {
    const { destination, conversationId: worker, assignmentEpoch: epoch } = input;
    if (destination.kind !== BOT_REPLY_KIND || destination.conversationId !== parent) continue;
    if (await isSuperseded(tx, { worker, parent, epoch })) continue;
    const settled = await tx.submission(input.submissionId as SubmissionId);
    if (settled?.status === "done") return true;
    // Taken back or stopped: it goes quietly (`reconcileAnswers`). Any other failure is told to the parent.
    if (
      settled?.status === "unanswered" &&
      settled.reason !== "aborted" &&
      settled.reason !== "withdrawn"
    ) {
      return true;
    }
  }
  return false;
}

/** What the worker answers together with `id`, in one run or already in one reply: cancelling one takes all of them. */
function answeredWith(work: ParentWork, id: string): Set<string> {
  const groups = [
    [...work.running.values()],
    ...work.answers.values(),
    ...work.replies.values(),
    ...work.inbox.values(),
  ];
  const together = new Set(groups.filter((ids) => ids.includes(id)).flat());
  together.delete(id);
  return together;
}

/** The assignments as a refusal lists them, each with what is answered together with it. */
const listedOf = (
  work: ParentWork,
  assignments: readonly WorkerAssignment[],
): readonly WorkerAssignment[] =>
  assignments.map((assignment) => {
    const others = [...answeredWith(work, assignment.id)];
    return others.length === 0 ? assignment : { ...assignment, together: others };
  });

/** Which of the parent's assignments a control cancels, or why it cancels none. */
function selectTarget(
  work: ParentWork,
  {
    expectedAssignmentId,
    all,
    owner,
  }: Pick<WorkerControlRequest, "expectedAssignmentId" | "all" | "owner">,
): { readonly kind: "target"; readonly ids: ReadonlySet<string> } | WorkerTargetRefusal {
  const every = [...work.assignments.values()];
  if (owner !== undefined) {
    // Work that finished keeps its answer, on its way to the parent: there is nothing of it left to stop.
    const stopped = every.filter(
      ({ state }) => state === "running" || (owner === "open" && state === "queued"),
    );
    return { kind: "target", ids: new Set(stopped.map(({ id }) => id)) };
  }
  if (all === true) return { kind: "target", ids: new Set(work.assignments.keys()) };
  // "Stop it" means what it is doing or will do; with nothing left to do, the answer it hasn't delivered.
  const live = every.filter(({ state }) => state !== "finished");
  const candidates = live.length > 0 ? live : every;
  let id = expectedAssignmentId;
  if (id === undefined) {
    if (candidates.length > 1) {
      // All answered together: naming one would only be refused, so the question is whether to stop them all.
      const [first] = candidates;
      const together = answeredWith(work, first!.id).add(first!.id);
      if (candidates.every((candidate) => together.has(candidate.id))) {
        return { kind: "merged", assignments: listedOf(work, every) };
      }
      // All of them, finished ones too, as the other refusals list: `all` would drop those answers as well.
      return { kind: "choose", assignments: listedOf(work, every) };
    }
    id = candidates[0]?.id;
    if (id === undefined) return { kind: "target", ids: new Set() };
  } else if (!work.assignments.has(id)) {
    return { kind: "stale" };
  }
  const together = answeredWith(work, id).add(id);
  if (together.size > 1) {
    // The rest too: the question is whether to stop everything, and `all` would cancel those as well.
    return { kind: "merged", assignments: listedOf(work, every) };
  }
  return { kind: "target", ids: together };
}

/** Why a Redirect of `expected` would be refused now, or undefined: asked before the owner is shown a card. */
export async function workerTargetRefusal(
  tx: Tx,
  worker: ConversationId,
  parent: number,
  expected: string,
): Promise<WorkerTargetRefusal | undefined> {
  const selected = selectTarget(await parentWork(tx, worker, parent), {
    expectedAssignmentId: expected,
  });
  return selected.kind === "target" ? undefined : selected;
}

export type WorkerControlRequest = {
  readonly requestId: string;
  readonly kind: "stop" | "redirect";
  readonly parent: number;
  readonly worker: ConversationId;
  /** The one assignment meant. Without it, the only one there is, or `choose`. */
  readonly expectedAssignmentId?: string | undefined;
  /** Every assignment of the parent's: a Stop only. */
  readonly all?: boolean | undefined;
  /** The owner's own Stop (PR 4): what is `running`, or everything of the parent's still `open`, queued work too. */
  readonly owner?: OwnerStopScope | undefined;
  readonly replacement?: WorkerReplacement | undefined;
};

/** What the owner's Stop ends: what the worker is doing now (its own chat), or all a parent gave it (the parent's). */
export type OwnerStopScope = "running" | "open";

export type BeganControl =
  | { readonly kind: "begun"; readonly record: WorkerControlRecord }
  /** A Stop with none of the parent's work there: nothing is recorded, and there is nothing to finish. */
  | { readonly kind: "nothing" }
  | WorkerTargetRefusal;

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
  const { taken, ...began } = await prepareControl(tx, request, now);
  settleWithdrawn(tx, taken);
  return began;
}

/** `beginWorkerControl` but for its last write: the withdrawn inputs (`taken`) are still to settle in this commit. */
async function prepareControl(
  tx: Tx,
  request: WorkerControlRequest,
  now: number,
): Promise<BeganControl & { readonly taken: readonly TakenInput[] }> {
  const state = await tx.doc(WorkerControlDoc);
  const known = state.records.find((record) => record.requestId === request.requestId);
  if (known !== undefined) {
    if (known.worker !== request.worker) {
      throw new Error(`Request ${request.requestId} was already used for another worker`);
    }
    return { kind: "begun", record: copy(known), taken: [] };
  }
  if (request.kind === "redirect" && request.replacement === undefined) {
    throw new Error("A redirect needs its replacement work.");
  }
  const { worker, parent } = request;
  const work = await parentWork(tx, worker, parent);
  const selected = selectTarget(work, request);
  if (selected.kind !== "target") return { ...selected, taken: [] };
  const { ids } = selected;
  if (ids.size === 0 && request.kind === "stop") return { kind: "nothing", taken: [] };
  const cancelled = (assignments: readonly string[]) => assignments.some((id) => ids.has(id));
  const inState = (states: readonly WorkerAssignment["state"][], targeted: boolean) =>
    [...work.assignments.values()]
      .filter(({ id, state }) => states.includes(state) && ids.has(id) === targeted)
      .map(({ id }) => id);

  // pi-ledger L18: the target's queued inputs leave in this commit, with the record; an abort keeps them (`keep`).
  const withdrawn = await takeQueuedInputs(tx, worker, (id) =>
    cancelled([work.queued.get(id) ?? ""]),
  );
  // Its answer already waiting in the parent's own queue leaves too: the parent is told it won't arrive.
  const late = await takeQueuedInputs(tx, parent as ConversationId, (id) =>
    cancelled(work.inbox.get(id) ?? []),
  );
  const replies = await tx.doc(BotReplies);
  // One that says what the worker changed for a reminder stays, on the old epoch: delivery drops it and tells the owner.
  const dropped = new Set(
    replies.pending.flatMap(({ id }) => (cancelled(work.replies.get(id) ?? []) ? [id] : [])),
  );
  replies.pending = replies.pending.filter(
    ({ id, changes }) => !dropped.has(id) || (changes ?? []).length > 0,
  );

  // The epoch moves on, and the parent's other work with it: only the target's stamps are left behind.
  const before = await workerEpoch(tx, worker, parent);
  const epoch = await bumpWorkerEpoch(tx, worker, parent);
  for (const input of (await tx.doc(Proactive)).pending) {
    if (input.conversationId !== worker || input.assignmentEpoch !== before) continue;
    if (!input.reminderId.startsWith(parentRequestPrefix(parent))) continue;
    if (!cancelled([input.assignmentId ?? ""])) input.assignmentEpoch = epoch;
  }
  for (const reply of replies.pending) {
    if (dropped.has(reply.id)) continue;
    if (reply.from === worker && reply.target === parent && reply.assignmentEpoch === before) {
      reply.assignmentEpoch = epoch;
    }
  }
  const waitsOn = (record: WorkerControlRecord) =>
    record.phase !== "done" &&
    record.worker === worker &&
    record.parent === parent &&
    record.epoch === before &&
    record.replacement !== undefined &&
    !ids.has(record.replacement.assignmentId);
  state.records = state.records.map((record) =>
    waitsOn(record) ? { ...copy(record), epoch } : copy(record),
  );

  const targets = [...work.running].flatMap(([id, assignment]) =>
    ids.has(assignment) ? [id] : [],
  );
  const aborts = request.owner === undefined || targets.length === 0 ? targets : [...work.live];
  // A Stop of the worker's run ends what the owner allowed it for a while, as the web's Stop does (`halts.ts`).
  if (aborts.length > 0) await noteHalt(tx, worker);
  // Stored with the record: after a restart the tool's own recovery can end the run before the Stop is taken up again.
  const newest =
    aborts.length === 0
      ? undefined
      : (await tx.scanEntries({ conversationId: worker, order: "descending" }, 1)).items[0];
  const finishedWork = inState(["finished"], true);
  const continuing = inState(["running", "queued"], false);
  const record: WorkerControlRecord = {
    requestId: request.requestId,
    kind: request.kind,
    parent,
    worker,
    at: now,
    epoch,
    aborts,
    ...(newest === undefined ? {} : { abortedAfter: Number(newest.id) }),
    superseded: inState(["running", "queued"], true),
    ...(finishedWork.length === 0 ? {} : { dropped: finishedWork }),
    ...(continuing.length === 0 ? {} : { continuing }),
    withdrawn: withdrawn.length,
    ...(aborts.length === 0 || work.others === 0 ? {} : { othersEnded: work.others }),
    ...(request.owner === undefined
      ? {}
      : {
          ownerStopped: [...work.assignments.values()].flatMap(({ id, text }) =>
            ids.has(id) ? [{ id, text: snippet(text, STOPPED_TEXT) }] : [],
          ),
        }),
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
  return { kind: "begun", record: copy(record), taken: [...withdrawn, ...late] };
}

/** The control's request id for the owner's Stop `requestId`: one per parent whose work it ends. */
const ownerStopId = (parent: number, requestId: string): string => `stop:${parent}:${requestId}`;

/** What `beginOwnerStop` began. */
export type OwnerStop = {
  /** The controls to finish, by request id (`driveWorkerControl`). */
  readonly controls: readonly string[];
  /** The worker's run is to abort. */
  readonly aborts: boolean;
  /** Counted as a halt here (`noteHalt`): a control the parent began was counted when it began, before this Stop. */
  readonly halted: boolean;
  /** The parents' withdrawn inputs, still to settle in this commit (`settleWithdrawn`). */
  readonly taken: readonly TakenInput[];
};

/**
 * Step 1 of the owner's own Stop on a worker (PR 4), in `RunControl`'s commit. With `parent` (Stop in the parent's
 * chat): everything that parent has open there. When its work only waits behind someone else's run, that run goes on.
 * When the run is on its work, all of the run ends, so what it was doing for any other parent is stopped too (MIPI-177).
 * Without (Stop in the worker's own chat): what the run is answering, for whichever parent. The rest goes on after it.
 *
 * A parent's own Stop or Redirect may have been stored and not have aborted the run yet. Its work counts as cancelled
 * already, so the owner's Stop finishes that control too: an abort around it would leave the worker's model without the
 * note, since the control would find its run gone.
 */
export async function beginOwnerStop(
  tx: Tx,
  { worker, parent, requestId }: { worker: ConversationId; parent?: number; requestId: string },
  now: number,
): Promise<OwnerStop> {
  const parents = new Set<number>(parent === undefined ? [] : [parent]);
  for (const id of (await tx.doc(LiveDoc, worker)).run?.inputs ?? []) {
    const sender = workParent((await tx.submission(id))?.requestId);
    if (sender !== undefined) parents.add(sender);
  }
  const controls: string[] = [];
  const taken: TakenInput[] = [];
  let aborts = false;
  for (const sender of parents) {
    // The one named comes first: the run goes on for the others unless it is on that one's work.
    if (parent !== undefined && sender !== parent && !aborts) break;
    const began = await prepareControl(
      tx,
      {
        requestId: ownerStopId(sender, requestId),
        kind: "stop",
        parent: sender,
        worker,
        owner: sender === parent ? "open" : "running",
      },
      now,
    );
    taken.push(...began.taken);
    if (began.kind !== "begun") continue;
    controls.push(began.record.requestId);
    aborts ||= began.record.aborts.length > 0;
  }
  const halted = aborts;
  const live = new Set<number>((await tx.doc(LiveDoc, worker)).run?.inputs ?? []);
  for (const { requestId: known, phase, worker: on, parent: by, aborts: ends } of (
    await tx.doc(WorkerControlDoc)
  ).records) {
    if (phase !== "stopping" || on !== worker || controls.includes(known)) continue;
    // From a parent's chat only that parent's: another's is none of this Stop's.
    if (parent !== undefined && by !== parent) continue;
    if (!ends.some((id) => live.has(id))) continue;
    // After the owner's own, whose note names everything the run was on.
    controls.push(known);
    aborts = true;
  }
  return { controls, aborts, halted, taken };
}

/** The answer of the run a control meant to abort, when it ended by itself first. */
async function ownAnswer(tx: Tx, aborts: readonly number[]): Promise<number | undefined> {
  for (const id of aborts) {
    const settled = await tx.submission(id as SubmissionId);
    if (settled?.type === "input" && settled.status === "done") return settled.answer;
  }
  return undefined;
}

type WorkerHandle = Pick<Conversation, "id" | "admit" | "abort">;

/** What drives a control: a tool's execution API, or the harness after a restart. */
export interface WorkerControlHost {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
  conversation(id: ConversationId, context: Context): Promise<WorkerHandle | undefined>;
}

export type FinishOptions = {
  /** The agent's `Connectors.runQueue`: one driver per worker at a time, in step with the owner's Stops and sends. */
  readonly queue: KeyedSerialQueue<number>;
  /** Arms the alarm before anything can start a run (the harness after a restart). A tool runs inside a live turn. */
  readonly arm?: () => Promise<void>;
  readonly now?: () => number;
};

/**
 * Steps 2 and 3, one driver per worker at a time (`queue`): a replaying tool and `resume()` may pick up the same record,
 * and two controls of one worker (parallel calls in one turn) must not interleave, or an older one's abort, checked
 * before a newer one admitted its replacement, could land after it and cancel that replacement. Returns the record as it ends (`done`, or `admitting`/`restarting` while MiPi is paused, which the
 * next start finishes), or undefined once it has been pruned.
 */
export async function finishWorkerControl(
  host: WorkerControlHost,
  requestId: string,
  context: Context,
  options: FinishOptions,
): Promise<WorkerControlRecord | undefined> {
  const queued = await host.commit((tx) => findRecord(tx, requestId), context);
  if (queued === undefined || queued.phase === "done") return queued;
  return options.queue.run(queued.worker, () =>
    driveWorkerControl(host, requestId, context, options),
  );
}

/** `finishWorkerControl` for a caller that already has the worker's turn in `runQueue`, which taking again would hang. */
export async function driveWorkerControl(
  host: WorkerControlHost,
  requestId: string,
  context: Context,
  options: Omit<FinishOptions, "queue">,
): Promise<WorkerControlRecord | undefined> {
  const now = options.now ?? Date.now;
  // Read again in turn: another driver may have finished it meanwhile.
  const record = await host.commit((tx) => findRecord(tx, requestId), context);
  if (record === undefined || record.phase === "done") return record;
  const worker = await host.conversation(record.worker as ConversationId, context);
  // This one first: the owner's Stop names in its note everything the run was on. Then every other control of the
  // worker still to abort (another parent's, or the same Stop's for one), before anything starts (MIPI-177). Each of
  // those is finished by its own driver, or by the next start.
  if (record.phase === "stopping") await endRun(host, record, worker, context, now);
  for (const other of await host.commit((tx) => stoppingOn(tx, record.worker), context)) {
    await endRun(host, other, worker, context, now);
  }
  await options.arm?.();
  const finish = async (tx: Tx) => {
    const current = await findRecord(tx, requestId);
    if (current === undefined || current.phase === "done") return current;
    // Skipped already (refused, or superseded while paused): only what stayed queued is still to start.
    const replacement = current.skipped === undefined ? current.replacement : undefined;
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
      const skip = { skipped: "superseded" } as const;
      // Paused, the queue is still to start: left to the next start, as a Stop's.
      if (await isPaused(tx)) return setPhase(tx, requestId, "restarting", skip);
      await startQueue(tx, worker);
      return setPhase(tx, requestId, "done", skip);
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
        ).catch((error: unknown) => {
          throw new ReplacementRefused(error);
        }));
      return setPhase(tx, requestId, "done", { submission });
    }
    await startQueue(tx, worker);
    return setPhase(tx, requestId, "done");
  };
  return host.commit(finish, context).catch((error: unknown) => {
    if (!(error instanceof ReplacementRefused) || worker === undefined) throw error;
    // The refused commit rolled back. The replacement is given up for good, told as it is: left to admit, a later start
    // would run it after the caller was told it failed, beside whatever it sent since. The control goes on as a Stop's:
    // the queue starts unless the worker was archived, and once MiPi isn't paused.
    return host
      .commit(
        (tx) =>
          setPhase(tx, requestId, "restarting", { skipped: "refused", reason: error.message }),
        context,
      )
      .then(() => host.commit(finish, context));
  });
}

/** The worker's controls whose abort is still to land, oldest first. */
async function stoppingOn(tx: Tx, worker: number): Promise<WorkerControlRecord[]> {
  return (await tx.doc(WorkerControlDoc)).records
    .filter((record) => record.phase === "stopping" && record.worker === worker)
    .map(copy);
}

/**
 * Step 2 of one control: aborts the run while it still holds the work meant, reads which tools that cut off, and tells
 * whoever else has to know. It starts nothing. Safe to repeat until the commit that moves the record on.
 */
async function endRun(
  host: WorkerControlHost,
  begun: WorkerControlRecord,
  worker: WorkerHandle | undefined,
  context: Context,
  now: () => number,
): Promise<void> {
  const { requestId } = begun;
  const aborts = new Set(begun.aborts);
  if (worker !== undefined && aborts.size > 0) {
    const holds = await host.commit(async (tx) => {
      const inputs = (await tx.doc(LiveDoc, worker.id)).run?.inputs ?? [];
      if (!inputs.some((id) => aborts.has(id))) return false;
      // The owner's Stop has a control for each parent in the run, which tells it (`beginOwnerStop`).
      const shared =
        begun.ownerStopped === undefined ? await sharedWork(tx, worker.id, begun.parent) : [];
      await noteCancelled(tx, worker, begun, now());
      const kept = await keepQueuedInputs(tx, worker.id);
      await updateRecord(tx, requestId, (stored) => ({
        ...stored,
        kept: [...new Set([...(stored.kept ?? []), ...kept])],
        ...(shared.length === 0 ? {} : { shared }),
      }));
      return true;
    }, context);
    if (holds) await abortConversation(worker, context);
  }
  const stopped = await host.commit((tx) => findRecord(tx, requestId), context);
  const parents = new Map<number, WorkerHandle>();
  for (const id of [
    ...(begun.ownerStopped === undefined ? [] : [begun.parent]),
    ...(stopped?.shared ?? []).map(({ parent }) => parent),
  ]) {
    const parent = await host.conversation(id as ConversationId, context);
    if (parent !== undefined) parents.set(id, parent);
  }
  const after = async (tx: Tx) => {
    const stored = await findRecord(tx, requestId);
    if (stored === undefined || worker === undefined) return { stored, uncertain: [], ended: [] };
    const uncertain =
      stored.abortedAfter === undefined
        ? []
        : await outcomeUnknownSince(
            tx,
            worker.id,
            stored.abortedAfter,
            await ownAnswer(tx, stored.aborts),
          );
    return { stored, uncertain, ended: await endedWith(tx, worker.id, stored) };
  };
  // A commit for each parent, since it takes one admission. A restart in between writes no note twice: its request id.
  for (const [id, parent] of parents) {
    await host.commit(async (tx) => {
      const { stored, uncertain, ended } = await after(tx);
      if (stored === undefined) return;
      const shared = ended.find((entry) => entry.parent === id);
      if (stored.ownerStopped !== undefined && id === stored.parent) {
        await tellParent(
          tx,
          parent,
          requestId,
          await ownerStoppedLines(tx, stored, uncertain),
          now(),
        );
      } else if (shared !== undefined) {
        await tellParent(
          tx,
          parent,
          requestId,
          await sharedEndedLines(tx, stored, shared, uncertain),
          now(),
        );
      }
    }, context);
  }
  await host.commit(async (tx) => {
    const { stored, uncertain, ended } = await after(tx);
    if (stored === undefined) return;
    if (worker !== undefined) await releaseQueuedInputs(tx, worker.id, stored.kept ?? []);
    await setPhase(
      tx,
      requestId,
      stored.replacement === undefined ? "restarting" : "admitting",
      uncertain.length === 0 ? {} : { uncertain },
    );
    if (worker === undefined) return;
    settleWithdrawn(
      tx,
      await takeQueuedInputs(tx, worker.id, (id) => ended.some(({ steers }) => steers.has(id))),
    );
  }, context);
}

/** The work other parents have in the worker's live run, but for what they cancelled themselves. */
async function sharedWork(tx: Tx, worker: ConversationId, parent: number): Promise<SharedWork[]> {
  const live = new Set<number>((await tx.doc(LiveDoc, worker)).run?.inputs ?? []);
  const shared = new Map<number, SharedWork>();
  for (const input of (await tx.doc(Proactive)).pending) {
    if (input.conversationId !== worker || !live.has(input.submissionId)) continue;
    const other = workParent(input.reminderId);
    if (other === undefined || other === parent) continue;
    if (await isSuperseded(tx, { worker, parent: other, epoch: input.assignmentEpoch })) continue;
    const entry = shared.get(other) ?? { parent: other, work: [] };
    entry.work.push({
      submission: input.submissionId,
      id: input.assignmentId ?? `message-${input.submissionId}`,
      text: snippet(input.instruction, STOPPED_TEXT),
    });
    shared.set(other, entry);
  }
  return [...shared.values()];
}

/**
 * Of the other parents' work in the run, what really ended with it: not what the run answered just before the abort, nor
 * what its parent has stopped or redirected itself since, whose tool says so.
 */
async function endedWith(
  tx: Tx,
  worker: ConversationId,
  { shared }: WorkerControlRecord,
): Promise<(SharedWork & { readonly steers: ReadonlySet<number> })[]> {
  if (shared === undefined) return [];
  const { records } = await tx.doc(WorkerControlDoc);
  const { pending } = await tx.doc(Proactive);
  const result = [];
  for (const { parent, work } of shared) {
    const ended = [];
    for (const item of work) {
      const settled = await tx.submission(item.submission as SubmissionId);
      // One that failed by itself is told of its failure instead (`reconcileAnswers`).
      if (settled?.status !== "unanswered" || settled.reason !== "aborted") continue;
      const own = records.some(
        (record) =>
          record.worker === worker &&
          record.parent === parent &&
          record.aborts.includes(item.submission),
      );
      if (!own) ended.push({ ...item });
    }
    if (ended.length === 0) continue;
    const ids = new Set(ended.map(({ id }) => id));
    // A correction of that work still in the queue would run by itself, as if it were new work.
    const steers = new Set(
      pending
        .filter(
          (input) =>
            input.conversationId === worker &&
            workParent(input.reminderId) === parent &&
            ids.has(input.assignmentId ?? ""),
        )
        .map(({ submissionId }) => submissionId),
    );
    result.push({ parent, work: ended, steers });
  }
  return result;
}

/**
 * Why a Redirect's replacement never started, or undefined. Without its record (pruned before a late replay asked), the
 * submission says whether it did.
 */
export async function replacementSkip(
  tx: Tx,
  worker: ConversationId,
  requestId: string,
  record: WorkerControlRecord | undefined,
): Promise<{ why: WorkerSkip; reason?: string } | undefined> {
  if (record === undefined) {
    return (await tx.submissionByRequest(worker, requestId)) === undefined
      ? { why: "refused", reason: "it never started" }
      : undefined;
  }
  if (record.skipped === undefined) return undefined;
  return {
    why: record.skipped,
    ...(record.reason === undefined ? {} : { reason: record.reason }),
  };
}

/** The worker's queue wouldn't take a Redirect's replacement (it is full, say). */
class ReplacementRefused extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ReplacementRefused";
  }
}

/**
 * Tells the worker's model that the work it is on was cancelled, in the commit just before the abort
 * (`queueStopNote`). Once per control, by its request id.
 */
async function noteCancelled(
  tx: Tx,
  worker: WorkerHandle,
  { requestId, aborts, ownerStopped }: WorkerControlRecord,
  now: number,
): Promise<void> {
  const ends = new Set(aborts);
  // Every parent's work in the run ends with it, also what its parent is cancelling itself, whose own control will find
  // the run gone (MIPI-177): unnamed, the model would answer it next.
  const live = new Set<number>((await tx.doc(LiveDoc, worker.id)).run?.inputs ?? []);
  // Every live input of a parent's, and a reminder's, is pending; without one, the note still says what happened.
  const listed = (await tx.doc(Proactive)).pending.filter(
    (input) =>
      input.conversationId === worker.id &&
      (ends.has(input.submissionId) ||
        (live.has(input.submissionId) && workParent(input.reminderId) !== undefined)),
  );
  // Not `othersEnded`, which also counts another parent's work, listed here. A parent's own Stop never cancelled a
  // message of the owner's that shared the run: only the owner's does.
  const known = new Set(listed.map(({ submissionId }) => submissionId));
  const others = ownerStopped !== undefined && aborts.some((id) => !known.has(id));
  await queueStopNote(
    tx,
    worker,
    `cancelled:${requestId}`,
    cancelledNote(
      listed.map(({ instruction }) => instruction),
      others,
    ),
    now,
  );
}

const workLines = (work: readonly { readonly id: string; readonly text: string }[]) =>
  work.map(({ id, text }) => `- ${quoted(text, STOPPED_TEXT)} (assignment ${id})`);

const uncertainLines = (uncertain: readonly string[]) =>
  uncertain.length === 0
    ? []
    : [
        `It was in the middle of using ${uncertain.join(", ")}: that may have gone through anyway, in full or in part. If it comes up, say so in plain words, and don't say it didn't happen.`,
      ];

const continuingLines = (continuing: readonly string[]) =>
  continuing.length === 0 ? [] : [`Your other work there goes on: ${continuing.join(", ")}.`];

const nameOf = async (tx: Tx, id: number, otherwise: string): Promise<string> =>
  (await tx.doc(ConversationMeta, id as ConversationId)).name ?? otherwise;

/** What a parent reads when the owner stopped work it handed the worker. */
async function ownerStoppedLines(
  tx: Tx,
  record: WorkerControlRecord,
  uncertain: readonly string[],
): Promise<string[]> {
  const name = await nameOf(tx, record.worker, "the bot");
  return [
    `The owner stopped work you handed ${name}, so its answer won't arrive. Don't wait for it, and don't hand it over again unless the owner asks. ${name} stays available.`,
    ...workLines(record.ownerStopped ?? []),
    ...uncertainLines(uncertain),
    ...continuingLines(record.continuing ?? []),
  ];
}

/** What a parent reads when its work ended with a run that another parent stopped. Nothing of the other's work. */
async function sharedEndedLines(
  tx: Tx,
  record: WorkerControlRecord,
  { parent, work }: SharedWork,
  uncertain: readonly string[],
): Promise<string[]> {
  const name = await nameOf(tx, record.worker, "the bot");
  const other = await nameOf(tx, record.parent, "another bot");
  const did = record.kind === "redirect" ? "replaced" : "stopped";
  // A correction of the ended work may still wait: it is withdrawn next, so that work isn't going on.
  const continuing = (await openAssignments(tx, record.worker as ConversationId, parent)).filter(
    ({ id }) => !work.some((item) => item.id === id),
  );
  return [
    `Work you handed ${name} ended before it was finished, so its answer won't arrive. ${name} was doing it together with work from ${other}, and ${other} ${did} that. Don't wait for it. It wasn't started again, because part of it may be done already: check that before you hand it over again. ${name} stays available.`,
    // An assignment before the corrections of it that the run had read.
    ...workLines(work.filter(({ id }, at) => work.findIndex((item) => item.id === id) === at)),
    ...uncertainLines(uncertain),
    ...continuingLines(continuing.map(({ id }) => id)),
  ];
}

/**
 * Tells a parent that work it handed the worker was stopped, once the run has ended: it was promised an answer, and
 * would go on waiting for it or answer for it. A write starts no turn in an idle chat, and one that is working reads it
 * at its next step. Once per control, by its request id.
 */
async function tellParent(
  tx: Tx,
  parent: WorkerHandle,
  requestId: string,
  lines: readonly string[],
  now: number,
): Promise<void> {
  if (await isArchived(tx, parent.id)) return;
  const content = stampInput(
    "system",
    lines.join("\n"),
    (await tx.doc(AgentSettings)).timeZone,
    now,
  );
  // pi-ledger L19: a write is placed at once in an idle chat, without starting a run.
  // Not `admitChecked`, as for the worker's own note: a full queue must never stop a Stop.
  await parent.admit(tx, {
    type: "write",
    requestId: `stopped:${requestId}`,
    entry: { kind: WORK_CANCELLED_KIND, model: [{ role: "user", content, timestamp: now }] },
  });
}

/**
 * Starts what stayed queued on an idle worker: the parent's other work, any door's input, a reminder. With only the
 * note of what was cancelled there, that is placed and nothing runs: left queued, the chat would count as busy.
 */
async function startQueue(tx: Tx, worker: WorkerHandle): Promise<void> {
  const waiting = (await tx.doc(InboxDoc, worker.id)).items.length > 0;
  if (!waiting || (await tx.doc(LiveDoc, worker.id)).run !== undefined) return;
  // pi-ledger L19: a write with empty `edits` runs the queue.
  await admitChecked(worker, tx, {
    type: "write",
    entry: { kind: QUEUE_RESUMED_KIND, edits: [] },
  });
}

/**
 * Finishes every control a restart cut short (`RunControl.resume()`). Returns what failed: one worker's error never
 * holds up another's control, and its record stays for the next start.
 */
export async function resumeWorkerControls(
  harness: Harness,
  options: FinishOptions,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  // A snapshot: every start looks, and one with nothing to finish writes nothing.
  const records = (await harness.snapshot(WorkerControlDoc, BACKGROUND_CONTEXT))?.records ?? [];
  for (const { requestId, phase } of records) {
    if (phase !== "done") {
      await finishWorkerControl(harness, requestId, BACKGROUND_CONTEXT, options).catch(
        (error: unknown) => errors.push(error),
      );
    }
  }
  return errors;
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
  end: Pick<WorkerControlRecord, "submission" | "skipped" | "reason" | "uncertain"> = {},
): Promise<WorkerControlRecord | undefined> {
  return updateRecord(tx, requestId, (record) => ({ ...record, phase, ...end }));
}

async function updateRecord(
  tx: Tx,
  requestId: string,
  change: (record: WorkerControlRecord) => WorkerControlRecord,
): Promise<WorkerControlRecord | undefined> {
  const state = await tx.doc(WorkerControlDoc);
  let updated: WorkerControlRecord | undefined;
  state.records = state.records.map((record) => {
    if (record.requestId !== requestId) return copy(record);
    updated = change(copy(record));
    return updated;
  });
  return updated === undefined ? undefined : copy(updated);
}
