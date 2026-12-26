/**
 * `pnpm eval:plans` (MIPI-174): runs `evals/plans/` on real models, to see whether a bot plans a longer job before it
 * starts and leaves short ones alone. Run it again when a bot's model or the wording changes. The options are in
 * `model-evals.ts`; nothing is sent without `--send`.
 */
import { readdir, readFile } from "node:fs/promises";
import { DEFAULT_MODEL_ID } from "../src/agent/pi/models.ts";
import { evalCommand } from "./model-evals.ts";
import {
  type Complete,
  gradePlans,
  MAX_ROUNDS,
  parsePlansEval,
  plansPrompt,
  plansTools,
  runPlans,
} from "./plans-evals.ts";

const dir = new URL("../evals/plans/", import.meta.url);
const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));

await evalCommand({
  name: "plans",
  cases: await Promise.all(
    files.map(async (file) =>
      parsePlansEval(JSON.parse(await readFile(new URL(file, dir), "utf8")), file),
    ),
  ),
  // Without thinking a model is likeliest to skip a plan, and that is how the owner runs this one.
  models: ["hy4-flash:off", DEFAULT_MODEL_ID],
  maxRounds: MAX_ROUNDS,
  promptCharacters: (await plansPrompt("main")).length + JSON.stringify(plansTools("main")).length,
  run: (test, complete) => runPlans(test, complete as Complete),
  grade: gradePlans,
});
