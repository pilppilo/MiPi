/**
 * What the evals on real models share (`eval-asking.ts`, `eval-plans.ts`, `eval-status.ts`): one conversation with made-up tool answers,
 * and the command that runs every case a few times on each model and says how it went. It only says how many requests
 * it would make and what they would cost until `--send` is given.
 */
import { loadEnvFile } from "node:process";
import { parseArgs } from "node:util";
import type { AssistantMessage, Message } from "../src/agent/pi/ai.ts";
import { clampThinkingLevel, createGoModels, MODEL_PROVIDER } from "../src/agent/pi/models.ts";
import { DEFAULT_THINKING_LEVEL } from "../src/agent/settings.ts";
import { visibleAnswer } from "../src/lib/proactive-text.ts";

/** Few at a time, and patient: the provider limits how fast it is asked. */
const AT_ONCE = 3;
const TRIES = 7;
/** For the estimate: what a run usually takes, and what each request adds and writes, in tokens. */
const USUAL_REQUESTS = 5;
const ADDED_TOKENS = 500;
const WRITTEN_TOKENS = 600;

export interface EvalTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
}

export type Complete<Tool extends EvalTool = EvalTool> = (context: {
  readonly systemPrompt: string;
  readonly messages: Message[];
  readonly tools: readonly Tool[];
}) => Promise<AssistantMessage>;

/** One tool call, with what the bot wrote beside it and which request made it. */
export interface Step {
  readonly call: string;
  readonly args: string;
  readonly text: string;
  readonly round: number;
}

export interface EvalRun {
  readonly steps: readonly Step[];
  readonly answer: string;
  readonly requests: number;
  readonly tokens: number;
  readonly cost: number;
  /** Whether it was still calling tools after the most requests a run may take. */
  readonly unfinished: boolean;
}

export type ToolAnswer = { readonly text: string; readonly isError: boolean };

export const textOf = (message: AssistantMessage) =>
  message.content
    .filter((part) => part.type === "text")
    .map(({ text }) => text)
    .join("");

/** One conversation: the messages so far, then the model and the made-up tools in turn, until it answers. */
export async function converse<Tool extends EvalTool>(
  setup: {
    readonly systemPrompt: string;
    readonly messages: Message[];
    readonly tools: readonly Tool[];
    readonly maxRounds: number;
    readonly answer: (name: string, args: Record<string, unknown>) => ToolAnswer;
    /** What MiPi adds to one request and doesn't keep, as its hooks do. */
    readonly prepare?: (messages: Message[]) => Message[];
    /** How a call is named and what of its arguments counts. Default: as it was made. */
    readonly stepOf?: (
      name: string,
      args: Record<string, unknown>,
    ) => { readonly call: string; readonly args: unknown };
  },
  complete: Complete<Tool>,
): Promise<EvalRun> {
  const { systemPrompt, messages, tools, maxRounds, answer } = setup;
  const stepOf = setup.stepOf ?? ((call, args) => ({ call, args }));
  const steps: Step[] = [];
  let tokens = 0;
  let cost = 0;
  for (let requests = 1; requests <= maxRounds; requests += 1) {
    const reply = await complete({
      systemPrompt,
      messages: setup.prepare?.(messages) ?? messages,
      tools,
    });
    tokens += reply.usage.totalTokens;
    cost += reply.usage.cost.total;
    const calls = reply.content.filter((part) => part.type === "toolCall");
    const text = visibleAnswer(textOf(reply));
    if (calls.length === 0) {
      return { steps, answer: text, requests, tokens, cost, unfinished: false };
    }
    messages.push(reply);
    for (const { id, name, arguments: args } of calls) {
      const step = stepOf(name, args);
      steps.push({ call: step.call, args: JSON.stringify(step.args), text, round: requests });
      const { text: result, isError } = answer(name, args);
      messages.push({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        content: [{ type: "text", text: result }],
        isError,
        timestamp: Date.now(),
      });
    }
  }
  return { steps, answer: "", requests: maxRounds, tokens, cost, unfinished: true };
}

export interface EvalSuite<Case extends { readonly id: string; readonly row: number }> {
  /** Names the runs' sessions at the provider. */
  readonly name: string;
  readonly cases: readonly Case[];
  /** `hy4-flash`, or `hy4-flash:off` to set its thinking level. */
  readonly models: readonly string[];
  readonly maxRounds: number;
  /** The characters every request starts with: the system prompt and the tools. */
  readonly promptCharacters: number;
  readonly run: (test: Case, complete: Complete) => Promise<EvalRun>;
  readonly grade: (test: Case, run: EvalRun) => readonly string[];
}

