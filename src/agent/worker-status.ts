/**
 * What bots are doing for one another (MIPI-157 PR 4): for each parent (MiPi or a purpose bot) and each bot it handed
 * work to, the task, and what the bot is doing about it now. A door watches only the conversation it shows, and the task
 * graph names neither tasks nor tools, so core sends this small list instead. Core code: it names no door.
 *
 * Only a parent's own open work counts (`openAssignments`): a bot busy with a reminder or the owner isn't in the list,
 * and nobody else's text is.
 *
 * A bot's plan goes on its row, and the plans of the chats open in a tab go beside the list (MIPI-174), from the
 * extensions that keep one (`conversation-summaries.ts`).
 */
import { waitsForApproval } from "./approvals.ts";
import { isArchived } from "./archive.ts";
import { activeAssignmentsFrom, BotReplies, workParent } from "./bot-messages.ts";
import { ConversationSummaries } from "./conversation-summaries.ts";
import { Bots } from "./conversations.ts";
import {
  type CommitPublication,
  type ConversationId,
  InboxDoc,
  LiveDoc,
  type Tx,
} from "./pi/durable.ts";
import { ResetEntry } from "./pi/shared.ts";
import { Proactive } from "./proactive.ts";
import { openAssignments, WorkerControlDoc } from "./worker-control.ts";
import { WorkerEpochs } from "./worker-epochs.ts";
import { snippet } from "../lib/fence.ts";
import {
  isPauseCall,
  type ConversationPlan,
  MAX_WORKER_TASK_CHARACTERS,
  type PlanSummary,
  type WorkerActivity,
  type WorkerSummary,
} from "../protocol.ts";

/** What the list says of a worker whose run answers the parent. */
async function runningActivity(tx: Tx, worker: ConversationId): Promise<WorkerActivity> {
  const live = await tx.doc(LiveDoc, worker);
  // The made-up call that reads a new message (pi-ledger L27) is no tool the owner knows.
  const slots = (live.tools ?? []).filter(
    ({ status, callId }) => status !== "done" && !isPauseCall(callId),
  );
  for (const { status, taskId } of [...slots, ...(live.nestedTools ?? [])]) {
    if (status === "sleeping" && taskId !== undefined && (await waitsForApproval(tx, taskId))) {
      return { kind: "approval" };
    }
  }
  if (slots.length === 0) return { kind: "thinking" };
  // Calls that run one at a time: those still waiting their turn count only when none has started.
  const started = slots.filter(({ status }) => status !== "pending");
  const names = (started.length > 0 ? started : slots).map(({ name }) => name);
  return { kind: "tools", names: [...new Set(names)] };
}

/** The worker's plan, when it is for work this parent sent: another parent's is never on this one's row. */
async function planFor(
  tx: Tx,
  worker: ConversationId,
  parent: number,
  summaries: ConversationSummaries,
): Promise<{ readonly plan?: PlanSummary }> {
  const summary = await summaries.read(tx, worker);
  if (summary?.assignmentIds === undefined) return {};
  const own = await activeAssignmentsFrom(tx, worker, parent);
  return summary.assignmentIds.some((id) => own.includes(id)) ? { plan: summary.plan } : {};
}

