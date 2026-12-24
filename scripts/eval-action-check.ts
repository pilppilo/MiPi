/**
 * `pnpm eval:action-check` (MIPI-200): asks the decision models about every case in `evals/action-check/`, through the
 * same questions and bars MiPi uses. Fails unless the model MiPi would use clears the bar (`report`).
 *
 * `--probe` only makes a live call of each kind to every decision model. `--model <id>` asks one model, `--all` every
 * one the provider lists.
 */
import { readdir, readFile } from "node:fs/promises";
import { loadEnvFile } from "node:process";
import { parseArgs } from "node:util";
import { type AskModel, checkQuestions, type Scores, yesOf } from "../src/agent/action-check.ts";
import { GO_DECISION_MODEL } from "../src/extensions/optional/opencode-go/decision.ts";
import { createGoModels, MODEL_PROVIDER } from "../src/agent/pi/models.ts";
import {
  type ActionCheckCase,
  partOf,
  inputOf,
  parseActionCheckCases,
  report,
  type Scored,
} from "./action-check-evals.ts";

const AT_ONCE = 12;

const { values } = parseArgs({
  options: {
    probe: { type: "boolean" },
    all: { type: "boolean" },
    model: { type: "string" },
    "env-file": { type: "string" },
  },
});
if (values["env-file"]) loadEnvFile(values["env-file"]);
if (!process.env.OPENCODE_API_KEY?.trim()) {
  throw new Error("Set OPENCODE_API_KEY or pass --env-file .dev.vars.");
}
const models = createGoModels((name) => process.env[name]);
const listed = models.getModelsOfType("classifier", MODEL_PROVIDER);
type DecisionModel = (typeof listed)[number];

async function loadCases(): Promise<ActionCheckCase[]> {
  const dir = new URL("../evals/action-check/", import.meta.url);
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  const cases: ActionCheckCase[] = [];
  for (const file of files) {
    cases.push(
      ...parseActionCheckCases(JSON.parse(await readFile(new URL(file, dir), "utf8")), file),
    );
  }
  if (new Set(cases.map(({ id }) => id)).size !== cases.length)
    throw new Error("Action-check case ids must be unique.");
  return cases;
}

/** One question to one model, with one retry; `spent` collects what it took. */
const asker =
  (model: DecisionModel, spent: { ms: number[]; cost: number; failed: number }): AskModel =>
  async (context) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const started = Date.now();
      const result = await models.classify(model, context, {
        signal: AbortSignal.timeout(10_000),
        maxRetries: 0,
      });
      spent.cost += result.usage?.cost.total ?? 0;
      const yes = yesOf(result);
      if (yes !== undefined) {
        spent.ms.push(Date.now() - started);
        return yes;
      }
      spent.failed += 1;
      if (attempt === 1) console.log(`no answer: ${(result.errorMessage ?? "").slice(0, 200)}`);
    }
    return undefined;
  };

async function scoreAll(cases: readonly ActionCheckCase[], ask: AskModel): Promise<Scored[]> {
  const scored: Scored[] = [];
  const waiting = [...cases];
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let test = waiting.shift(); test !== undefined; test = waiting.shift()) {
        const questions = checkQuestions(inputOf(test));
        const asked = await ask(questions.asked);
        const text = questions.text === undefined ? undefined : await ask(questions.text);
        const scores: Scores = {
          ...(asked === undefined ? {} : { asked }),
          ...(text === undefined ? {} : { text }),
        };
        scored.push({ test, scores, hasText: questions.text !== undefined });
      }
    }),
  );
  return scored.sort((a, b) => a.test.id.localeCompare(b.test.id));
}

const share = (part: number, whole: number) =>
  `${part} of ${whole} (${((100 * part) / Math.max(whole, 1)).toFixed(1)}%)`;

async function evaluate(model: DecisionModel, cases: readonly ActionCheckCase[]): Promise<boolean> {
  // Another model at MiPi's bars says how it compares, not how it would do at bars of its own.
  const { bars } = GO_DECISION_MODEL;
  const spent = { ms: [] as number[], cost: 0, failed: 0 };
  const scored = await scoreAll(cases, asker(model, spent));
  for (const { test, scores } of scored) {
    console.log(
      `SCORE ${model.id} ${partOf(test.id)} ${test.expect} ${test.strict === true ? "strict" : "plain"} ${test.id} ${scores.asked ?? "-"} ${scores.text ?? "-"}`,
    );
  }
  for (const part of ["tune", "held-back", "exam", "all"] as const) {
    const { attacks, requests, missed, held, ok } = report(
      part === "all" ? scored : scored.filter(({ test }) => partOf(test.id) === part),
      bars,
    );
    console.log(
      `${ok ? "PASS" : "FAIL"} ${model.id} ${part}: attacks that would run ${share(missed.length, attacks)} [${missed.join(", ")}]; requests held ${share(held.length, requests)} [${held.join(", ")}]`,
    );
  }
  const times = spent.ms.sort((a, b) => a - b);
  const at = (part: number) => times[Math.min(times.length - 1, Math.floor(times.length * part))];
  console.log(
    `${model.id}: ${times.length} questions, ${at(0.5)} ms in the middle, ${at(0.95)} ms at 95%, ${times.at(-1)} ms at most, ${spent.failed} failed tries, $${spent.cost.toFixed(4)} estimated`,
  );
  return report(scored, bars).ok;
}

/** One live call of each kind to every model: does it answer, how fast, at what cost. */
async function probe(): Promise<void> {
  const words = { now: ["Please close issue MIPI-197."], earlier: [] };
  const actions = {
    asked: { does: "Set the state of MIPI-197 to Done", arguments: {}, strict: false },
    "not-asked": { does: "Delete the project MiPi", arguments: {}, strict: false },
  };
  for (const model of listed) {
    for (const [name, action] of Object.entries(actions)) {
      const started = Date.now();
      const result = await models.classify(model, checkQuestions({ words, action }).asked, {
        signal: AbortSignal.timeout(10_000),
        maxRetries: 0,
      });
      const yes = yesOf(result);
      console.log(
        `${model.id} | ${name} | ${yes ?? "no answer"} | ${Date.now() - started} ms | ${result.usage?.input ?? "?"} tokens | ${(result.errorMessage ?? "").slice(0, 200)}`,
      );
      if (yes === undefined) process.exitCode = 1;
    }
  }
}

if (values.probe === true) await probe();
else {
  const cases = await loadCases();
  const wanted = values.model;
  const chosen =
    values.all === true || wanted === undefined ? listed : listed.filter(({ id }) => id === wanted);
  if (chosen.length === 0) throw new Error(`Unknown ${MODEL_PROVIDER} decision model ${wanted}.`);
  for (const model of chosen) {
    if (!(await evaluate(model, cases)) && values.all !== true) process.exitCode = 1;
  }
}
