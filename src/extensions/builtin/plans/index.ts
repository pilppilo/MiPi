/**
 * The `plans` built-in (MIPI-174): `update_plan`, the plan each chat keeps (`plan.ts`), and what of it the owner sees
 * from outside the chat (core's `conversationSummary`). A document, a tool and two reminders (`reminder.ts`), with no
 * task, so nothing is left asleep where it is changed or taken out.
 */
import type { MipiExtension } from "../../../agent/extensions.ts";
import { defineExtension, GenerationTask, hook, section } from "../../../agent/pi/durable.ts";
import { planSummary } from "./plan.ts";
import { withPlanReminder } from "./reminder.ts";
import { UPDATE_PLAN_TOOL_NAME, updatePlanTool } from "./tool.ts";

/**
 * When to plan. Static, so the prefix stays cached: the plan itself is never put in a section (pi-ledger L3). Shown only
 * where the tool is offered. The tool's own description says the same with examples (`tool.ts`): models without thinking
 * skip a rule that stands in one place only. Its wording is measured, not guessed: run `pnpm eval:plans` after a change.
 */
export const PLANS_SECTION_TEXT =
  `Work that takes three or more steps starts with a plan: call ${UPDATE_PLAN_TOOL_NAME} before any other tool, also when ` +
  "nobody asked for a plan. It is such work when you are asked for several things, or to look up several things and " +
  "bring them together, by the owner or by another bot. When a job turns out bigger than it looked, such as a page that " +
  "sends you to several others, write the plan then, before you go on. Put the steps in the order you work, with what " +
  "you look up at the same time as one step, and mark each completed as you go on to the next, not all at the end; once " +
  "the last one is, write your full answer in a message of its own. Make no plan for a chat, a question you can answer, " +
  "or one or two quick actions. The owner sees the plan, so don't repeat it in your messages.";

export const plansSection = section("plans", (input) =>
  input.agent.tools.some((tool) => tool.name === UPDATE_PLAN_TOOL_NAME)
    ? PLANS_SECTION_TEXT
    : undefined,
);

export const PLANS_CAPABILITY = "plans";

export const plansExtension: MipiExtension = {
  name: "plans",
  tier: "builtin",
  replaceable: true,
  pi: defineExtension({
    name: "plans",
    tools: [updatePlanTool],
    sections: [plansSection],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => {
          const reminded = withPlanReminder(messages);
          if (reminded === undefined) return undefined;
          // Only where the tool is offered: a conversation can have the extension without it.
          const { tools } = await api.agent(context);
          return tools.some(({ name }) => name === UPDATE_PLAN_TOOL_NAME)
            ? { messages: reminded }
            : undefined;
        },
      }),
    ],
  }),
  conversationSummary: planSummary,
  capabilities: [PLANS_CAPABILITY],
};
