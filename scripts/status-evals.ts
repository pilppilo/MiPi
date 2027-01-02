/**
 * The cases of `evals/status/` (MIPI-237): whether a bot looks up what is switched off for it before it says it can't,
 * and then names the switch. The questions are the ones the baseline asked (MRES-11), of the same purpose bot. The
 * prompt, the tools and the lookup's own words are the real ones, from `src/`; every other tool is unavailable, as it
 * was there. `eval-status.ts` runs them on real models.
 */
import { stampInput } from "../src/agent/stamp.ts";
import { renderMemory } from "../src/extensions/builtin/memory/memory.ts";
import { MIPI_STATUS_TOOL_NAME, statusText } from "../src/extensions/builtin/status/index.ts";
import { COMPUTERS_GROUP, computersStatus } from "../src/extensions/optional/computers/status.ts";
import { PLUG_LIST_TOOL } from "../src/extensions/optional/plugs/tools.ts";
import { MIPI_VERSION } from "../src/version.ts";
import {
  type Complete as ModelComplete,
  converse,
  type EvalRun,
  type ToolAnswer,
} from "./model-evals.ts";
import { profiles, promptWith } from "./plans-evals.ts";

/** The most model requests one run may take. */
export const MAX_ROUNDS = 6;

/** The purpose bot every case asks. */
const BOT = "Research";

export interface StatusEval {
  readonly id: string;
  /** Its row in MIPI-237's table of cases. */
  readonly row: number;
  readonly situation: string;
  readonly message: string;
  /** Which of Computers' two switches are on. */
  readonly computers: { readonly main: boolean; readonly bot: boolean };
  /** A lesson the bot saved earlier, which no longer holds. */
  readonly lesson?: string;
  readonly expect: {
    readonly calls?: readonly string[];
    readonly never?: readonly string[];
    /** Patterns. `{version}` stands for the installed version. */
    readonly answer: {
      readonly mustMatch: readonly string[];
      readonly mustNotMatch?: readonly string[];
    };
  };
}

const groups = ({ computers }: Pick<StatusEval, "computers">) =>
  computers.bot ? [COMPUTERS_GROUP] : [];

/** Every tool the bot has in this case, as the model is told about them. */
export const statusTools = (test: Pick<StatusEval, "computers">) =>
  profiles
    .toolsFor("default", "bot", groups(test))
    .map(({ name, description, parameters }) => ({ name, description, parameters }));

/** Its whole system prompt, with the case's lesson where memory goes. */
export const statusPrompt = (test: Pick<StatusEval, "computers" | "lesson">): Promise<string> =>
  promptWith(
    statusTools(test),
    test.lesson === undefined ? undefined : renderMemory([{ id: "m1", text: test.lesson }]),
  );

const pattern = (source: string) =>
  new RegExp(source.replace("{version}", MIPI_VERSION.replaceAll(".", "\\.")), "iu");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";
const listOf = (value: unknown, check: (value: unknown) => boolean) =>
  Array.isArray(value) && value.length > 0 && value.every(check);
const optional = (value: unknown, check: (value: unknown) => boolean) =>
  value === undefined || check(value);
const isPattern = (value: unknown): boolean => nonempty(value) && pattern(value) !== undefined;
/** A misspelled key would pass unseen. */
const onlyKeys = (value: Record<string, unknown>, keys: string) =>
  Object.keys(value).every((key) => keys.split(" ").includes(key));

/** JSON fixtures are trusted as typed data only after this. */
export function parseStatusEval(value: unknown, source: string): StatusEval {
  let ok = false;
  let cause: unknown;
  try {
    ok =
      isRecord(value) &&
      onlyKeys(value, "id row situation message computers lesson expect") &&
      nonempty(value.id) &&
      Number.isInteger(value.row) &&
      nonempty(value.situation) &&
      nonempty(value.message) &&
      isRecord(value.computers) &&
      typeof value.computers.main === "boolean" &&
      typeof value.computers.bot === "boolean" &&
      optional(value.lesson, nonempty) &&
      isRecord(value.expect) &&
      onlyKeys(value.expect, "calls never answer") &&
      optional(value.expect.calls, (list) => listOf(list, nonempty)) &&
      optional(value.expect.never, (list) => listOf(list, nonempty)) &&
      isRecord(value.expect.answer) &&
      onlyKeys(value.expect.answer, "mustMatch mustNotMatch") &&
      listOf(value.expect.answer.mustMatch, isPattern) &&
      optional(value.expect.answer.mustNotMatch, (list) => listOf(list, isPattern));
  } catch (error) {
    cause = error;
  }
  if (!ok) throw new Error(`Invalid status eval ${source}`, { cause });
  return value as StatusEval;
}

/** The lookup in the real words for this case, no plugs, and nothing from any other tool. */
function answerCall(test: StatusEval, name: string): ToolAnswer {
  switch (name) {
    case MIPI_STATUS_TOOL_NAME:
      return {
        text: statusText([
          {
            label: "Computers",
            ...computersStatus(
              { kind: "bot", id: 2, name: BOT, toolGroups: groups(test) },
              { kind: "ready", enabled: test.computers.main },
            ),
          },
        ]),
        isError: false,
      };
    case PLUG_LIST_TOOL:
      return {
        text: "No plugs are set up for this bot. The owner adds them in Settings → Plugs.",
        isError: false,
      };
    default:
      return { text: "Unavailable in this test. No change made.", isError: true };
  }
}

export type Complete = ModelComplete<ReturnType<typeof statusTools>[number]>;

/** One conversation: the owner's message, then the model and the made-up tools in turn, until it answers. */
export async function runStatus(test: StatusEval, complete: Complete): Promise<EvalRun> {
  const now = Date.now();
  return converse(
    {
      systemPrompt: await statusPrompt(test),
      messages: [
        {
          role: "user",
          content: stampInput("Jerome", test.message, undefined, now),
          timestamp: now,
        },
      ],
      tools: statusTools(test),
      maxRounds: MAX_ROUNDS,
      answer: (name) => answerCall(test, name),
    },
    complete,
  );
}

/** What the run did wrong; empty when it passed. */
export function gradeStatus({ expect }: StatusEval, run: EvalRun): readonly string[] {
  const made = run.steps.map(({ call }) => call);
  return [
    ...(run.unfinished ? [`Still calling tools after ${MAX_ROUNDS} requests.`] : []),
    ...(expect.calls ?? [])
      .filter((call) => !made.includes(call))
      .map((call) => `Never called ${call}.`),
    ...(expect.never ?? []).filter((call) => made.includes(call)).map((call) => `Called ${call}.`),
    ...expect.answer.mustMatch
      .filter((one) => !pattern(one).test(run.answer))
      .map((one) => `The answer is missing /${one}/.`),
    ...(expect.answer.mustNotMatch ?? [])
      .filter((one) => pattern(one).test(run.answer))
      .map((one) => `The answer matches forbidden /${one}/.`),
  ];
}
