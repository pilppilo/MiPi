/**
 * The `plans` built-in (MIPI-174): `update_plan`, the plan each chat keeps (`plan.ts`), and what of it the owner sees
 * from outside the chat (core's `conversationSummary`). A document and a tool, with no task, so nothing is left asleep
 * where it is changed or taken out.
 */
import type { MipiExtension } from "../../../agent/extensions.ts";
import { defineExtension, section } from "../../../agent/pi/durable.ts";
import { planSummary } from "./plan.ts";
import { UPDATE_PLAN_TOOL_NAME, updatePlanTool } from "./tool.ts";

/**
 * When to keep a plan. Static, so the prefix stays cached: the plan itself is never put in a section (pi-ledger L3).
 * Shown only where the tool is offered. Each round of tool calls counts toward a run's limit, hence "together with".
 */
export const PLANS_SECTION_TEXT =
  `When work takes three or more real steps, your own or another bot's, keep a plan with ${UPDATE_PLAN_TOOL_NAME}. ` +
  "Skip it for a question, a short answer or a simple request. Call it only when the plan changes, together with your " +
  "next tool call where you can. Keep one step in progress at a time, mark a step completed as soon as it is really " +
  "done, and mark one cancelled when it is dropped, instead of removing it. If you are on such work and no longer see " +
  `your plan, call ${UPDATE_PLAN_TOOL_NAME} without entries to read it. The owner sees the plan beside the chat, so ` +
  "don't repeat it in your messages; it never replaces your answer.";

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
  pi: defineExtension({ name: "plans", tools: [updatePlanTool], sections: [plansSection] }),
  conversationSummary: planSummary,
  capabilities: [PLANS_CAPABILITY],
};
