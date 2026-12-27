/**
 * `update_plan` (MIPI-174): the model's one way to its plan (`plan.ts`). It sends the whole list, never a change to it.
 * Without `entries` it reads the plan back, which is how a plan outlasts a compaction in the model's own eyes. Safe to
 * replay: the same list finds its own steps again and keeps their ids.
 */
import { activeAssignmentIds } from "../../../agent/bot-messages.ts";
import { plainResetSince } from "../../../agent/conversation-summaries.ts";
import type { ToolRegistration } from "../../../agent/pi/durable.ts";
import { arr, obj, oneOf, opt, str } from "../../../agent/pi/schema.ts";
import { isPlanStepOpen, PLAN_STEP_STATUSES } from "../../../protocol.ts";
import {
  isForCurrentWork,
  MAX_PLAN_STEPS,
  MAX_STEP_CHARACTERS,
  PlanDoc,
  planText,
  type SentStep,
  stepText,
  withIds,
} from "./plan.ts";
import { preparePlanArguments } from "./prepare.ts";

export const UPDATE_PLAN_TOOL_NAME = "update_plan";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/**
 * When to plan, when not to, and how, with examples. The structure, the whole list on every call and the four statuses
 * follow OpenCode's `todowrite` (MIT, see LICENSES/opencode.txt), in MiPi's own words and for its kind of work.
 */
export const UPDATE_PLAN_DESCRIPTION = `Create and update the plan for the work you are on. The owner sees it as your working plan.

Use it proactively, before any other tool, when a task has 3 or more distinct steps, or when you are given several tasks, by the owner or by another bot. Skip it for a single simple task or a purely conversational request. When in doubt, use it.

- Send the full list on every call; it replaces the previous one. Leave entries out to read it back. An empty list clears it.
- Mark a step in_progress before you begin it, one at a time, and completed immediately when it's actually done. Never batch completions.
- Mark the steps of a job that is called off cancelled before you answer.
- When the last step is completed, write your whole answer in your next message, not beside the call.`;

/** What reading the plan back answers when there is none. */
export const NO_PLAN = "There is no plan for the work you are on.";

/** What a saved list is answered with. It says what to do about the plan next. */
export function savedText(sent: readonly SentStep[]): string {
  if (sent.length === 0) return "Plan cleared.";
  const planned = `Plan saved: ${planText(sent)}`;
  if (sent.some(isPlanStepOpen)) return planned;
  if (!isDone(sent)) return planned;
  return `${planned}${ANSWER_NEXT}${isCutShort(sent) ? CALLED_OFF : ""}`;
}

/** Every step closed, and some of them done: a job dropped whole has nothing to report. */
const isDone = (sent: readonly SentStep[]): boolean =>
  !sent.some(isPlanStepOpen) && sent.some(({ status }) => status === "completed");

/** Some steps were dropped: they weren't needed, or the whole job was called off halfway. The list can't tell which. */
const isCutShort = (sent: readonly SentStep[]): boolean =>
  sent.some(({ status }) => status === "cancelled");

const CALLED_OFF =
  "\n\nBut if you dropped steps because the job was called off, say nothing of what you found: answer only the newest " +
  "message.";

/**
 * Some models write the answer beside the call that closes the plan, and then end with a line that only points to it. An
 * answer that leaves the chat (Telegram, another bot) is the run's last message alone, so what they found would be lost.
 */
const ANSWER_NEXT =
  "\n\nNow write your whole answer, with everything you found, also what you already wrote beside a call: only your " +
  "next message reaches whoever asked. If this is a check that found nothing to report, answer as you were told to for " +
  "that instead.";

export const updatePlanTool: ToolRegistration = {
  name: UPDATE_PLAN_TOOL_NAME,
  description: UPDATE_PLAN_DESCRIPTION,
  parameters: obj({
    entries: opt(
      arr(
        obj({
          content: str({
            minLength: 1,
            maxLength: MAX_STEP_CHARACTERS,
            description:
              "The step, in a few plain words. Keep the wording when only its status changes",
          }),
          status: oneOf(PLAN_STEP_STATUSES),
        }),
        { maxItems: MAX_PLAN_STEPS, description: "Every step, in order, also the finished ones" },
      ),
    ),
  }),
  prepareArguments: preparePlanArguments as NonNullable<ToolRegistration["prepareArguments"]>,
  replay: "safe",
  // Only this chat's own plan.
  action: () => ({ kind: "local" }),
  execute: async (args, api, context) => {
    const { entries } = args as { entries?: readonly SentStep[] };
    const sent = entries?.map(({ content, status }) => ({ content: stepText(content), status }));
    if (sent?.some(({ content }) => content === "") === true) {
      throw new Error("A step is empty. Say in a few words what it is.");
    }
    const id = api.conversationId;
    return api.commit(async (tx) => {
      const active = await activeAssignmentIds(tx, id);
      const plan = await tx.doc(PlanDoc, id);
      if (sent === undefined) {
        const readable =
          plan.entries.length > 0 &&
          isForCurrentWork(plan, active) &&
          // What the chat read before a plain reset is behind it, and a step may repeat it.
          !(await plainResetSince(tx, id, plan.entry));
        return text(readable ? planText(plan.entries) : NO_PLAN);
      }
      const newest = Number((await tx.latestEntryId(id)) ?? 0);
      const next = withIds(plan, sent);
      plan.entries = next.entries;
      plan.nextId = next.nextId;
      plan.updatedAt = api.now();
      plan.entry = newest;
      if (active.length === 0) delete plan.assignmentIds;
      else plan.assignmentIds = active;
      return text(savedText(sent));
    }, context);
  },
};
