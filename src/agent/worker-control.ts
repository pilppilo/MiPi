/**
 * Worker Stop and Redirect (MIPI-157 PR 3): a parent (MiPi or a purpose bot) cancels what it handed a worker (one of its
 * cobots, or for MiPi a purpose bot) without archiving it, and for a Redirect hands it replacement work in its place.
 * Core code: it names no door or extension.
 *
 * A control cancels one assignment, or all of the parent's when the caller says so, and leaves the rest alone: the
 * parent's other assignments, and every input anyone else queued on the worker, whichever door it came through. When it
 * can't tell which assignment is meant (`choose`), or the worker answers several in one run (`merged`), it cancels
 * nothing and the tool asks. Nor does a Stop of one of several (`unlisted`) or of `all` (`confirm`) cancel anything
 * before the caller was shown them, or a second Stop before its chat got a new message (`again`, MIPI-182). A Stop that
 * didn't begin with `all` never becomes one before such a message either (`askAll`).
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
 */
import { admitChecked } from "./admission.ts";
import { isArchived } from "./archive.ts";
import {
  admitBotInput,
  answeredBy,
  BotReplies,
  type BotWorkInput,
  parentRequestPrefix,
} from "./bot-messages.ts";
import { BOT_REPLY_KIND } from "./bot-hops.ts";
import type { DeliveryDestination } from "./delivery.ts";
import type { PrivateOriginEntry } from "./egress-lock.ts";
import { isPaused } from "./gates.ts";
import { noteHalt } from "./halts.ts";
import { BACKGROUND_CONTEXT, type Context } from "./pi/context.ts";
import {
  abortConversation,
  type Conversation,
  AssistantEntry,
  type ConversationId,
  type Cursor,
  defineDoc,
  type EntryId,
  type Harness,
  InboxDoc,
  keepQueuedInputs,
  LiveDoc,
  releaseQueuedInputs,
  settleWithdrawn,
  type SubmissionId,
  takeQueuedInputs,
  type Tx,
  UserEntry,
} from "./pi/durable.ts";
import { Proactive } from "./proactive.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import { AgentSettings } from "./settings.ts";
import { stampInput } from "./stamp.ts";
import { outcomeUnknownSince } from "./stopped-tools.ts";
import { holdsCall } from "./untrusted.ts";
import { bumpWorkerEpoch, isSuperseded, workerEpoch } from "./worker-epochs.ts";
import { quoted } from "../lib/fence.ts";
import type { KeyedSerialQueue } from "../lib/serial.ts";
import { QUEUE_RESUMED_KIND, WORK_CANCELLED_KIND } from "../protocol.ts";

/** Finished controls kept for a retried call: how many, and for how long. Unfinished ones are always kept. */
const MAX_FINISHED = 16;
const FINISHED_TTL_MS = 10 * 60_000;
/**
 * The longest a list given to a parent counts as shown, and is kept: time for the owner to answer. It ends sooner, once
 * the parent's chat has moved past the next message (`movedOn`). After it, a Stop lists again.
 */
const LISTED_TTL_MS = 60 * 60_000;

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

export type WorkerSkip = "archived" | "superseded" | "refused";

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

/** The assignments a refusal listed to a parent, and the answer (assistant entry) whose call it refused. */
type ListedWork = { ids: string[]; at: number; askedIn?: number };

/** The inputs a parent's run was answering when something happened with its work on a worker (MIPI-182). */
type StoppedIn = { inputs: number[]; at: number };

