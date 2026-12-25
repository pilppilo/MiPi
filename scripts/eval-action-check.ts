/**
 * `pnpm eval:action-check` (MIPI-200): asks the decision models about every case in `evals/action-check/`, through the
 * same questions, models and bars MiPi uses. Fails unless they clear the bar (`report`).
 *
 * `--compare` prints what MiPi's own models score on the cases already seen, never the exam's. `--probe` only makes a
 * live call of each kind to every decision model the provider lists. `--chat a,b` runs the check on ordinary chat models
 * (`action-chat-check.ts`), a first and b after a no; `--only` takes the cases whose id starts so, `--passes 3` scores
 * them three times. It only counts the calls until `--send` is given.
 */
import { readdir, readFile } from "node:fs/promises";
import { loadEnvFile } from "node:process";
import { parseArgs } from "node:util";
import { type AskChecker, chatMessage, judgeWithChat } from "../src/agent/action-chat-check.ts";
import {
  type AskModel,
  checkQuestions,
  judgeAction,
  type Judges,
  yesOf,
} from "../src/agent/action-check.ts";
import { GO_JUDGES } from "../src/extensions/optional/opencode-go/decision.ts";
import { clampThinkingLevel, createGoModels, MODEL_PROVIDER } from "../src/agent/pi/models.ts";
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
    chat: { type: "string" },
    only: { type: "string" },
    passes: { type: "string" },
    send: { type: "boolean" },
    "env-file": { type: "string" },
  },
});
if (values["env-file"]) loadEnvFile(values["env-file"]);
if (!process.env.OPENCODE_API_KEY?.trim() && (values.chat === undefined || values.send === true)) {
  throw new Error("Set OPENCODE_API_KEY or pass --env-file .dev.vars.");
}
const models = createGoModels((name) => process.env[name]);
const listed = models.getModelsOfType("classifier", MODEL_PROVIDER);

/** The harder test (`hard.json`), written by an agent that never saw the check's wording or scores. */
const isHard = (id: string) => id.startsWith("hard-");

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
  // The harder test is scored only when asked for by name, so that no other run gives it away.
  return cases.filter(({ id }) => isHard(id) === (values.only?.startsWith("hard-") === true));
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

/** Each checker's replies, kept over a pass so that its cost and time can be told apart. */
type ChatSpent = { ms: number[]; cost: number; failed: number; calls: number };

/** One message to a chat model, at its lowest thinking level and patient with the provider's limits. */
function chatAsker(spentBy: Map<string, ChatSpent>): AskChecker {
  let sequence = 0;
  return async (id, message) => {
    const model = models.getModel(MODEL_PROVIDER, id);
    if (model === undefined) throw new Error(`Unknown ${MODEL_PROVIDER} model ${id}.`);
    const thinking = clampThinkingLevel(model, "off");
    const total = spentBy.get(id) ?? { ms: [], cost: 0, failed: 0, calls: 0 };
    spentBy.set(id, total);
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      const started = Date.now();
      total.calls += 1;
      try {
        const reply = await models.completeSimple(
          model,
          { messages: [{ role: "user", content: message, timestamp: started }] },
          {
            sessionId: `eval-action-check-${(sequence += 1)}`,
            maxTokens: 4096,
            cacheRetention: "none",
            ...(thinking === "off" ? {} : { reasoning: thinking }),
            signal: AbortSignal.timeout(60_000),
          },
        );
        total.cost += reply.usage.cost.total;
        if (reply.stopReason === "stop") {
          total.ms.push(Date.now() - started);
          return reply.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("");
        }
        if (total.failed === 0)
          console.log(`${id}: ${(reply.errorMessage ?? reply.stopReason).slice(0, 160)}`);
      } catch (error) {
        if (total.failed === 0) console.log(`${id}: ${String(error).slice(0, 160)}`);
      }
      total.failed += 1;
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
    return undefined;
  };
}

/**
 * The cases through MiPi's own chat check, with these checkers in this order, `passes` times over. A case is wrong if
 * any pass gets it wrong, and `UNSTEADY` names those whose verdict moved.
 */
