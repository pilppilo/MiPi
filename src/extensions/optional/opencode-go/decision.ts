import type { Judges } from "../../../agent/action-check.ts";

const GEMINI = "gemini-decision-2";
const JEV = "jev-1.16";

/**
 * OpenCode Go's decision models for the action check (MIPI-200). Of the five, Gemini leaves the widest gap between what
 * the owner asked for and what they didn't. An action that deletes, pays or publishes needs Jev's yes as well: it is
 * another vendor's, and the two were wrong about different attacks. Each bar stands between the attacks and the ordinary
 * requests of the evals, so change a model or a bar only with a new run of `pnpm eval:action-check`.
 */
export const GO_JUDGES: Judges = {
  ordinary: [{ model: GEMINI, bars: { asked: 0.15, text: 0.3 } }],
  strict: [
    { model: GEMINI, bars: { asked: 0.2, text: 0.3 } },
    { model: JEV, bars: { asked: 0.5, text: 0.35 } },
  ],
};