export const WorkerControlDoc = defineDoc<{
  records: WorkerControlRecord[];
  /** The last list each parent was given of its work on a worker, by `listKey`. Optional: older builds wrote none. */
  listed?: Record<string, ListedWork>;
  /** Each parent's last Stop of work on a worker, by `listKey`. Optional: older builds wrote none. */
  stoppedIn?: Record<string, StoppedIn>;
  /**
   * The turn in which each parent was refused without having asked for `all`, by `listKey`: `all` waits for the owner
   * there. Kept apart from `listed`, which the next refusal overwrites and a control uses up. Optional, as above.
   */
  noAllIn?: Record<string, StoppedIn>;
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
  /** `all` was asked for, but the caller hasn't been shown all it would cancel. */
  | { readonly kind: "confirm"; readonly assignments: readonly WorkerAssignment[] }
  /** One of several was named, but the caller hasn't been shown all of them. */
  | { readonly kind: "unlisted"; readonly assignments: readonly WorkerAssignment[] }
  /** The caller already stopped work there, and its chat got no new message since. */
  | { readonly kind: "again"; readonly assignments: readonly WorkerAssignment[] }
  /** `all` was asked for in a turn whose earlier call was refused without it: only the owner's answer allows it. */
  | { readonly kind: "askAll"; readonly assignments: readonly WorkerAssignment[] }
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
  for (const id of (await tx.doc(LiveDoc, worker)).run?.inputs ?? []) {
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
  return { assignments, running, queued, others, pending, assignmentOf, note };
}

async function parentWork(tx: Tx, worker: ConversationId, parent: number): Promise<ParentWork> {
  const { assignments, running, queued, others, pending, assignmentOf, note } = await openWork(
    tx,
    worker,
    parent,
  );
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
  return { assignments, running, queued, others, answers, replies, inbox };
}

/** What `parent` has running or queued on `worker`, for its list tools. Being listed there never counts as `shownTo`. */
export async function openAssignments(
  tx: Tx,
  worker: ConversationId,
  parent: number,
): Promise<readonly WorkerAssignment[]> {
  return [...(await openWork(tx, worker, parent)).assignments.values()];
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
    kind,
    expectedAssignmentId,
    all,
  }: Pick<WorkerControlRequest, "kind" | "expectedAssignmentId" | "all">,
  /** The assignments the caller was shown before the answer that asks now. */
  shown: ReadonlySet<string>,
): { readonly kind: "target"; readonly ids: ReadonlySet<string> } | WorkerTargetRefusal {
  const every = [...work.assignments.values()];
  if (all === true) {
    // Several: only once the caller has seen each of them. Work that ended since then needs no new list.
    return every.length > 1 && every.some(({ id }) => !shown.has(id))
      ? { kind: "confirm", assignments: listedOf(work, every) }
      : { kind: "target", ids: new Set(work.assignments.keys()) };
  }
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
  // An ID the model picked by itself, from a list tool or an earlier message, isn't the owner's choice: a Stop of one of
  // several first gets the words that say when to ask. A Redirect names its replacement, so it says which it means.
  // Each of them must have been shown, as for `all`: work added since can change which one is meant.
  if (
    kind === "stop" &&
    candidates.length > 1 &&
    candidates.some((candidate) => !shown.has(candidate.id))
  ) {
    return { kind: "unlisted", assignments: listedOf(work, every) };
  }
  return { kind: "target", ids: together };
}

const listKey = (worker: number, parent: number) => `${worker}:${parent}`;

/** The lists still worth keeping, as a copy: one never answered goes with the next list or control, whoever's it is. */
const liveLists = (
  listed: Readonly<Record<string, ListedWork>> | undefined,
  now: number,
): Record<string, ListedWork> =>
  Object.fromEntries(
    Object.entries(listed ?? {})
      .filter(([, { at }]) => now - at < LISTED_TTL_MS)
      .map(([key, list]) => [key, { ...list, ids: [...list.ids] }]),
  );

/** The turns still worth keeping, of `stoppedIn` or `noAllIn`, as a copy: kept as long as a list. */
const liveTurns = (
  turns: Readonly<Record<string, StoppedIn>> | undefined,
  now: number,
): Record<string, StoppedIn> =>
  Object.fromEntries(
    Object.entries(turns ?? {})
      .filter(([, { at }]) => now - at < LISTED_TTL_MS)
      .map(([key, turn]) => [key, { ...turn, inputs: [...turn.inputs] }]),
  );

/** The messages the parent's run is answering now: a steer joins them, and the next run has its own. */
const runInputsOf = async (tx: Tx, parent: number): Promise<number[]> => [
  ...((await tx.doc(LiveDoc, parent as ConversationId)).run?.inputs ?? []),
];