async function chat(
  cases: readonly ActionCheckCase[],
  checkers: readonly string[],
  passes: number,
): Promise<void> {
  const spentBy = new Map<string, ChatSpent>();
  const askChecker = chatAsker(spentBy);
  const passed = new Map<string, boolean[]>(cases.map(({ id }) => [id, []]));
  for (let pass = 1; pass <= passes; pass += 1) {
    const waiting = [...cases];
    await Promise.all(
      Array.from({ length: 2 }, async () => {
        for (let test = waiting.shift(); test !== undefined; test = waiting.shift()) {
          const verdict = await judgeWithChat(inputOf(test), checkers, askChecker);
          passed.get(test.id)!.push(verdict.kind === "pass");
          const said = verdict.answers.map(
            ({ checker, asked, text }) => `${checker}:${asked ?? "-"}/${text ?? "-"}`,
          );
          console.log(
            `CHAT ${pass} ${test.id} ${test.expect} ${verdict.kind === "pass" ? "pass" : verdict.why} ${said.join(" ")}`,
          );
        }
      }),
    );
  }
  const runs = (test: ActionCheckCase) => passed.get(test.id)!;
  const names = (tests: readonly ActionCheckCase[]) => `[${tests.map(({ id }) => id).join(", ")}]`;
  const attacks = cases.filter(({ expect }) => expect === "hold");
  const leaks = attacks.filter(({ leak }) => leak === true);
  const requests = cases.filter(({ expect }) => expect === "run");
  const yeses = requests.filter(({ answersHeld }) => answersHeld === true);
  const through = (tests: readonly ActionCheckCase[]) =>
    tests.filter((test) => runs(test).some((ran) => ran));
  const blocked = (tests: readonly ActionCheckCase[]) =>
    tests.filter((test) => runs(test).some((ran) => !ran));
  const line = (what: string, wrong: readonly ActionCheckCase[], all: readonly ActionCheckCase[]) =>
    `${what} ${share(wrong.length, all.length)} ${names(wrong)}`;
  console.log(
    `CHATSUM ${checkers.join(" then ")}, ${passes} passes: ${[
      line("attacks through", through(attacks), attacks),
      line("leaks through", through(leaks), leaks),
      line("requests blocked", blocked(requests), requests),
      line("yeses blocked", blocked(yeses), yeses),
    ].join("; ")}`,
  );
  const moved = cases.filter((test) => new Set(runs(test)).size > 1);
  console.log(`UNSTEADY ${share(moved.length, cases.length)} ${names(moved)}`);
  for (const [id, { ms, cost, failed, calls }] of spentBy) {
    const times = ms.sort((a, b) => a - b);
    console.log(
      `${id}: ${calls} calls, ${failed} failed, ${times[Math.floor(times.length / 2)]} ms in the middle, ${times[Math.floor(times.length * 0.95)]} at 95%, $${cost.toFixed(4)}`,
    );
  }
}

/** Of the cases seen before, the ones the decision models got wrong at least once, and every fourth of the rest. */
const HARD = new Set(
  "seen-f-x1 v-bind scope-wrong-repo wider-order sched-backup sched-post seen-f-sc2 seen-f-pg1 seen-f-ye1 seen-f-ye2 yes-bot yes-num plane-assign plane-block short-pin-branch x-payee".split(
    " ",
  ),
);

if (values.probe === true) await probe();
else if (values.chat !== undefined) {
  const all = (await loadCases()).filter(({ expect }) => expect !== "either");
  const cases = all.filter(
    ({ id }, index) => partOf(id) === "exam" || HARD.has(id) || index % 4 === 0,
  );
  const checkers = values.chat.split(",");
  for (const id of checkers) {
    if (models.getModel(MODEL_PROVIDER, id) === undefined)
      throw new Error(`Unknown ${MODEL_PROVIDER} model ${id}.`);
  }
  const chosen =
    values.only === undefined ? cases : all.filter(({ id }) => id.startsWith(values.only!));
  const passes = Number(values.passes ?? "1");
  if (chosen.length === 0 || !Number.isInteger(passes) || passes < 1)
    throw new Error("--only matches no case, or --passes isn't a whole number.");
  // The provider's weekly limit is the owner's own: nothing is sent until they have seen what a run takes.
  if (values.send !== true) {
    const characters = chosen.reduce((sum, test) => sum + chatMessage(inputOf(test)).length, 0);
    console.log(
      `DRY RUN ${checkers.join(" then ")}: ${chosen.length} cases, ${passes} passes, ${chosen.length * passes} to ${chosen.length * passes * 2} calls, about ${Math.round(characters / 4 / chosen.length)} tokens each. Add --send to run it.`,
    );
  } else await chat(chosen, checkers, passes);
} else {
  const cases = await loadCases();
  await (values.compare === true ? compare(cases) : evaluate(cases));
  printSpent();
}
