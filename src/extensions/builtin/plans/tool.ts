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
export const UPDATE_PLAN_DESCRIPTION = `Keep the plan for the work you are on. The owner sees it as your progress.

Call it first, before any other tool, when:
- the work takes three or more steps, such as looking up several things and comparing them
- you are asked for several things in one message, or given a list
- another bot hands you work like that
Call it on the way, before you go on, when a job turns out to have three or more steps left.
When in doubt, make the plan.

Don't call it for a chat, a question you can answer, or one or two quick actions, also when the second follows from the first.

Examples:
- "Compare these three hotels and tell me which to book": plan first: find the three hotels' pages, read their prices and reviews, compare them and pick.
- "Find a dentist who is open on Mondays, check my notes for the last visit, and draft a message to book": plan first.
- Another bot: "Check these three suppliers and send back their prices": plan first, the same as for the owner: find the three price pages, read them, send back the prices.
- "What do I need for a visa?", and the first page sends you to a page for each document: plan then, before you open them.
- "What time does the pharmacy close?": no plan.
- "Look up tomorrow's weather and set a reminder for an umbrella": no plan.

How:
- Make the steps in the order you work, so that one is finished before the next starts. What you look up at the same time is one step: "read the three pages", not a step for each page. Only what you do one after another gets a step of its own.
- Send the full list every time; it replaces the last one.
- Keep one step in_progress. When a step is really done, mark it completed and start the next in the same call, beside your next tool call: once the searches are back, for example, the call that opens the pages comes with the search step completed. Don't save the updates for the end.
- Mark a step you drop cancelled, instead of removing it. Add steps you find on the way.
- When a job is called off, mark its open steps cancelled before you answer: the owner still sees the plan until you do, whatever you say.
- When the work is done, mark the last step completed, and write your answer after that call, in full. Never write it beside the call: only your last message reaches whoever asked.
- Leave entries out to read the plan back when you no longer see it. Send an empty list to clear it.`;

/** What reading the plan back answers when there is none. */
export const NO_PLAN = "There is no plan for the work you are on.";

/** What a saved list is answered with: what to do about the plan next, since here the model reads it (MIPI-174). */
export function savedText(sent: readonly SentStep[]): string {
  if (sent.length === 0) return "Plan cleared.";
  const next = sent.some(isPlanStepOpen)
    ? KEEP_CURRENT
    : `${isDone(sent) ? ANSWER_NEXT : ""}${isDone(sent) && isCutShort(sent) ? CALLED_OFF : ""}`;
  return `Plan saved: ${planText(sent)}${next}`;
}

/** Without it, a plan stands still while the work is done, and then goes from nothing to all of it. */
const KEEP_CURRENT =
  "\n\nThe owner watches this list. Each time results come back, look which steps they finished, in any order, and " +
  `call ${UPDATE_PLAN_TOOL_NAME} with those completed, together with your next calls.`;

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