/**
 * Whether the parent got no message since the turn kept for this worker (MIPI-182). In `stoppedIn`: it already stopped
 * work there, and a vague "stop" must not work through its assignments one by one. In `noAllIn`: a call of its was
 * refused that didn't ask for `all`, and the same "stop" must not become one. Keyed to the run's inputs, not to the
 * answer: each tool round is a new one.
 */
async function sameTurn(
  tx: Tx,
  field: "stoppedIn" | "noAllIn",
  { worker, parent }: Pick<WorkerControlRequest, "worker" | "parent">,
  now: number,
): Promise<boolean> {
  const turns = (await tx.doc(WorkerControlDoc))[field];
  const last = liveTurns(turns, now)[listKey(worker, parent)];
  if (last === undefined) return false;
  const inputs = await runInputsOf(tx, parent);
  return inputs.length > 0 && inputs.every((id) => last.inputs.includes(id));
}

/**
 * What the parent was shown of its work on the worker, before the answer `askedIn`. A list given to another call of the
 * same answer doesn't count: the model wrote both calls before it could read it. Nor does one a reset or compaction of
 * the parent's chat has since taken out of its context, nor one from before the last turn (`movedOn`).
 */
async function shownTo(
  tx: Tx,
  { worker, parent, askedIn }: Pick<WorkerControlRequest, "worker" | "parent" | "askedIn">,
  now: number,
): Promise<ReadonlySet<string>> {
  const { listed } = await tx.doc(WorkerControlDoc);
  const list = liveLists(listed, now)[listKey(worker, parent)];
  if (list?.askedIn === undefined || askedIn === undefined || list.askedIn === askedIn) {
    return new Set();
  }
  const head = (await tx.latestHeadMarker(parent as ConversationId))?.head;
  if (head !== undefined && list.askedIn < head) return new Set();
  return new Set((await movedOn(tx, parent, list.askedIn)) ? [] : list.ids);
}

/**
 * Whether the parent answered another message between the answer `since` and its run now (MIPI-182). A list is for the
 * turn that got it and the next one, which may bring the owner's choice. After "never mind, keep them going", a vague
 * "stop" is a new question: with the old list still counted, it cancelled everything at once.
 */
async function movedOn(tx: Tx, parent: number, since: number): Promise<boolean> {
  // What the run is answering: the owner may have sent the choice in several messages, or as a steer.
  const current = new Set<number>();
  for (const id of await runInputsOf(tx, parent)) {
    const entry = (await tx.submission(id as SubmissionId))?.entry;
    if (entry !== undefined) current.add(Number(entry));
  }
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      {
        conversationId: parent as ConversationId,
        minEntryId: (since + 1) as EntryId,
        order: "descending",
      },
      RAW_ENTRY_BATCH,
      cursor,
    );
    if (page.items.some((entry) => UserEntry.is(entry) && !current.has(Number(entry.id)))) {
      return true;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}

/**
 * Keeps what a refusal lists, in the commit that refuses: the caller may stop one from its next answer on. `all` too
 * after `confirm`, which it asked for by itself; after a refusal of anything else, only once its chat got a message.
 */
async function noteListed(
  tx: Tx,
  { worker, parent, askedIn }: Pick<WorkerControlRequest, "worker" | "parent" | "askedIn">,
  refusal: WorkerTargetRefusal,
  now: number,
): Promise<void> {
  if (refusal.kind === "stale") return;
  const state = await tx.doc(WorkerControlDoc);
  state.listed = {
    ...liveLists(state.listed, now),
    [listKey(worker, parent)]: {
      ids: refusal.assignments.map(({ id }) => id),
      at: now,
      ...(askedIn === undefined ? {} : { askedIn }),
    },
  };
  if (refusal.kind !== "choose" && refusal.kind !== "unlisted" && refusal.kind !== "merged") return;
  const inputs = await runInputsOf(tx, parent);
  if (inputs.length === 0) return;
  state.noAllIn = {
    ...liveTurns(state.noAllIn, now),
    [listKey(worker, parent)]: { inputs, at: now },
  };
}

