/**
 * What a reminder's run changed (MIPI-236), so the owner is told whatever the bot says. A tool that changes something
 * outside MiPi notes it here right before the request goes out, and says afterwards how it ended:
 *
 * - The note is stored before the request is sent, as a change whose outcome nobody knows. Whatever cuts the call off
 *   after that (a Stop, a restart, a timeout), the note stands. A tool's result can't carry it: Pi Durable runs no
 *   `afterTools` hook after a Stop, and stores a running call's details up to a second late.
 * - Only a run with a reminder or a wake in it (`owner-automated`) is noted. On the owner's own turn the owner is there.
 * - `reconcileAnswers` (`proactive.ts`) tells the owner and removes the notes, in the commit that settles the reminder.
 * - What a bot changed in work a reminder handed it (MIPI-246) goes back with its answer (`CarriedChange`), and is noted
 *   again on that answer in the chat that asked, so it is told with what that chat says to the owner. When no answer gets
 *   there, `tellCarried` tells the owner at once.
 *
 * Core code: it names no tool, door or extension. An older build ignores the document.
 */
import type { Context } from "./pi/context.ts";
import { type ConversationId, defineDoc, type ToolExecutionApi, type Tx } from "./pi/durable.ts";
import type { Delivery, DeliveryDestination } from "./delivery.ts";
import { connectorsOf } from "./connectors.ts";
import type { SendWatch } from "./outbound.ts";
import {
  type ChangeEntryData,
  changeName,
  changesAlone,
  type ChangeTally,
  tallyChanges,
} from "../lib/change-line.ts";

export type NotedChange = {
  /** The tool call's task. */
  readonly call: number;
  /** The run's inputs when the request went out. */
  readonly inputs: number[];
  readonly service: string;
  readonly tool: string;
  readonly action?: string;
  outcome: ChangeTally["outcome"];
  /** The bot that made it, when the note came with that bot's answer. An older build neither writes nor reads it. */
  readonly by?: string;
};

/** A change on its way to the chat that handed the work over: without the inputs, which are that chat's own there. */
export type CarriedChange = Omit<NotedChange, "inputs" | "by"> & { readonly by: string };

/** Stored changes read back, which another build may have written: anything not understood is left out. */
export function readCarried(value: unknown): CarriedChange[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((change: unknown): CarriedChange[] => {
    if (change === null || typeof change !== "object") return [];
    const { call, service, tool, action, outcome, by } = change as Record<string, unknown>;
    if (typeof call !== "number" || typeof service !== "string" || typeof tool !== "string")
      return [];
    if (typeof by !== "string" || (outcome !== "changed" && outcome !== "uncertain")) return [];
    return [
      { call, service, tool, outcome, by, ...(typeof action === "string" ? { action } : {}) },
    ];
  });
}

export const RunChanges = defineDoc<{ changes: NotedChange[] }>({
  kind: "app.run-changes",
  version: 1,
  scope: "session",
  initial: () => ({ changes: [] }),
  checkpointWhen: (value) => value.changes.length === 0,
});

/** How a noted change ended. `none`: it never went out, or was turned away before anything ran. */
export type ChangeEnding = "changed" | "uncertain" | "none";

/** One call's note: stored as its request goes out, and taken back when that one was turned away. */
export interface ChangeNote extends SendWatch {
  /** Says how the request ended. Does nothing when none went out, or the owner was told meanwhile. */
  ended(ending: ChangeEnding): Promise<void>;
}

