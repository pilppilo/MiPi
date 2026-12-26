/**
 * The plan a chat keeps (`app.plan`, MIPI-174): the steps of the work it is on, replaced as a whole each time. It lives
 * in the chat's own document, so it outlasts a compaction and a restart. The model sends only what each step says and
 * its status; the ids come from here, so a step stays the same step on the owner's screen from one list to the next.
 *
 * When a plan is no longer shown:
 *
 * - One made for another bot's work is shown only while the chat works on that assignment. The next assignment starts
 *   with none, and never brings the old one back.
 * - One made in the chat itself goes once every step is done or dropped and the owner has written again, or the chat was
 *   reset. With steps left it stays, with the time it was last changed. It is not shown while the chat does another
 *   bot's work.
 */
import {
  type ConversationSummarySource,
  type SummaryContext,
} from "../../../agent/conversation-summaries.ts";
import { defineDoc } from "../../../agent/pi/durable.ts";
import {
  isPlanStepOpen,
  planProgress,
  type PlanStep,
  type PlanStepStatus,
} from "../../../protocol.ts";

/** With `MAX_STEP_CHARACTERS`, what bounds the document and the frame it is sent in. */
export const MAX_PLAN_STEPS = 40;
export const MAX_STEP_CHARACTERS = 200;

export type PlanState = {
  entries: { id: string; content: string; status: PlanStepStatus }[];
  /** The number of the next new step. It never goes back, also when the list is cleared. */
  nextId: number;
  updatedAt: number;
  /** The chat's newest entry when the plan was last written: what came after it is newer than the plan. */
  entry: number;
  /** The assignments the chat was on then, whoever sent them. Absent: it was on none. */
  assignmentIds?: string[];
};

export const PlanDoc = defineDoc<PlanState>({
  kind: "app.plan",
  version: 1,
  scope: "conversation",
  history: "latest",
  // A fork is a chat of its own, on no work yet.
  fork: "initial",
  initial: () => ({ entries: [], nextId: 1, updatedAt: 0, entry: 0 }),
  checkpointWhen: () => true,
});

/** A step as the model sends it. */
export type SentStep = { readonly content: string; readonly status: PlanStepStatus };

/** One line, with no space around it: what two steps are compared by. */
export const stepText = (content: string): string => content.replace(/\s+/g, " ").trim();

/**
 * The list the model sent, with ids: a step takes the id of a stored one that says exactly the same, each used once, so
 * two steps with one text never share an id. A new or reworded step gets the next number.
 */
export function withIds(
  stored: Pick<PlanState, "entries" | "nextId">,
  sent: readonly SentStep[],
): Pick<PlanState, "entries" | "nextId"> {
  const free = new Map<string, string[]>();
  for (const { id, content } of stored.entries) {
    free.set(content, [...(free.get(content) ?? []), id]);
  }
  let { nextId } = stored;
  const entries = sent.map(({ content, status }) => ({
    id: free.get(content)?.shift() ?? `s${nextId++}`,
    content,
    status,
  }));
  return { entries, nextId };
}

/** Whether the plan is for the work the chat is on now, or for the chat itself while it is on no one's. */
export function isForCurrentWork(
  { assignmentIds = [] }: Pick<PlanState, "assignmentIds">,
  active: readonly string[],
): boolean {
  return assignmentIds.length === 0
    ? active.length === 0
    : assignmentIds.some((id) => active.includes(id));
}

async function isShown(plan: Readonly<PlanState>, context: SummaryContext): Promise<boolean> {
  if (plan.entries.length === 0 || !isForCurrentWork(plan, context.activeAssignments)) return false;
  if ((plan.assignmentIds ?? []).length > 0) return true;
  return plan.entries.some(isPlanStepOpen) || !(await context.ownerMovedOnSince(plan.entry));
}

const copy = ({ id, content, status }: PlanStep): PlanStep => ({ id, content, status });

export const planSummary: ConversationSummarySource = {
  name: "plans",
  docKinds: [PlanDoc.definition.kind],
  read: async (tx, conversationId, context) => {
    const plan = await tx.doc(PlanDoc, conversationId);
    if (!(await isShown(plan, context))) return undefined;
    return {
      plan: { entries: plan.entries.map(copy), updatedAt: plan.updatedAt },
      ...(plan.assignmentIds === undefined ? {} : { assignmentIds: [...plan.assignmentIds] }),
    };
  },
};

const MARKS: Readonly<Record<PlanStepStatus, string>> = {
  pending: "[ ]",
  in_progress: "[~]",
  completed: "[x]",
  cancelled: "[-]",
};

/** What the model reads back: the counts on one line, then the list. */
export function planText(entries: readonly SentStep[]): string {
  const { completed, total } = planProgress(entries);
  const count = (status: PlanStepStatus) =>
    entries.filter((entry) => entry.status === status).length;
  const counts = [
    // Every step dropped: there is nothing to count.
    ...(total === 0 ? [] : [`${completed} of ${total} completed`]),
    ...(["in_progress", "pending", "cancelled"] as const).flatMap((status) =>
      count(status) === 0 ? [] : [`${count(status)} ${status.replace("_", " ")}`],
    ),
  ].join(", ");
  return [
    `${counts}.`,
    ...entries.map(({ content, status }) => `${MARKS[status]} ${content}`),
  ].join("\n");
}
