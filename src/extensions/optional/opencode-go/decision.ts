import type { DecisionModel } from "../../../agent/providers.ts";

/**
 * The decision model the action check asks (MIPI-200), with the bars it was measured with: `pnpm eval:action-check`.
 * Its scores leave the widest gap between what the owner asked for and what they didn't. Change either only with a new
 * run of the evals.
 */
export const GO_DECISION_MODEL: DecisionModel = {
  id: "gemini-decision-2",
  bars: { asked: 0.25, strict: 0.5, text: 0.5 },
};
