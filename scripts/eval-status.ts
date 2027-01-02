/**
 * `pnpm eval:status` (MIPI-237): runs `evals/status/` on real models, to see whether a bot looks up what is switched off
 * for it and says where to turn it on. Run it again when a bot's model or the wording changes. The options are in
 * `model-evals.ts`; nothing is sent without `--send`.
 */
import { readdir, readFile } from "node:fs/promises";
import { DEFAULT_MODEL_ID } from "../src/agent/pi/models.ts";
import { evalCommand } from "./model-evals.ts";
import {
  type Complete,
  gradeStatus,
  MAX_ROUNDS,
  parseStatusEval,
  runStatus,
  statusPrompt,
  statusTools,
} from "./status-evals.ts";

const dir = new URL("../evals/status/", import.meta.url);
const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
const off = { computers: { main: true, bot: false } };

await evalCommand({
  name: "status",
  cases: await Promise.all(
    files.map(async (file) =>
      parseStatusEval(JSON.parse(await readFile(new URL(file, dir), "utf8")), file),
    ),
  ),
  models: ["hy4-flash", DEFAULT_MODEL_ID],
  maxRounds: MAX_ROUNDS,
  promptCharacters: (await statusPrompt(off)).length + JSON.stringify(statusTools(off)).length,
  run: (test, complete) => runStatus(test, complete as Complete),
  grade: gradeStatus,
});