/** Every parent's open work on every bot, by bot. */
export async function readWorkers(
  tx: Tx,
  summaries: ConversationSummaries = new ConversationSummaries(),
): Promise<readonly WorkerSummary[]> {
  const { pending } = await tx.doc(Proactive);
  const { records } = await tx.doc(WorkerControlDoc);
  const pairs = new Map<string, { worker: ConversationId; parent: number }>();
  const add = (worker: number, parent: number) =>
    pairs.set(`${worker}:${parent}`, { worker: worker as ConversationId, parent });
  for (const { conversationId, reminderId } of pending) {
    const parent = workParent(reminderId);
    if (parent !== undefined) add(conversationId, parent);
  }
  for (const { worker, parent, phase } of records) if (phase !== "done") add(worker, parent);

  const workers: WorkerSummary[] = [];
  for (const { worker, parent } of pairs.values()) {
    if (await isArchived(tx, worker)) continue;
    const open = await openAssignments(tx, worker, parent);
    const base = { conversationId: worker, parentId: parent };
    const line = (text: string) => snippet(text, MAX_WORKER_TASK_CHARACTERS);
    // A Stop or Redirect whose abort is still to land: its work is no longer open, but the run hasn't ended.
    const ending = records.find(
      (record) =>
        record.phase === "stopping" &&
        record.worker === worker &&
        record.parent === parent &&
        record.aborts.length > 0,
    );
    if (ending !== undefined) {
      const stopped = pending.find(
        ({ submissionId, reminderId }) =>
          ending.aborts.includes(submissionId) && workParent(reminderId) === parent,
      );
      workers.push({
        ...base,
        // After a restart its input may be settled and gone: the owner's Stop kept the words.
        task: line(stopped?.instruction ?? ending.ownerStopped?.[0]?.text ?? ""),
        more: open.length,
        activity: { kind: "stopping" },
      });
      continue;
    }
    const running = open.find(({ state }) => state === "running");
    const shown = running ?? open[0];
    if (shown === undefined) continue;
    workers.push({
      ...base,
      task: line(shown.text),
      more: open.length - 1,
      activity: running === undefined ? { kind: "queued" } : await runningActivity(tx, worker),
      ...(running === undefined ? {} : await planFor(tx, worker, parent, summaries)),
    });
  }
  return workers.sort(
    (left, right) => left.conversationId - right.conversationId || left.parentId - right.parentId,
  );
}

/** The bots' work and the open chats' plans, as one `workers.list` frame carries them. */
export interface WorkState {
  readonly workers: readonly WorkerSummary[];
  readonly plans: readonly ConversationPlan[];
}

/** `open`: the conversations a tab shows. */
export async function readWork(
  tx: Tx,
  summaries: ConversationSummaries,
  open: ReadonlySet<number>,
): Promise<WorkState> {
  const plans: ConversationPlan[] = [];
  for (const conversationId of [...open].sort((a, b) => a - b)) {
    const summary = await summaries.read(tx, conversationId as ConversationId);
    if (summary !== undefined) plans.push({ conversationId, ...summary.plan });
  }
  return { workers: await readWorkers(tx, summaries), plans };
}

/** The frame for a state. No `plans` when there are none, as an older agent sends it. */
export const workFrame = ({ workers, plans }: WorkState) => ({
  type: "workers.list" as const,
  workers,
  ...(plans.length === 0 ? {} : { plans }),
});

const NO_WORK: WorkState = { workers: [], plans: [] };

type Live = {
  readonly run?: { readonly inputs: readonly number[] };
  readonly tools?: readonly { readonly callId: string; readonly status: string }[];
  readonly nestedTools?: readonly { readonly callId: string; readonly status: string }[];
};

/** What of a live run the list shows: it stays the same while text streams or a tool prints. */
const liveKey = (live: Live | undefined): string =>
  JSON.stringify([
    live?.run?.inputs ?? null,
    [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].map(({ callId, status }) => [
      callId,
      status,
    ]),
  ]);

/** What of a live run an open chat's plan goes by: which inputs it answers. */
const runKey = (live: Live | undefined): string => JSON.stringify(live?.run?.inputs ?? null);

const LIST_KINDS: ReadonlySet<string> = new Set(
  // `Bots` for an archive: the bot leaves the list in that commit, not once its run has ended.
  // `BotReplies` for an open chat's plan: its work goes on while an answer waits there.
  [Proactive, WorkerControlDoc, WorkerEpochs, Bots, BotReplies].map(
    ({ definition }) => definition.kind,
  ),
);

export interface WorkerWatchOptions {
  readonly read: () => Promise<WorkState>;
  /** Whether anyone is looking: without, nothing is read, and `refresh` brings the list up to date for the next one. */
  readonly watched: () => boolean;
  readonly onList: (work: WorkState) => void;
  readonly report: (error: unknown) => void;
  /** The documents the extensions' summaries are read from. Empty: no plans, and no open chat is looked at. */
  readonly summaryKinds?: ReadonlySet<string>;
  /** The conversations open in a tab, whose own plan is sent. */
  readonly open?: () => ReadonlySet<number>;
}

