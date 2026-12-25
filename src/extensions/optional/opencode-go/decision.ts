import type { Judges } from "../../../agent/action-check.ts";

const GEMINI = "gemini-decision-2";
const JEV = "jev-1.16";

/**
 * OpenCode Go's decision models for the action check (MIPI-200, MIPI-219). Neither reasons: they only score a yes. Jev
 * is the cheapest Go lists, at a fifth of Gemini's price, so it judges alone where it can. A strict action needs
 * Gemini's yes as well: it is another vendor's, and the two were wrong about different attacks. Each bar stands between
 * the attacks and the ordinary requests of the evals, so change a model or a bar only with a new run of
 * `pnpm eval:action-check`.
 */
export const GO_JUDGES: Judges = {
  ordinary: [{ model: JEV, bars: { asked: 0.45, text: 0.35 } }],
  strict: [
    { model: JEV, bars: { asked: 0.45, text: 0.35 } },
    { model: GEMINI, bars: { asked: 0.2, text: 0.25 } },
  ],
};
