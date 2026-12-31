/**
 * The plan a chat keeps (`app.plan`, MIPI-174): the steps of the work it is on, replaced as a whole each time. It lives
 * in the chat's own document, so it outlasts a compaction and a restart. The model sends only what each step says and
 * its status; the ids come from here, so a step stays the same step on the owner's screen from one list to the next.
 *
 * A plan belongs to the work it was written for (MIPI-282, core's `chat-work.ts`), and the owner sees it only while that
 * work goes on: in the run that wrote it, in the bots that run handed something to, and in the run that reads their
 * answers. That holds the same for work the owner asked for, a reminder's and another bot's, and whether or not every
 * step was marked done. Other work starts with no plan, and never brings an old one back; writing the list again makes
 * it the plan of the work that is on now.
 */
import {
  type ConversationSummarySource,
  type SummaryContext,
} from "../../../agent/conversation-summaries.ts";
import { defineDoc } from "../../../agent/pi/durable.ts";
import { planProgress, type PlanStep, type PlanStepStatus } from "../../../protocol.ts";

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
  /** The work the chat was on then (`runWork`). Absent in one an older build wrote: that work is taken to be over. */
  work?: number[];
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

/**
 * Whether the model may read the plan back in a turn on `work` that answers the assignments `active`: always in the work
 * it was written for, as the owner sees it there. One made for the chat itself also later, while the chat is on no other
 * bot's work, so "go on" can pick up the steps that are left; one made for another bot's work never.
 */
export function isReadable(
  plan: Pick<PlanState, "assignmentIds" | "work">,
  work: readonly number[],
  active: readonly string[],
): boolean {
  if ((plan.work ?? []).some((id) => work.includes(id))) return true;
  return (plan.assignmentIds ?? []).length === 0 && active.length === 0;
}

async function isShown(plan: Readonly<PlanState>, context: SummaryContext): Promise<boolean> {
  return (
    plan.entries.length > 0 &&
    (await context.goesOn(plan.work ?? [])) &&
    !(await context.resetSince(plan.entry))
  );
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
