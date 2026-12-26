/**
 * `pnpm eval:asking` (MIPI-234): runs `evals/asking/` on real models, to see whether a bot asks, goes ahead and stops
 * when it should. Run it again when a bot's model changes.
 *
 * It only says how many requests it would make and what they would cost until `--send` is given. `--models a,b` picks
 * the models (default: `hy4-flash` and MiPi's default), `--passes 3` how often each case runs, `--only` the cases whose
 * id starts so.
 */
import { readdir, readFile } from "node:fs/promises";
import { loadEnvFile } from "node:process";
import { parseArgs } from "node:util";
import {
  type AskingEval,
  ASKING_TOOLS,
  askingPrompt,
  type AskingRun,
  type Complete,
  gradeAsking,
  MAX_ROUNDS,
  parseAskingEval,
  runAsking,
} from "./asking-evals.ts";
import {
  clampThinkingLevel,
  createGoModels,
  DEFAULT_MODEL_ID,
  MODEL_PROVIDER,
} from "../src/agent/pi/models.ts";
import { DEFAULT_THINKING_LEVEL } from "../src/agent/settings.ts";

/** Few at a time, and patient: the provider limits how fast it is asked. */
const AT_ONCE = 3;
const TRIES = 4;
/** For the estimate: what a run usually takes, and what each request adds and writes, in tokens. */
const USUAL_REQUESTS = 5;
const ADDED_TOKENS = 500;
const WRITTEN_TOKENS = 600;

async function loadCases(only: string | undefined): Promise<AskingEval[]> {
  const dir = new URL("../evals/asking/", import.meta.url);
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  const cases = await Promise.all(
    files.map(async (file) =>
      parseAskingEval(JSON.parse(await readFile(new URL(file, dir), "utf8")), file),
    ),
  );
  const chosen = cases.filter(({ id }) => only === undefined || id.startsWith(only));
  if (chosen.length === 0) throw new Error("No asking eval matches.");
  return chosen.sort((a, b) => a.row - b.row);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      models: { type: "string" },
      passes: { type: "string" },
      only: { type: "string" },
      send: { type: "boolean" },
      "env-file": { type: "string" },
    },
  });
  if (values["env-file"]) loadEnvFile(values["env-file"]);
  const passes = Number(values.passes || "3");
  if (!Number.isInteger(passes) || passes < 1) throw new Error("--passes takes a whole number.");
  const models = createGoModels((name) => process.env[name]);
  const asked = (values.models ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  const chosen = (asked.length === 0 ? ["hy4-flash", DEFAULT_MODEL_ID] : asked).map((id) => {
    const model = models.getModel(MODEL_PROVIDER, id);
    if (model === undefined) throw new Error(`Unknown ${MODEL_PROVIDER} model ${id}.`);
    return model;
  });
  const cases = await loadCases(values.only || undefined);

  const runs = cases.length * passes;
  const promptTokens = Math.ceil((askingPrompt().length + JSON.stringify(ASKING_TOOLS).length) / 4);
  for (const { id, cost } of chosen) {
    const estimate = (requests: number) => {
      const read = requests * promptTokens + (ADDED_TOKENS * requests * (requests - 1)) / 2;
      // As if nothing were cached.
      return (runs * (read * cost.input + requests * WRITTEN_TOKENS * cost.output)) / 1e6;
    };
    console.log(
      `PLAN ${id}: ${cases.length} cases x ${passes} = ${runs} runs, about ${runs * USUAL_REQUESTS} requests and $${estimate(USUAL_REQUESTS).toFixed(2)}; at most ${runs * MAX_ROUNDS} requests, about $${estimate(MAX_ROUNDS).toFixed(2)}`,
    );
  }
  if (values.send !== true) {
    console.log("Nothing was sent. Add --send to run it.");
    return;
  }
  if (!process.env.OPENCODE_API_KEY?.trim()) {
    throw new Error("Set OPENCODE_API_KEY or pass --env-file .dev.vars.");
  }

  for (const model of chosen) {
    const reasoning = clampThinkingLevel(model, DEFAULT_THINKING_LEVEL);
    const complete =
      (sessionId: string): Complete =>
      async (context) => {
        for (let attempt = 1; ; attempt += 1) {
          const reply = await models.completeSimple(model, context, {
            sessionId,
            ...(reasoning === "off" ? {} : { reasoning }),
            signal: AbortSignal.timeout(120_000),
          });
          if (reply.stopReason === "stop" || reply.stopReason === "toolUse") return reply;
          if (attempt === TRIES) {
            throw new Error(reply.errorMessage ?? `Model stopped with ${reply.stopReason}.`);
          }
          await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
        }
      };
    const passed = new Map(cases.map(({ id }) => [id, 0]));
    const done: AskingRun[] = [];
    const waiting = Array.from({ length: passes }, (_, pass) =>
      cases.map((test) => ({ test, pass: pass + 1 })),
    ).flat();
    await Promise.all(
      Array.from({ length: AT_ONCE }, async () => {
        for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
          const { test, pass } = next;
          const name = `${model.id} ${test.id} ${pass}`;
          try {
            const run = await runAsking(
              test,
              complete(`eval-asking-${model.id}-${test.id}-${pass}`),
            );
            done.push(run);
            const issues = gradeAsking(test, run);
            if (issues.length === 0) passed.set(test.id, passed.get(test.id)! + 1);
            const made = run.steps
              .map(({ call, args }) => (args === "{}" ? call : `${call} ${args.slice(0, 300)}`))
              .join(" > ");
            // The whole answer, for a pass too: a pattern can miss what a reader sees.
            console.log(
              `${issues.length === 0 ? "PASS" : "MISS"} ${name} (${run.requests} requests, $${run.cost.toFixed(5)}) ${issues.join(" ")} [${made}] ${JSON.stringify(run.answer.slice(0, 700))}`,
            );
          } catch (error) {
            // The provider's failure, not the bot's.
            console.log(`ERROR ${name}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }),
    );
    for (const { id, row } of cases) {
      console.log(`RESULT ${model.id} ${row} ${id}: ${passed.get(id)} of ${passes}`);
      if (passed.get(id) !== passes) process.exitCode = 1;
    }
    const total = (pick: (run: AskingRun) => number) =>
      done.reduce((sum, run) => sum + pick(run), 0);
    console.log(
      `TOTAL ${model.id}: ${total(({ requests }) => requests)} requests, ${total(({ tokens }) => tokens)} tokens, $${total(({ cost }) => cost).toFixed(4)}`,
    );
  }
}

await main();