export function changeNote(
  api: ToolExecutionApi,
  context: Context,
  what: { readonly service: string; readonly tool: string; readonly action?: string },
): ChangeNote {
  const call = Number(api.taskId);
  let noted = false;
  const ended = async (ending: ChangeEnding): Promise<void> => {
    // Already stored as uncertain.
    if (!noted || ending === "uncertain") return;
    await api.commit(async (tx) => {
      const doc = await tx.doc(RunChanges);
      if (ending === "none") {
        doc.changes = doc.changes.filter((change) => change.call !== call);
        return;
      }
      const change = doc.changes.find((one) => one.call === call);
      if (change !== undefined) change.outcome = ending;
    }, context);
    if (ending === "none") noted = false;
  };
  return {
    ended,
    turnedAway: () => ended("none"),
    async sending() {
      if (noted) return;
      noted = await api.commit(async (tx) => {
        const inputs = await connectorsOf(api.registry).origins.runInputs(tx, api.conversationId);
        if (!inputs.some(({ authority }) => authority === "owner-automated")) return false;
        const doc = await tx.doc(RunChanges);
        doc.changes = [
          ...doc.changes.filter((change) => change.call !== call),
          {
            call,
            inputs: inputs.map(({ submissionId }) => submissionId),
            service: changeName(what.service),
            tool: changeName(what.tool),
            ...(what.action === undefined ? {} : { action: what.action }),
            outcome: "uncertain",
          },
        ];
        return true;
      }, context);
    },
  };
}

const tallied = (changes: readonly Omit<NotedChange, "inputs">[]): ChangeTally[] =>
  tallyChanges(
    changes.map(({ service, tool, action, outcome }) => ({
      service,
      tool,
      outcome,
      ...(action === undefined ? {} : { action }),
    })),
  );

/** What the runs of these inputs changed, and every input that was in one of them when it did. */
export function changesOf(
  changes: readonly NotedChange[],
  submissionIds: ReadonlySet<number>,
): {
  readonly tallies: ChangeTally[];
  readonly inputs: ReadonlySet<number>;
  /** The bots that made them: undefined for the chat's own. */
  readonly by: ReadonlySet<string | undefined>;
} {
  const theirs = changes.filter(({ inputs }) => inputs.some((id) => submissionIds.has(id)));
  return {
    tallies: tallied(theirs),
    inputs: new Set(theirs.flatMap(({ inputs }) => inputs)),
    by: new Set(theirs.map(({ by }) => by)),
  };
}

/** What a bot is called in what is stored and told: a name is made one plain line, as a service's is. */
export const botSubject = (name: string | undefined): string =>
  name === undefined ? "A bot" : changeName(name);

/** Notes carried changes on the answer that brought them, in the commit that admits it. */
export async function noteCarried(
  tx: Tx,
  submissionId: number,
  changes: readonly CarriedChange[],
): Promise<void> {
  if (changes.length === 0) return;
  const doc = await tx.doc(RunChanges);
  doc.changes = [
    ...doc.changes,
    ...changes.map((change) => ({ ...change, inputs: [submissionId] })),
  ];
}

/** The chat's own copy of a told change. Append it last: a commit can't read a table after it wrote one. */
export type ChangeEntry = {
  readonly conversationId: ConversationId;
  readonly data: ChangeEntryData;
};

/**
 * Tells the owner what a bot changed when no answer of its brings that to them: in the chat they asked from
 * (`ownerReply`), and always in the chat that gave the work, with an alert when that is the only place and nobody is
 * looking. Returns that chat's entry for the caller to append.
 */
export async function tellCarried(
  tx: Tx,
  delivery: Delivery,
  told: {
    /** The chat that gave the work. */
    readonly chat: number;
    readonly ownerReply?: DeliveryDestination | undefined;
    readonly changes: readonly CarriedChange[];
  },
  watched: () => boolean,
  now: number,
): Promise<ChangeEntry | undefined> {
  const { chat, ownerReply, changes } = told;
  if (changes.length === 0) return undefined;
  const data: ChangeEntryData = {
    subject: [...new Set(changes.map(({ by }) => by))].join(" and "),
    changes: tallied(changes),
  };
  const id = `changes:call:${Math.min(...changes.map(({ call }) => call))}`;
  if (ownerReply !== undefined && delivery.canPush(ownerReply)) {
    const message = { id: `${id}:${delivery.key(ownerReply)}`, text: changesAlone(data) };
    await delivery.send(tx, ownerReply, message, now);
  } else if (!watched()) {
    await delivery.notify(tx, id, { kind: "activity", conversationId: chat }, now);
  }
  const conversationId = chat as ConversationId;
  return (await tx.conversation(conversationId)) === undefined
    ? undefined
    : { conversationId, data };
}
