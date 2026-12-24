/**
 * Which conversations are stopping (MIPI-178): the one answer the composer, the Workbench and the strip of working bots
 * all show. A Stop this tab sent counts from the press until the agent answered. Any other (another tab's, a parent's)
 * counts while the agent says that its run is being stopped.
 */
import type { TaskGraph, WorkerSummary } from "../../protocol.ts";

/** The task that runs a conversation's turn: aborted, the whole turn ends. */
const RUN_TASK = "pi.generation";

export function stoppingConversations(
  pressed: ReadonlySet<number>,
  activity: TaskGraph | undefined,
  workers: readonly WorkerSummary[],
): ReadonlySet<number> {
  const found = [
    ...Object.values(activity?.tasks ?? {}).flatMap(({ kind, abortRequested, conversationId }) =>
      kind === RUN_TASK && abortRequested ? [Number(conversationId)] : [],
    ),
    ...workers.flatMap(({ activity: now, conversationId }) =>
      now.kind === "stopping" ? [conversationId] : [],
    ),
  ].filter((id) => !pressed.has(id));
  return found.length === 0 ? pressed : new Set([...pressed, ...found]);
}
