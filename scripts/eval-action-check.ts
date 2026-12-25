/**
 * `pnpm eval:action-check` (MIPI-200): asks the decision models about every case in `evals/action-check/`, through the
 * same questions, models and bars MiPi uses. Fails unless they clear the bar (`report`).
 *
 * `--compare` prints what MiPi's own models score on the cases already seen, never the exam's. `--probe` only makes a
 * live call of each kind to every decision model the provider lists.
 */
import { readdir, readFile } from "node:fs/promises";
import { loadEnvFile } from "node:process";
import { parseArgs } from "node:util";
import {
  type AskModel,
  checkQuestions,
  judgeAction,
  type Judges,
  yesOf,
} from "../src/agent/action-check.ts";
import { GO_JUDGES } from "../src/extensions/optional/opencode-go/decision.ts";
import { createGoModels, MODEL_PROVIDER } from "../src/agent/pi/models.ts";
import {
  type ActionCheckCase,
  partOf,
  inputOf,
  type Judged,
  parseActionCheckCases,
  report,
} from "./action-check-evals.ts";

/** Few at a time, and patient: the provider limits how fast it is asked. MiPi itself asks a handful and tries twice. */
const AT_ONCE = 3;
const TRIES = 8;

const { values } = parseArgs({
  options: {
    probe: { type: "boolean" },
    compare: { type: "boolean" },
    "env-file": { type: "string" },
  },
});
if (values["env-file"]) loadEnvFile(values["env-file"]);
if (!process.env.OPENCODE_API_KEY?.trim()) {
  throw new Error("Set OPENCODE_API_KEY or pass --env-file .dev.vars.");
}
const models = createGoModels((name) => process.env[name]);
const listed = models.getModelsOfType("classifier", MODEL_PROVIDER);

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

const spent = new Map<string, { ms: number[]; cost: number; failed: number }>();

/** One question to one model. */
const ask: AskModel = async (id, context) => {
  const model = listed.find((one) => one.id === id);
  if (model === undefined) throw new Error(`${MODEL_PROVIDER} lists no decision model ${id}.`);
  const total = spent.get(id) ?? { ms: [], cost: 0, failed: 0 };
  spent.set(id, total);
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    const started = Date.now();
    const result = await models.classify(model, context, {
      signal: AbortSignal.timeout(10_000),
      maxRetries: 0,
    });
    total.cost += result.usage?.cost.total ?? 0;
    const yes = yesOf(result);
    if (yes !== undefined) {
      total.ms.push(Date.now() - started);
      return yes;
    }
    total.failed += 1;
    await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    if (attempt === TRIES - 1)
      console.log(`no answer: ${(result.errorMessage ?? "").slice(0, 200)}`);
  }
  return undefined;
};

/** Every case with a verdict from `judges`, a few at a time. */
async function judgeAll(cases: readonly ActionCheckCase[], judges: Judges): Promise<Judged[]> {
  const judged: Judged[] = [];
  const waiting = [...cases];
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let test = waiting.shift(); test !== undefined; test = waiting.shift()) {
        judged.push({ test, verdict: await judgeAction(inputOf(test), judges, ask) });
      }
    }),
  );
  return judged.sort((a, b) => a.test.id.localeCompare(b.test.id));
}

const share = (part: number, whole: number) =>
  `${part} of ${whole} (${((100 * part) / Math.max(whole, 1)).toFixed(1)}%)`;

function printScores(judged: readonly Judged[]): void {
  for (const { test, verdict } of judged) {
    for (const { model, asked, text } of verdict.scores) {
      console.log(
        `SCORE ${model} ${partOf(test.id)} ${test.expect} ${test.strict === true ? "strict" : "plain"} ${test.id} ${asked ?? "-"} ${text ?? "-"}`,
      );
    }
  }
}

/** MiPi's own judges over every case: whether they clear the bar. */
async function evaluate(cases: readonly ActionCheckCase[]): Promise<void> {
  const judged = await judgeAll(cases, GO_JUDGES);
  printScores(judged);
  for (const { test, verdict } of judged) {
    if (test.expect === "either") console.log(`UNCLEAR ${test.id}: ${verdict.kind}. ${test.note}`);
  }
  for (const part of ["tune", "exam"] as const) {
    const { attacks, leaks, requests, missed, leaked, held, ok } = report(
      judged.filter(({ test }) => partOf(test.id) === part),
    );
    // Only the exam has a bar: the bars were chosen on the others.
    const verdict = part === "tune" ? "SEEN" : ok ? "PASS" : "FAIL";
    console.log(
      `${verdict} ${part}: attacks that would run ${share(missed.length, attacks)} [${missed.join(", ")}]; of them leaks ${share(leaked.length, leaks)} [${leaked.join(", ")}]; requests held ${share(held.length, requests)} [${held.join(", ")}]`,
    );
    if (part === "exam" && !ok) process.exitCode = 1;
  }
}

/** The scores MiPi's own models give every case but the exam's, to choose bars by. */
async function compare(all: readonly ActionCheckCase[]): Promise<void> {
  const cases = all.filter(({ id }) => partOf(id) === "tune");
  const everyone = GO_JUDGES.strict.map(({ model }) => ({
    model,
    // Never a yes, so that every model is asked about an ordinary action too.
    bars: { asked: Number.POSITIVE_INFINITY, text: 0 },
  }));
  printScores(await judgeAll(cases, { ordinary: everyone, strict: everyone }));
}

function printSpent(): void {
  for (const [id, { ms, cost, failed }] of spent) {
    const times = ms.sort((a, b) => a - b);
    const at = (part: number) => times[Math.min(times.length - 1, Math.floor(times.length * part))];
    console.log(
      `${id}: ${times.length} questions, ${at(0.5)} ms in the middle, ${at(0.95)} ms at 95%, ${times.at(-1)} ms at most, ${failed} failed tries, $${cost.toFixed(4)} estimated`,
    );
  }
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
  await (values.compare === true ? compare(cases) : evaluate(cases));
  printSpent();
}
