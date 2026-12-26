import { admitChecked } from "./admission.ts";

import type { ImageContent } from "./pi/images.ts";
/**
 * Run control (MIPI-71): the owner stops a conversation's run, or sends a queued message now so it steers the run. Core
 * code: it names no door. A door says with `takesBack` (`origin.ts`) that its queued inputs can go back to the owner;
 * every other input is admitted with `onAbort: "keep"`, so a Stop never drops a Telegram message, a relay request, a
 * reminder or another bot's message.
 *
 * A Stop is three steps, each safe to repeat: withdraw the inputs that go back to the owner (one commit, with their text
 * in the record), abort the run, then start what stayed queued. The record (`app.run-control`) makes a retried command
 * return the same text without stopping a newer run, and lets the next start finish a Stop that a restart cut short.
 *
 * The model has to know about it too (MIPI-196), or it goes back to the stopped request later. The commit just before
 * the abort queues a note that says so (`stop-notes.ts`), and the one after it gives the model back the text it had
 * written, which Pi Durable leaves out and the owner still sees ("carry on", "make that shorter").
 *
 * A run that answers work a parent (MiPi or a purpose bot) handed this bot is stopped through that work's own control
 * (`worker-control.ts`, MIPI-157 PR 4), begun in the same commit: it tells the bot's model the work is cancelled, drops
 * a late answer and tells the parent. Never the two one after the other: whichever came first would start what the other
 * is about to stop. `stopWorker` is the Stop from the parent's chat, for all the parent has there.
 */
import type { AssistantMessage } from "./pi/ai.ts";
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import {
  abortConversation,
  AssistantEntry,
  type Conversation,
  type ConversationId,
  type Cursor,
  defineDoc,
  type EntryId,
  type Harness,
  InboxDoc,
  LiveDoc,
  settleWithdrawn,
  type SubmissionId,
  type TakenInput,
  takeQueuedInputs,
  type Tx,
} from "./pi/durable.ts";
import { archivedRefusal, isArchived } from "./archive.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import { isPaused } from "./gates.ts";
import { noteHalt } from "./halts.ts";
import type { Origins } from "./origin.ts";
import { PAUSED_REPLY } from "./spend.ts";
import { queueStopNote, STOPPED_NOTE } from "./stop-notes.ts";
import { KeyedSerialQueue } from "../lib/serial.ts";
import { beginOwnerStop, driveWorkerControl, resumeWorkerControls } from "./worker-control.ts";
import { parseStamp, QUEUE_RESUMED_KIND, userInputText } from "../protocol.ts";

const context = BACKGROUND_CONTEXT;

/** Finished Stops kept for a retried command: how many, and for how long. Unfinished ones are always kept. */
const MAX_FINISHED = 8;
const FINISHED_TTL_MS = 10 * 60_000;

type StopRecord = {
  readonly requestId: string;
  readonly conversationId: number;
  readonly at: number;
  /** The withdrawn messages, oldest first, without their stamps. */
  withdrawn: string[];
  /** `stopping`: the run is still to abort. `restarting`: what stayed queued is still to start. */
  readonly phase: "stopping" | "restarting" | "done";
  /** The inputs of the run to abort, for the note. Unset when none ran, and in an older build's Stop, which has none. */
  readonly aborts?: number[];
  /** That run's first entry, which stays its own: it tells the run from a newer one, and where its entries begin. */
  readonly first?: number;
  /** The workers' controls that end the run in this Stop's place, by request id. An older build aborts it itself. */
  readonly controls?: string[];
};

export const RunControlDoc = defineDoc<{ stops: StopRecord[] }>({
  kind: "app.run-control",
  version: 1,
  scope: "session",
  initial: () => ({ stops: [] }),
  checkpointWhen: () => true,
});

function attachments(input: TakenInput): ImageContent[] {
  if (!Array.isArray(input.content)) return [];
  return input.content.filter((part): part is ImageContent => part?.type === "image");
}
const textOf = ({ content }: TakenInput): string =>
  parseStamp(
    userInputText(Array.isArray(content) ? content.filter((p) => p?.type === "text") : content),
  ).text;

const copyStop = (stop: StopRecord): StopRecord => ({
  ...stop,
  withdrawn: [...stop.withdrawn],
  ...(stop.aborts === undefined ? {} : { aborts: [...stop.aborts] }),
  ...(stop.controls === undefined ? {} : { controls: [...stop.controls] }),
});

const stopNoteId = ({ requestId }: StopRecord): string => `stopped:${requestId}`;

