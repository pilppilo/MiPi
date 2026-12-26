/**
 * `update_plan` (MIPI-174): the model's one way to its plan (`plan.ts`). It sends the whole list, never a change to it.
 * Without `entries` it reads the plan back, which is how a plan outlasts a compaction in the model's own eyes. Safe to
 * replay: the same list finds its own steps again and keeps their ids.
 */
import { activeAssignmentIds } from "../../../agent/bot-messages.ts";
import { plainResetSince } from "../../../agent/conversation-summaries.ts";
import type { ToolRegistration } from "../../../agent/pi/durable.ts";
import { arr, obj, oneOf, opt, str } from "../../../agent/pi/schema.ts";
import { PLAN_STEP_STATUSES } from "../../../protocol.ts";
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

export const updatePlanTool: ToolRegistration = {
  name: UPDATE_PLAN_TOOL_NAME,
  // The whole list on every call and the four statuses are OpenCode's `todowrite` (MIT, see LICENSES/opencode.txt).
  description:
    "Write the plan for the work you are on: the owner sees it as your progress. Send the full list every time; it replaces the last one. " +
    "Leave entries out to read the stored plan back without changing it; send an empty list to clear it.",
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
        return text(
          readable ? planText(plan.entries) : "There is no plan for the work you are on.",
        );
      }
      const newest = Number((await tx.latestEntryId(id)) ?? 0);
      const next = withIds(plan, sent);
      plan.entries = next.entries;
      plan.nextId = next.nextId;
      plan.updatedAt = api.now();
      plan.entry = newest;
      if (active.length === 0) delete plan.assignmentIds;
      else plan.assignmentIds = active;
      return text(sent.length === 0 ? "Plan cleared." : `Plan saved: ${planText(sent)}`);
    }, context);
  },
};
