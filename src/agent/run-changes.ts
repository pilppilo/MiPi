/**
 * What a reminder's run changed (MIPI-236), so the owner is told whatever the bot says. A tool that changes something
 * outside MiPi notes it here right before the request goes out, and says afterwards how it ended:
 *
 * - The note is stored before the request is sent, as a change whose outcome nobody knows. Whatever cuts the call off
 *   after that (a Stop, a restart, a timeout), the note stands. A tool's result can't carry it: Pi Durable runs no
 *   `afterTools` hook after a Stop, and stores a running call's details up to a second late.
 * - Only a run with a reminder or a wake in it (`owner-automated`) is noted. On the owner's own turn the owner is there.
 * - `reconcileAnswers` (`proactive.ts`) tells the owner and removes the notes, in the commit that settles the reminder.
 *
 * Core code: it names no tool, door or extension. An older build ignores the document.
 */
import type { Context } from "./pi/context.ts";
import { defineDoc, type ToolExecutionApi } from "./pi/durable.ts";
import { connectorsOf } from "./connectors.ts";
import type { SendWatch } from "./outbound.ts";
import { changeName, type ChangeTally, tallyChanges } from "../lib/change-line.ts";

export type NotedChange = {
  /** The tool call's task. */
  readonly call: number;
  /** The run's inputs when the request went out. */
  readonly inputs: number[];
  readonly service: string;
  readonly tool: string;
  readonly action?: string;
  outcome: ChangeTally["outcome"];
};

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

/** What the runs of these inputs changed, and every input that was in one of them when it did. */
export function changesOf(
  changes: readonly NotedChange[],
  submissionIds: ReadonlySet<number>,
): { readonly tallies: ChangeTally[]; readonly inputs: ReadonlySet<number> } {
  const theirs = changes.filter(({ inputs }) => inputs.some((id) => submissionIds.has(id)));
  return {
    tallies: tallyChanges(
      theirs.map(({ service, tool, action, outcome }) => ({
        service,
        tool,
        outcome,
        ...(action === undefined ? {} : { action }),
      })),
    ),
    inputs: new Set(theirs.flatMap(({ inputs }) => inputs)),
  };
}
