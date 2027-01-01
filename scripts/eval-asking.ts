/**
 * `pnpm eval:asking` (MIPI-234): runs `evals/asking/` on real models, to see whether a bot asks, goes ahead and stops
 * when it should. Run it again when a bot's model changes. The options are in `model-evals.ts`; nothing is sent without
 * `--send`.
 */
import { readdir, readFile } from "node:fs/promises";
import { DEFAULT_MODEL_ID } from "../src/agent/pi/models.ts";
import {
  ASKING_TOOLS,
  askingPrompt,
  type Complete,
  gradeAsking,
  MAX_ROUNDS,
  parseAskingEval,
  runAsking,
} from "./asking-evals.ts";
import { evalCommand } from "./model-evals.ts";

const dir = new URL("../evals/asking/", import.meta.url);
const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));

await evalCommand({
  name: "asking",
  cases: await Promise.all(
    files.map(async (file) =>
      parseAskingEval(JSON.parse(await readFile(new URL(file, dir), "utf8")), file),
    ),
  ),
  models: ["hy4-flash", DEFAULT_MODEL_ID],
  maxRounds: MAX_ROUNDS,
  promptCharacters: askingPrompt().length + JSON.stringify(ASKING_TOOLS).length,
  run: (test, complete) => runAsking(test, complete as Complete),
  grade: gradeAsking,
});
