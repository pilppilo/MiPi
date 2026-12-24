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
 * A run that answers work a parent (MiPi or a purpose bot) handed this bot is stopped through that work's own control
 * (`worker-control.ts`, MIPI-157 PR 4), begun in the same commit: it tells the bot's model the work is cancelled, drops
 * a late answer and tells the parent. Never the two one after the other: whichever came first would start what the other
 * is about to stop. `stopWorker` is the Stop from the parent's chat, for all the parent has there.
 */
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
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
  type TakenInput,
  takeQueuedInputs,
  type Tx,
} from "./pi/durable.ts";
import { archivedRefusal, isArchived } from "./archive.ts";
import { isPaused } from "./gates.ts";
import { noteHalt } from "./halts.ts";
import type { Origins } from "./origin.ts";
import { PAUSED_REPLY } from "./spend.ts";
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
  ...(stop.controls === undefined ? {} : { controls: [...stop.controls] }),
});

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
        const record: StopRecord = {
          requestId,
          conversationId: conversation.id,
          at: now,
          withdrawn: taken.map(textOf),
          phase: parent !== undefined && work.controls.length === 0 ? "done" : "stopping",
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
        if (parent === undefined && !work.halted) await noteHalt(tx, conversation.id);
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
      // They abort the run and start what waits, or leave that to the next start while MiPi is paused.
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
      await abortConversation(conversation, context);
      await this.#harness.commit((tx) => setPhase(tx, stop.requestId, "restarting"), context);
    }
    await this.#arm();
    await this.#harness.commit(async (tx) => {
      // Paused holds every model call: the next start without the pause goes on from here.
      if (await isPaused(tx)) return;
      const waiting = (await tx.doc(InboxDoc, conversation.id)).items.some(
        ({ mode }) => mode !== "write",
      );
      const running = (await tx.doc(LiveDoc, conversation.id)).run !== undefined;
      if (waiting && !running && !(await isArchived(tx, conversation.id))) {
        // pi-ledger L19: a write with empty `edits` runs the queue. A continue would join the run's inputs, and a
        // reminder's run would no longer count as one for the daily cap.
        await admitChecked(conversation, tx, {
          type: "write",
          entry: { kind: QUEUE_RESUMED_KIND, edits: [] },
        });
      }
      await setPhase(tx, stop.requestId, "done");
    }, context);
  }
}

async function setPhase(tx: Tx, requestId: string, phase: "restarting" | "done"): Promise<void> {
  const state = await tx.doc(RunControlDoc);
  state.stops = state.stops.map((stop) =>
    stop.requestId === requestId ? { ...copyStop(stop), phase } : copyStop(stop),
  );
}