/** The names in a comma-separated option. The workflow passes a blank one as "". */
const listed = (option: string | undefined): readonly string[] =>
  (option ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

/** `--models a,b:off` picks the models, `--passes 3` how often each case runs, `--only a,b` the cases whose id starts so. */
export async function evalCommand<Case extends { readonly id: string; readonly row: number }>(
  suite: EvalSuite<Case>,
): Promise<void> {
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
  const asked = listed(values.models);
  const chosen = (asked.length === 0 ? suite.models : asked).map((entry) => {
    const [id = "", level] = entry.split(":");
    const model = models.getModel(MODEL_PROVIDER, id);
    if (model === undefined) throw new Error(`Unknown ${MODEL_PROVIDER} model ${id}.`);
    if (level !== undefined && level !== "off" && level !== "low" && level !== "high") {
      throw new Error(`The thinking level after ${id} is off, low or high.`);
    }
    return {
      name: entry,
      model,
      reasoning: clampThinkingLevel(model, level ?? DEFAULT_THINKING_LEVEL),
    };
  });
  const only = listed(values.only);
  // An empty start fits every case, and each case costs the owner's allowance.
  if (values.only && only.length === 0) throw new Error("--only names no case.");
  const missed = only.filter((start) => !suite.cases.some(({ id }) => id.startsWith(start)));
  if (missed.length > 0) throw new Error(`No ${suite.name} eval matches ${missed.join(", ")}.`);
  const cases = suite.cases
    .filter(({ id }) => only.length === 0 || only.some((start) => id.startsWith(start)))
    .sort((a, b) => a.row - b.row);
  if (cases.length === 0) throw new Error(`No ${suite.name} eval matches.`);

  const runs = cases.length * passes;
  const promptTokens = Math.ceil(suite.promptCharacters / 4);
  for (const { name, model } of chosen) {
    const estimate = (requests: number) => {
      const read = requests * promptTokens + (ADDED_TOKENS * requests * (requests - 1)) / 2;
      // As if nothing were cached.
      return (
        (runs * (read * model.cost.input + requests * WRITTEN_TOKENS * model.cost.output)) / 1e6
      );
    };
    console.log(
      `PLAN ${name}: ${cases.length} cases x ${passes} = ${runs} runs, about ${runs * USUAL_REQUESTS} requests and $${estimate(USUAL_REQUESTS).toFixed(2)}; at most ${runs * suite.maxRounds} requests, about $${estimate(suite.maxRounds).toFixed(2)}`,
    );
  }
  if (values.send !== true) {
    console.log("Nothing was sent. Add --send to run it.");
    return;
  }
  if (!process.env.OPENCODE_API_KEY?.trim()) {
    throw new Error("Set OPENCODE_API_KEY or pass --env-file .dev.vars.");
  }

  for (const { name: modelName, model, reasoning } of chosen) {
    const complete =
      (sessionId: string): Complete =>
      async (context) => {
        for (let attempt = 1; ; attempt += 1) {
          const reply = await models.completeSimple(
            model,
            context as Parameters<typeof models.completeSimple>[1],
            {
              sessionId,
              ...(reasoning === "off" ? {} : { reasoning }),
              signal: AbortSignal.timeout(120_000),
            },
          );
          if (reply.stopReason === "stop" || reply.stopReason === "toolUse") return reply;
          if (attempt === TRIES) {
            throw new Error(reply.errorMessage ?? `Model stopped with ${reply.stopReason}.`);
          }
          await new Promise((resolve) => setTimeout(resolve, 3_000 * attempt));
        }
      };
    const passed = new Map(cases.map(({ id }) => [id, 0]));
    const done: EvalRun[] = [];
    const waiting = Array.from({ length: passes }, (_, pass) =>
      cases.map((test) => ({ test, pass: pass + 1 })),
    ).flat();
    await Promise.all(
      Array.from({ length: AT_ONCE }, async () => {
        for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
          const { test, pass } = next;
          const name = `${modelName} ${test.id} ${pass}`;
          try {
            const run = await suite.run(
              test,
              complete(`eval-${suite.name}-${model.id}-${test.id}-${pass}`),
            );
            done.push(run);
            const issues = suite.grade(test, run);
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
      console.log(`RESULT ${modelName} ${row} ${id}: ${passed.get(id)} of ${passes}`);
      if (passed.get(id) !== passes) process.exitCode = 1;
    }
    const total = (pick: (run: EvalRun) => number) => done.reduce((sum, run) => sum + pick(run), 0);
    console.log(
      `TOTAL ${modelName}: ${total(({ requests }) => requests)} requests, ${total(({ tokens }) => tokens)} tokens, $${total(({ cost }) => cost).toFixed(4)}`,
    );
  }
}