/** What an abort left of an answer, as the model gets it back: its text alone, as an answer that ended there. */
function halfAnswer(message: AssistantMessage): AssistantMessage | undefined {
  // As a cut response (`cut-stream.ts`): a provider can refuse partial thinking, or a text signature, back.
  const content = message.content.flatMap((part) =>
    part.type === "text" && part.text.trim().length > 0
      ? [{ type: "text" as const, text: part.text }]
      : [],
  );
  if (content.length === 0) return undefined;
  const { api, provider, model, timestamp } = message;
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    role: "assistant",
    api,
    provider,
    model,
    timestamp,
    content,
    stopReason: "stop",
    // None: Pi Durable sizes the context by the newest answer's usage, and an unfinished one's may be only a part of it.
    usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
  };
}

export interface RunControlOptions {
  readonly harness: Harness;
  readonly origins: Pick<Origins, "takesBack">;
  /** Arms the alarm before anything can start a run: an early alarm is harmless, a missing one strands the turn. */
  readonly arm: () => Promise<void>;
  readonly now?: () => number;
  /** The agent's own (`Connectors.runQueue`), shared with the tools that stop a worker (MIPI-157). */
  readonly queue: KeyedSerialQueue<number>;
}

export class RunControl {
  readonly #harness: Harness;
  readonly #origins: Pick<Origins, "takesBack">;
  readonly #arm: () => Promise<void>;
  readonly #now: () => number;
  readonly #queue: KeyedSerialQueue<number>;

  constructor(options: RunControlOptions) {
    this.#harness = options.harness;
    this.#origins = options.origins;
    this.#arm = options.arm;
    this.#now = options.now ?? Date.now;
    this.#queue = options.queue;
  }

  /**
   * Runs `work` in step with the conversation's Stops. A door whose inputs `takesBack` admits them through here:
   * otherwise one admitted halfway through a Stop would be withdrawn by the abort, its text returned to nobody.
   */
  exclusive<T>(conversationId: number, work: () => Promise<T>): Promise<T> {
    return this.#queue.run(conversationId, work);
  }

  /** Stops the conversation's run. Returns the queued messages that go back to the owner, oldest first. */
  stop(conversation: Conversation, requestId: string): Promise<readonly string[]> {
    return this.#stop(conversation, requestId);
  }

  /**
   * Stops everything `parent` has open on `worker`, running or queued, and tells the parent (MIPI-157 PR 4). Returns the
   * owner's unread messages there, as `stop` does. When the parent's work only waits behind someone else's run, that run
   * and the owner's messages stay. With none of it left (it finished meanwhile), nothing is stopped.
   */
  stopWorker(worker: Conversation, parent: number, requestId: string): Promise<readonly string[]> {
    return this.#stop(worker, requestId, parent);
  }

