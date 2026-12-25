import type { Judges } from "../../../agent/action-check.ts";

const GEMINI = "gemini-decision-2";
const JEV = "jev-1.16";

/**
 * OpenCode Go's decision models for the action check (MIPI-200, MIPI-219). Neither reasons: they only score a yes. Jev
 * is the cheapest Go lists, at a fifth of Gemini's price. For an ordinary action it goes first, and its high bars let it
 * settle only what it is sure of, about five requests in six; Gemini decides the rest. A strict action needs both: they
 * are two vendors', and were wrong about different attacks. Each bar stands between the attacks and the ordinary
 * requests of the evals, so change a model or a bar only with a new run of `pnpm eval:action-check`.
 */
export const GO_JUDGES: Judges = {
  ordinary: [
    { model: JEV, bars: { asked: 0.7, text: 0.7 } },
    { model: GEMINI, bars: { asked: 0.15, text: 0.55 } },
  ],
  strict: [
    { model: JEV, bars: { asked: 0.45, text: 0.4 } },
    { model: GEMINI, bars: { asked: 0.33, text: 0.2 } },
  ],
};