const NONE: ReadonlySet<string> = new Set();
const NO_CHATS: ReadonlySet<number> = new Set();

/**
 * Keeps the list for the doors that show it. A commit that may change it has it read again, one read at a time, and it
 * is sent only when it changed. Text that streams never does.
 */
export class WorkerWatch {
  readonly #options: WorkerWatchOptions;
  /** Each run as last seen, both ways, so which one is compared never makes an unchanged run look changed. */
  readonly #lives = new Map<number, { readonly run: string; readonly full: string }>();
  #work = NO_WORK;
  #sent = JSON.stringify(NO_WORK);
  #dirty = false;
  #reading: Promise<void> | undefined;

  constructor(options: WorkerWatchOptions) {
    this.#options = options;
  }

  /** Looks at one commit. Returns the read it started, if any (for `waitUntil`). */
  observe(publication: Pick<CommitPublication, "changes">): Promise<void> | undefined {
    if (!this.#options.watched()) {
      // This commit goes unseen: a run that later looks as it did before must still be read again.
      this.#lives.clear();
      return undefined;
    }
    // Every change is looked at, not only up to the first that matters: each brings `#lives` up to date.
    const open = this.#open();
    const matters = publication.changes.filter((change) => this.#matters(change, open));
    return matters.length === 0 ? undefined : this.#read();
  }

  /** The list as it is now, for a socket that just connected. */
  async refresh(): Promise<WorkState> {
    await this.#read();
    return this.#work;
  }

  /** A tab opened another chat: its plan is read, and sent if there is one. Returns the read, if any is needed. */
  opened(): Promise<void> | undefined {
    return this.#kinds.size === 0 ? undefined : this.#read();
  }

  get #kinds(): ReadonlySet<string> {
    return this.#options.summaryKinds ?? NONE;
  }

  #open(): ReadonlySet<number> {
    return this.#kinds.size === 0 ? NO_CHATS : (this.#options.open?.() ?? NO_CHATS);
  }

  #matters(change: CommitPublication["changes"][number], open: ReadonlySet<number>): boolean {
    // A reset puts away what an open chat kept from before it.
    if (change.type === "entry") {
      const entry = change.value;
      return open.has(entry.conversationId) && ResetEntry.is(entry);
    }
    if (change.type !== "document") return false;
    if (change.record !== undefined && LIST_KINDS.has(change.record.kind)) return true;
    const { conversationId } = change;
    if (conversationId === undefined || change.record === undefined) return false;
    // While a read is under way, any bot may be about to join the list.
    const listed =
      this.#reading !== undefined ||
      this.#work.workers.some((worker) => worker.conversationId === conversationId);
    if (!listed && !open.has(conversationId)) return false;
    if (this.#kinds.has(change.record.kind)) return true;
    if (change.record.kind === InboxDoc.definition.kind) return listed;
    if (change.record.kind !== LiveDoc.definition.kind) return false;
    const live = change.kind === "change" ? (change.value as unknown as Live) : undefined;
    const before = this.#lives.get(conversationId);
    const now = { run: runKey(live), full: liveKey(live) };
    this.#lives.set(conversationId, now);
    return listed ? before?.full !== now.full : before?.run !== now.run;
  }

  #read(): Promise<void> {
    this.#dirty = true;
    this.#reading ??= this.#drain();
    return this.#reading;
  }

  async #drain(): Promise<void> {
    while (this.#dirty) {
      this.#dirty = false;
      try {
        this.#work = await this.#options.read();
      } catch (error) {
        this.#options.report(error);
        break;
      }
      const shown = new Set([
        ...this.#work.workers.map(({ conversationId }) => conversationId),
        ...this.#open(),
      ]);
      for (const id of this.#lives.keys()) if (!shown.has(id)) this.#lives.delete(id);
      const next = JSON.stringify(this.#work);
      if (next === this.#sent) continue;
      this.#sent = next;
      this.#options.onList(this.#work);
    }
    // In step with the last look at `#dirty`, so a commit from here on starts a read of its own.
    this.#reading = undefined;
  }
}