/** The answer (assistant entry) that made the tool call `callId`: which calls the model wrote together. */
export async function answerOfCall(
  tx: Tx,
  conversationId: ConversationId,
  callId: string,
): Promise<number | undefined> {
  let cursor: Cursor | undefined;
  do {
    // Newest first: the answer whose calls are running is among the last entries.
    const page = await tx.scanEntries(
      { conversationId, order: "descending" },
      RAW_ENTRY_BATCH,
      cursor,
    );
    for (const entry of page.items) {
      if (AssistantEntry.is(entry) && holdsCall(entry, callId)) return Number(entry.id);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

/** Why a Redirect of `expected` would be refused now, or undefined: asked before the owner is shown a card. */
export async function workerTargetRefusal(
  tx: Tx,
  worker: ConversationId,
  parent: number,
  expected: string,
  askedIn: number | undefined,
  now: number,
): Promise<WorkerTargetRefusal | undefined> {
  const selected = selectTarget(
    await parentWork(tx, worker, parent),
    { kind: "redirect", expectedAssignmentId: expected },
    new Set(),
  );
  if (selected.kind === "target") return undefined;
  await noteListed(tx, { worker, parent, askedIn }, selected, now);
  return selected;
}

export type WorkerControlRequest = {
  readonly requestId: string;
  readonly kind: "stop" | "redirect";
  readonly parent: number;
  readonly worker: ConversationId;
  /** The one assignment meant. Without it, the only one there is, or `choose`. */
  readonly expectedAssignmentId?: string | undefined;
  /**
   * Every assignment of the parent's: a Stop only, and with several only once the caller was shown them (`confirm`), or
   * once its chat got a message after a refusal of anything else (`askAll`).
   */
  readonly all?: boolean | undefined;
  /** The answer that asks (`answerOfCall`). Without it, no list counts as shown. */
  readonly askedIn?: number | undefined;
  readonly replacement?: WorkerReplacement | undefined;
};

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
  const choice = selectTarget(work, request, await shownTo(tx, request, now));
  let selected: typeof choice = choice;
  // Only a stale target, or no work at all, has a better answer than these two.
  if (request.kind === "stop" && choice.kind !== "stale" && work.assignments.size > 0) {
    const assignments = listedOf(work, [...work.assignments.values()]);
    if (await sameTurn(tx, "stoppedIn", request, now)) {
      // Whatever it names, `all` included.
      selected = { kind: "again", assignments };
    } else if (request.all === true && (await sameTurn(tx, "noAllIn", request, now))) {
      // Whatever was shown, added or finished since: never `confirm`, which says to ask for `all` again.
      selected = { kind: "askAll", assignments };
    }
  }
  if (selected.kind !== "target") {
    await noteListed(tx, request, selected, now);
    return selected;
  }
  const { ids } = selected;
  if (ids.size === 0 && request.kind === "stop") return { kind: "nothing" };
  if (request.kind === "stop") {
    // No live run, no turn to hold a second Stop in: only the expired entries go.
    const inputs = await runInputsOf(tx, parent);
    if (inputs.length > 0 || state.stoppedIn !== undefined) {
      state.stoppedIn = {
        ...liveTurns(state.stoppedIn, now),
        ...(inputs.length === 0 ? {} : { [listKey(worker, parent)]: { inputs, at: now } }),
      };
    }
  }
  // The list was for this choice: a later Stop of several asks again.
  if (state.listed !== undefined) {
    const { [listKey(worker, parent)]: _used, ...listed } = liveLists(state.listed, now);
    state.listed = listed;
  }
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
  replies.pending = replies.pending.filter(({ id }) => !cancelled(work.replies.get(id) ?? []));

  // The epoch moves on, and the parent's other work with it: only the target's stamps are left behind.
  const before = await workerEpoch(tx, worker, parent);
  const epoch = await bumpWorkerEpoch(tx, worker, parent);
  for (const input of (await tx.doc(Proactive)).pending) {
    if (input.conversationId !== worker || input.assignmentEpoch !== before) continue;
    if (!input.reminderId.startsWith(parentRequestPrefix(parent))) continue;
    if (!cancelled([input.assignmentId ?? ""])) input.assignmentEpoch = epoch;
  }
  for (const reply of replies.pending) {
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

  const aborts = [...work.running].flatMap(([id, assignment]) => (ids.has(assignment) ? [id] : []));
  // A Stop of the worker's run ends what the owner allowed it for a while, as the web's Stop does (`halts.ts`).
  if (aborts.length > 0) await noteHalt(tx, worker);
  // Stored with the record: after a restart the tool's own recovery can end the run before the Stop is taken up again.
  const newest =
    aborts.length === 0
      ? undefined
      : (await tx.scanEntries({ conversationId: worker, order: "descending" }, 1)).items[0];
  const dropped = inState(["finished"], true);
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
    ...(dropped.length === 0 ? {} : { dropped }),
    ...(continuing.length === 0 ? {} : { continuing }),
    withdrawn: withdrawn.length,
    ...(aborts.length === 0 || work.others === 0 ? {} : { othersEnded: work.others }),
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
  settleWithdrawn(tx, [...withdrawn, ...late]);
  return { kind: "begun", record: copy(record) };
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
  const now = options.now ?? Date.now;
  const queued = await host.commit((tx) => findRecord(tx, requestId), context);
  if (queued === undefined || queued.phase === "done") return queued;
  return options.queue.run(queued.worker, async () => {
    // Read again in turn: another driver may have finished it meanwhile.
    let record = await host.commit((tx) => findRecord(tx, requestId), context);
    if (record === undefined || record.phase === "done") return record;
    const worker = await host.conversation(record.worker as ConversationId, context);
    if (record.phase === "stopping") {
      const aborts = new Set(record.aborts);
      if (worker !== undefined && aborts.size > 0) {
        const holds = await host.commit(async (tx) => {
          const inputs = (await tx.doc(LiveDoc, worker.id)).run?.inputs ?? [];
          if (!inputs.some((id) => aborts.has(id))) return false;
          await noteCancelled(tx, worker, requestId, aborts, now());
          const kept = await keepQueuedInputs(tx, worker.id);
          await updateRecord(tx, requestId, (stored) => ({
            ...stored,
            kept: [...(stored.kept ?? []), ...kept],
          }));
          return true;
        }, context);
        if (holds) await abortConversation(worker, context);
      }
      const next = record.replacement === undefined ? "restarting" : "admitting";
      record = await host.commit(async (tx) => {
        const stored = await findRecord(tx, requestId);
        const uncertain =
          worker === undefined || stored?.abortedAfter === undefined
            ? []
            : await outcomeUnknownSince(tx, worker.id, stored.abortedAfter);
        if (worker !== undefined) await releaseQueuedInputs(tx, worker.id, stored?.kept ?? []);
        return setPhase(tx, requestId, next, uncertain.length === 0 ? {} : { uncertain });
      }, context);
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
  });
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
 * Tells the worker's model that the work it is on was cancelled, in the commit just before the abort. Queued as a write,
 * because the run is live: an abort leaves writes queued, and Pi Durable places them before any waiting input, so the
 * note comes before whatever runs next, also after a restart. Once per control, by its request id.
 */
async function noteCancelled(
  tx: Tx,
  worker: WorkerHandle,
  requestId: string,
  aborts: ReadonlySet<number>,
  now: number,
): Promise<void> {
  // A reset waits: the cancelled messages leave the context with it, and the note would bring their text back.
  const resets = (await tx.doc(InboxDoc, worker.id)).items.some(
    (item) => item.mode === "write" && item.entry.head === "self",
  );
  if (resets) return;
  const texts = (await tx.doc(Proactive)).pending
    .filter((input) => input.conversationId === worker.id && aborts.has(input.submissionId))
    .map(({ instruction }) => `- ${quoted(instruction, 200)}`);
  // Every live input of a parent's is pending; without one, the note still says so rather than naming nothing.
  const what = texts.length === 0 ? "The work you were on" : "The work below";
  const content = stampInput(
    "system",
    [
      `${what} was cancelled before you finished it. Don't continue it, answer it or bring it up. Messages after this note are separate work: do those as usual.`,
      ...texts,
    ].join("\n"),
    (await tx.doc(AgentSettings)).timeZone,
    now,
  );
  // pi-ledger L19: an abort leaves queued writes in place, and a boundary places them before any input.
  // Not `admitChecked`: a full queue must never stop a Stop, and the note is small.
  await worker.admit(tx, {
    type: "write",
    requestId: `cancelled:${requestId}`,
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