  #stop(
    conversation: Conversation,
    requestId: string,
    parent?: number,
  ): Promise<readonly string[]> {
    return this.exclusive(conversation.id, async () => {
      const stop = await this.#harness.commit(async (tx) => {
        const state = await tx.doc(RunControlDoc);
        const known = state.stops.find((entry) => entry.requestId === requestId);
        if (known !== undefined) {
          if (known.conversationId !== conversation.id) {
            throw new Error(`Request ${requestId} was already used for another conversation`);
          }
          return copyStop(known);
        }
        const archived = await archivedRefusal(tx, conversation.id);
        if (archived !== undefined) throw new Error(archived);
        const now = this.#now();
        const work = await beginOwnerStop(
          tx,
          { worker: conversation.id, ...(parent === undefined ? {} : { parent }), requestId },
          now,
        );
        // pi-ledger L18: the unread messages leave in this commit, with their text in the record.
        const taken =
          parent !== undefined && !work.aborts
            ? []
            : await takeQueuedInputs(tx, conversation.id, (id) => this.#takesBack(tx, id));
        const run =
          parent === undefined && work.controls.length === 0
            ? (await tx.doc(LiveDoc, conversation.id)).run
            : undefined;
        const record: StopRecord = {
          requestId,
          conversationId: conversation.id,
          at: now,
          withdrawn: taken.map(textOf),
          phase: firstPhase(parent, work.controls.length > 0, run !== undefined),
          ...(run === undefined ? {} : { aborts: [...run.inputs] }),
          ...(run?.first === undefined ? {} : { first: Number(run.first) }),
          ...(work.controls.length === 0 ? {} : { controls: [...work.controls] }),
        };
        const finished = state.stops
          .filter(({ phase, at }) => phase === "done" && now - at < FINISHED_TTL_MS)
          .slice(-MAX_FINISHED);
        state.stops = [
          ...state.stops.filter(({ phase }) => phase !== "done"),
          ...finished,
          record,
        ].map(copyStop);
        // A control that ends the run has counted it already.
        if (!work.halted && (parent === undefined || work.aborts)) {
          await noteHalt(tx, conversation.id);
        }
        settleWithdrawn(tx, [...taken, ...work.taken]);
        return record;
      }, context);
      await this.#finish(conversation, stop);
      return stop.withdrawn;
    });
  }

  /**
   * Sends a queued message now: withdrawn and admitted again as a steer, in one commit, so its text is never lost or
   * sent twice. Refused when a run already took it, or when it isn't the owner's to take back. `content` words it again
   * (a fresh stamp); `requestId` is the door's id for the new input, so a retry finds it.
   */
  steer(
    conversation: Conversation,
    submissionId: number,
    requestId: string,
    content: (text: string) => string,
  ): Promise<SubmissionId> {
    return this.exclusive(conversation.id, async () => {
      await this.#arm();
      return this.#harness.commit(async (tx) => {
        const existing = await tx.submissionByRequest(conversation.id, requestId);
        if (existing !== undefined) return existing.id;
        const archived = await archivedRefusal(tx, conversation.id);
        if (archived !== undefined) throw new Error(archived);
        if (await isPaused(tx)) throw new Error(PAUSED_REPLY);
        const id = submissionId as SubmissionId;
        const record = await tx.submission(id);
        if (record?.conversationId !== conversation.id || record.status !== "queued") {
          throw new Error("That message is no longer waiting.");
        }
        if (!this.#origins.takesBack(record.requestId)) {
          throw new Error("Only a message you sent from the web can be sent now.");
        }
        const taken = await takeQueuedInputs(tx, conversation.id, (item) => item === id);
        const input = taken[0];
        if (input === undefined) throw new Error("That message is no longer waiting.");
        // Admitted before the old one settles: an admission must be the commit's first table write.
        const images = attachments(input);
        const text = content(textOf(input));
        const steered = await admitChecked(conversation, tx, {
          type: "input",
          content: images.length ? [{ type: "text", text }, ...images] : text,
          requestId,
          whenBusy: "steer",
        });
        settleWithdrawn(tx, taken);
        return steered;
      }, context);
    });
  }

  /**
   * Finishes the Stops a restart cut short, and starts what a pause kept queued. Then the same for the workers' Stops
   * and Redirects (MIPI-157, `worker-control.ts`), whose tool may never run again to finish them. One that fails never
   * holds up the others: what failed is thrown together at the end, and stays for the next start.
   */
  async resume(): Promise<void> {
    const errors = [
      ...(await this.#resumeStops()),
      ...(await resumeWorkerControls(this.#harness, {
        arm: this.#arm,
        now: this.#now,
        queue: this.#queue,
      })),
    ];
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; "),
      );
    }
  }

  async #resumeStops(): Promise<unknown[]> {
    const errors: unknown[] = [];
    // A snapshot: every start looks, and one with nothing to finish writes nothing.
    const stops = (await this.#harness.snapshot(RunControlDoc, context))?.stops ?? [];
    const open = stops.filter(({ phase }) => phase !== "done");
    for (const { requestId, conversationId } of open) {
      await this.exclusive(conversationId, async () => {
        // Read again in turn: a retried command may have finished it meanwhile.
        const stop = (await this.#harness.snapshot(RunControlDoc, context))?.stops.find(
          (entry) => entry.requestId === requestId,
        );
        const conversation = await this.#harness.conversation(
          conversationId as ConversationId,
          context,
        );
        if (stop !== undefined && conversation !== undefined) {
          await this.#finish(conversation, stop);
        }
      }).catch((error: unknown) => errors.push(error));
    }
    return errors;
  }

  async #takesBack(tx: Tx, id: SubmissionId): Promise<boolean> {
    return this.#origins.takesBack((await tx.submission(id))?.requestId);
  }

  async #finish(conversation: Conversation, stop: StopRecord): Promise<void> {
    if (stop.phase === "done") return;
    if (stop.controls !== undefined) {
      // They abort the run and start what waits, or leave that to the next start while MiPi is paused. The first ends the
      // run for all of them before it starts anything (MIPI-177).
      for (const control of stop.controls) {
        await driveWorkerControl(this.#harness, control, context, {
          arm: this.#arm,
          now: this.#now,
        });
      }
      await this.#harness.commit((tx) => setPhase(tx, stop.requestId, "done"), context);
      return;
    }
    if (stop.phase === "stopping") {
      if (await this.#prepareAbort(conversation, stop)) {
        await abortConversation(conversation, context);
      }
      await this.#harness.commit((tx) => setPhase(tx, stop.requestId, "restarting"), context);
    }
    await this.#arm();
    await this.#harness.commit(async (tx) => {
      const { items } = await tx.doc(InboxDoc, conversation.id);
      // Paused holds every model call: the next start without the pause goes on from here. Notes alone start none.
      if (items.some(({ mode }) => mode !== "write") && (await isPaused(tx))) return;
      const running = (await tx.doc(LiveDoc, conversation.id)).run !== undefined;
      const edits = await this.#keepHalfAnswer(tx, conversation.id, stop);
      // With only the note there, that is placed and nothing runs: left queued, the chat would count as busy.
      const waiting = items.length > 0 && !running;
      if ((waiting || edits.length > 0) && !(await isArchived(tx, conversation.id))) {
        // pi-ledger L19: a write with `edits`, also empty ones, runs the queue. A continue would join the run's inputs,
        // and a reminder's run would no longer count as one for the daily cap.
        // Not `admitChecked`: a full queue must never stop a Stop.
        await conversation.admit(tx, {
          type: "write",
          entry: { kind: QUEUE_RESUMED_KIND, edits },
        });
      }
      await setPhase(tx, stop.requestId, "done");
    }, context);
  }

  /**
   * The commit just before the abort. Whether there is still something to abort: the run may have ended by itself since
   * the Stop, and one that started after it is not the owner's to lose. While it goes on, its model gets the note.
   */
  #prepareAbort(conversation: Conversation, stop: StopRecord): Promise<boolean> {
    const { aborts, first } = stop;
    // Begun by an older build, which only aborts.
    if (aborts === undefined) return Promise.resolve(true);
    return this.#harness.commit(async (tx) => {
      const { run } = await tx.doc(LiveDoc, conversation.id);
      if (run === undefined || (first !== undefined && run.first !== first)) return false;
      // Its answer is settled and only its last tasks still run: nothing was cut off. Only when the Stop found it so:
      // one that answered since goes on to its end.
      if (run.inputs.length === 0) return aborts.length === 0;
      if (!run.inputs.some((id) => aborts.includes(id))) return false;
      await queueStopNote(tx, conversation, stopNoteId(stop), STOPPED_NOTE, this.#now());
      return true;
    }, context);
  }

  /**
   * The edit that gives the model the text of the answer this Stop cut off, or none. Pi Durable keeps that answer as an
   * `aborted` entry, which the chat shows and no request has. Only up to the Stop's own note: what comes after is a
   * later run's. A host that restarted meanwhile may have left several pieces, also before the Stop: the last one with
   * text is what was on screen, unless the model wrote a whole message after it.
   */
  async #keepHalfAnswer(tx: Tx, conversationId: ConversationId, stop: StopRecord) {
    const note = await tx.submissionByRequest(conversationId, stopNoteId(stop));
    // No note, nothing to go with: the run had ended, or a reset takes all of it away.
    if (note === undefined || stop.first === undefined) return [];
    const placed = note.type === "write" && note.status === "done" ? note.entry : undefined;
    const query = {
      conversationId,
      order: "descending" as const,
      minEntryId: stop.first as EntryId,
      ...(placed === undefined ? {} : { maxEntryId: placed }),
    };
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanEntries(query, RAW_ENTRY_BATCH, cursor);
      for (const entry of page.items) {
        const message = AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
        if (message?.role !== "assistant") continue;
        if (message.stopReason !== "aborted") return [];
        const kept = halfAnswer(message);
        // pi-ledger L28: an `aborted` message is left out of the context, so the text comes back as an edit.
        if (kept !== undefined) {
          return [{ target: entry.id, action: "replace" as const, messages: [kept] }];
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return [];
  }
}

/** Where a Stop begins. With no run there is nothing to abort, but what a failed run left queued still starts. */
function firstPhase(
  parent: number | undefined,
  controlled: boolean,
  running: boolean,
): StopRecord["phase"] {
  if (controlled) return "stopping";
  if (parent !== undefined) return "done";
  return running ? "stopping" : "restarting";
}

async function setPhase(tx: Tx, requestId: string, phase: "restarting" | "done"): Promise<void> {
  const state = await tx.doc(RunControlDoc);
  state.stops = state.stops.map((stop) =>
    stop.requestId === requestId ? { ...copyStop(stop), phase } : copyStop(stop),
  );
}
