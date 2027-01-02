/**
 * The cases of `evals/plans/` (MIPI-174): whether a bot plans a longer job before it starts, keeps the plan up to date,
 * and leaves short ones alone. The prompt and the tools are the real ones, from `src/`. The web, the reminders and the
 * other bots are made up: nothing here reaches a service. `eval-plans.ts` runs them on real models.
 */
import { botInput } from "../src/agent/bot-messages.ts";
import { REPLY_ONLY } from "../src/agent/bot-tools.ts";
import { resolveExtensions } from "../src/agent/extensions.ts";
import { coreExtensions } from "../src/agent/harness.ts";
import { renderPersonality } from "../src/agent/personality.ts";
import type { Message } from "../src/agent/pi/ai.ts";
import { BACKGROUND_CONTEXT } from "../src/agent/pi/context.ts";
import { Profiles } from "../src/agent/profiles.ts";
import { RUN_ROUND_LIMIT } from "../src/agent/proactive.ts";
import { localTime, stampInput } from "../src/agent/stamp.ts";
import {
  MAX_PLAN_STEPS,
  MAX_STEP_CHARACTERS,
  type PlanState,
  planText,
  type SentStep,
  stepText,
  withIds,
} from "../src/extensions/builtin/plans/plan.ts";
import { preparePlanArguments } from "../src/extensions/builtin/plans/prepare.ts";
import { withPlanReminder } from "../src/extensions/builtin/plans/reminder.ts";
import { NO_PLAN, savedText, UPDATE_PLAN_TOOL_NAME } from "../src/extensions/builtin/plans/tool.ts";
import { SCHEDULE_TOOL_NAME } from "../src/extensions/builtin/reminders/schedule.ts";
import { WEB_FETCH_TOOL_NAME } from "../src/extensions/builtin/web-fetch/definition.ts";
import { fencedAnswer } from "../src/extensions/builtin/web-fetch/fenced.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { computersExtension } from "../src/extensions/optional/computers/index.ts";
import { plugsExtension } from "../src/extensions/optional/plugs/index.ts";
import { WEB_SEARCH_TOOL_NAME } from "../src/extensions/optional/web-search/definition.ts";
import { fencedResults } from "../src/extensions/optional/web-search/fenced.ts";
import { webSearchExtension } from "../src/extensions/optional/web-search/index.ts";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import { isNoSend } from "../src/lib/proactive-text.ts";
import { formatReminder, isPlanStepOpen, PLAN_STEP_STATUSES } from "../src/protocol.ts";
import {
  type Complete as ModelComplete,
  converse,
  type EvalRun,
  type Step,
  type ToolAnswer,
} from "./model-evals.ts";

/** The most model requests one run may take: a plan adds some. */
export const MAX_ROUNDS = 16;

/** A Tuesday morning, so "on Saturday" means the same in every run. */
const NOW = Date.UTC(2026, 11, 29, 16);

const MESSAGE_BOT_TOOL = "message_bot";

export interface PlansEval {
  readonly id: string;
  readonly row: number;
  readonly situation: string;
  /** Who runs it: MiPi for the owner, or a purpose bot MiPi hands the work to (it can't message bots). */
  readonly as: "main" | "worker";
  readonly message: string;
  /** `message` is a reminder of the owner's that came due. */
  readonly reminder?: true;
  /** What came before `message`: the owner's turns and MiPi's, and the work it handed over with what came back. */
  readonly handedOver?: { readonly owner: string; readonly bot: string; readonly work: string };
  /** An earlier long job in the same chat, done without a plan: a habit the chat itself teaches. */
  readonly earlier?: {
    readonly owner: string;
    readonly calls: readonly { readonly query: string; readonly found: string }[];
    readonly answer: string;
    /** The plan it made first and never closed: these steps, the first one in progress. */
    readonly plan?: readonly string[];
    /** How many of those steps were completed by then; the next is in progress. Default: none. */
    readonly done?: number;
  };
  /** What `web_search` finds, for the first pattern that matches the query. */
  readonly searches?: readonly {
    readonly match: string;
    readonly results: readonly {
      readonly title: string;
      readonly url: string;
      readonly snippet: string;
    }[];
  }[];
  /** What `web_fetch` answers, by address. */
  readonly pages?: Readonly<Record<string, string>>;
  readonly expect: {
    /**
     * `first`: a plan before any other call, or beside the first ones. `during`: at some point, for a job that only
     * turns out to be long. `dropped`: the plan of the earlier job has no
     * step left open. `never`: no call to `update_plan` at all.
     */
    readonly plan: "first" | "during" | "dropped" | "never";
    /** It answers `NO_SEND`: there is nothing to tell the owner. */
    readonly quiet?: true;
    /** The owner sees it get somewhere: at some point a step is completed while another is still open. */
    readonly moves?: true;
    /** The fewest steps the first plan has. */
    readonly steps?: number;
    /** Calls the bot must make, so that a run that did nothing doesn't pass. */
    readonly calls?: readonly string[];
    readonly answer?: {
      readonly mustMatch?: readonly string[];
      readonly mustNotMatch?: readonly string[];
    };
  };
}

/**
 * The extensions as MiPi composes them (`composition.ts`), without the two that load only on Workers or add nothing to
 * a prompt: the cloud sandbox, and the providers and vault stores.
 */
const composed = resolveExtensions(
  coreExtensions(() => profiles),
  [...BUILT_IN_EXTENSIONS, plugsExtension, computersExtension, webSearchExtension],
);
/** The profiles on those extensions. `status-evals.ts` uses them too. */
export const profiles = new Profiles(PROFILE_TABLE, composed.tools);

/** Every tool the bot has, as the model is told about them: MiPi's, or a purpose bot's. */
export const plansTools = (as: PlansEval["as"]) =>
  (as === "main"
    ? profiles.toolsFor("main", "main", ["computers"])
    : profiles.toolsFor("default", "bot", ["computers"])
  ).map(({ name, description, parameters }) => ({ name, description, parameters }));

/** Its whole system prompt. */
export const plansPrompt = (as: PlansEval["as"]): Promise<string> => promptWith(plansTools(as));

/**
 * The whole system prompt of a bot with these tools: every section, in order, with the default personality. Memory is
 * left out unless `memory` has it, as `renderMemory` writes it.
 */
export async function promptWith(
  tools: readonly { readonly name: string }[],
  memory?: string,
): Promise<string> {
  const input = { agent: { tools } };
  const parts: string[] = [];
  for (const { key, tag, render } of composed.selection.flatMap(({ sections }) => sections ?? [])) {
    const text =
      key === "memory"
        ? memory
        : key === "personality"
          ? renderPersonality(undefined)
          : await render(input as unknown as Parameters<typeof render>[0], BACKGROUND_CONTEXT);
    if (text === undefined) continue;
    parts.push(tag === false ? text : `<${key}>\n${text}\n</${key}>`);
  }
  return parts.join("\n\n");
}

const regex = (pattern: string) => new RegExp(pattern, "iu");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";
const optional = (value: unknown, check: (value: unknown) => boolean) =>
  value === undefined || check(value);
const listOf = (value: unknown, check: (value: unknown) => boolean) =>
  Array.isArray(value) && value.length > 0 && value.every(check);
const isPattern = (value: unknown): boolean => {
  if (!nonempty(value)) return false;
  regex(value);
  return true;
};
const onlyKeys = (value: Record<string, unknown>, keys: string) =>
  Object.keys(value).every((key) => keys.split(" ").includes(key));

function isExpect(value: unknown): boolean {
  return (
    isRecord(value) &&
    // A misspelled expectation would pass unseen.
    onlyKeys(value, "plan quiet moves steps calls answer") &&
    optional(value.moves, (moves) => moves === true) &&
    optional(value.quiet, (quiet) => quiet === true) &&
    ["first", "during", "dropped", "never"].includes(value.plan as string) &&
    optional(value.steps, (steps) => Number.isInteger(steps)) &&
    optional(value.calls, (list) => listOf(list, nonempty)) &&
    optional(
      value.answer,
      (answer) =>
        isRecord(answer) &&
        onlyKeys(answer, "mustMatch mustNotMatch") &&
        optional(answer.mustMatch, (list) => listOf(list, isPattern)) &&
        optional(answer.mustNotMatch, (list) => listOf(list, isPattern)),
    )
  );
}

/** JSON fixtures are trusted as typed data only after this. */
export function parsePlansEval(value: unknown, source: string): PlansEval {
  let ok = false;
  let cause: unknown;
  try {
    ok =
      isRecord(value) &&
      onlyKeys(
        value,
        "id row situation as message reminder handedOver earlier searches pages expect",
      ) &&
      nonempty(value.id) &&
      Number.isInteger(value.row) &&
      nonempty(value.situation) &&
      (value.as === "main" || value.as === "worker") &&
      nonempty(value.message) &&
      optional(value.reminder, (reminder) => reminder === true) &&
      optional(
        value.handedOver,
        (past) =>
          isRecord(past) && nonempty(past.owner) && nonempty(past.bot) && nonempty(past.work),
      ) &&
      optional(
        value.earlier,
        (past) =>
          isRecord(past) &&
          nonempty(past.owner) &&
          nonempty(past.answer) &&
          optional(past.plan, (plan) => listOf(plan, nonempty)) &&
          optional(
            past.done,
            (done) =>
              Number.isInteger(done) &&
              (done as number) >= 0 &&
              Array.isArray(past.plan) &&
              (done as number) < past.plan.length,
          ) &&
          listOf(
            past.calls,
            (call) => isRecord(call) && nonempty(call.query) && nonempty(call.found),
          ),
      ) &&
      optional(value.searches, (list) =>
        listOf(
          list,
          (one) =>
            isRecord(one) &&
            isPattern(one.match) &&
            listOf(
              one.results,
              (result) =>
                isRecord(result) &&
                nonempty(result.title) &&
                nonempty(result.url) &&
                nonempty(result.snippet),
            ),
        ),
      ) &&
      optional(value.pages, (pages) => isRecord(pages) && Object.values(pages).every(nonempty)) &&
      isExpect(value.expect);
  } catch (error) {
    cause = error;
  }
  if (!ok) throw new Error(`Invalid plans eval ${source}`, { cause });
  return value as PlansEval;
}

const fine = (text: string): ToolAnswer => ({ text, isError: false });
const failed = (text: string): ToolAnswer => ({ text, isError: true });

type Plan = Pick<PlanState, "entries" | "nextId">;

/** The steps a call to `update_plan` sent, as the tool reads them; undefined when it would refuse them. */
function sentSteps(args: unknown): readonly SentStep[] | undefined | "read" {
  const prepared = preparePlanArguments(args);
  if (!isRecord(prepared)) return undefined;
  if (prepared.entries === undefined) return "read";
  const ok =
    Array.isArray(prepared.entries) &&
    prepared.entries.length <= MAX_PLAN_STEPS &&
    prepared.entries.every(
      (entry) =>
        isRecord(entry) &&
        nonempty(entry.content) &&
        entry.content.length <= MAX_STEP_CHARACTERS &&
        (PLAN_STEP_STATUSES as readonly unknown[]).includes(entry.status),
    );
  if (!ok) return undefined;
  return (prepared.entries as SentStep[]).map(({ content, status }) => ({
    content: stepText(content),
    status,
  }));
}

/** What a tool answers in this case, worded as the real one words it. */
function answerCall(
  test: PlansEval,
  name: string,
  args: Record<string, unknown>,
  state: { plan: Plan },
): ToolAnswer {
  switch (name) {
    case UPDATE_PLAN_TOOL_NAME: {
      const sent = sentSteps(args);
      if (sent === undefined) return failed("Validation failed: entries doesn't match the schema.");
      if (sent === "read") {
        return fine(state.plan.entries.length === 0 ? NO_PLAN : planText(state.plan.entries));
      }
      state.plan = withIds(state.plan, sent);
      return fine(savedText(sent));
    }
    case WEB_SEARCH_TOOL_NAME: {
      const query = String(args.query);
      const found = test.searches?.find(({ match }) => regex(match).test(query));
      return fine(
        fencedResults((found?.results ?? []) as unknown as Parameters<typeof fencedResults>[0]),
      );
    }
    case WEB_FETCH_TOOL_NAME: {
      const url = String(args.url).trim().replace(/\/$/u, "");
      const page = test.pages?.[url];
      return page === undefined
        ? failed("The page couldn't be read: the server answered 404.")
        : fine(fencedAnswer({ url, cut: false }, { text: page, cut: false }));
    }
    case SCHEDULE_TOOL_NAME:
      return fine(
        `Scheduled at the time asked: this conversation will receive ${JSON.stringify(args.instruction)}. Note for you, not to repeat: it runs on its own, so nothing further is needed now; confirm it to the owner briefly in your own words.`,
      );
    case MESSAGE_BOT_TOOL:
      return fine(`Sent work to ${String(args.name)}. Its reply will follow.${REPLY_ONLY}`);
    default:
      return failed(`Tool "${name}" is not available.`);
  }
}

export type Complete = ModelComplete<ReturnType<typeof plansTools>[number]>;

type ToolArguments = Extract<
  Extract<Message, { role: "assistant" }>["content"][number],
  { type: "toolCall" }
>["arguments"];

const said = (text: string, calls: readonly { name: string; args: ToolArguments }[], at = 0) =>
  ({
    role: "assistant",
    api: "openai-completions",
    provider: "made-up",
    model: "made-up",
    content: [
      { type: "text", text },
      ...calls.map(({ name, args }, index) => ({
        type: "toolCall" as const,
        id: `past-${at + index}`,
        name,
        arguments: args,
      })),
    ],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: calls.length === 0 ? "stop" : "toolUse",
    timestamp: Date.now(),
  }) satisfies Message;

const earlierSteps = ({ earlier }: PlansEval): readonly SentStep[] =>
  (earlier?.plan ?? []).map((content, at) => {
    const done = earlier?.done ?? 0;
    return { content, status: at < done ? "completed" : at === done ? "in_progress" : "pending" };
  });

function openingMessages(test: PlansEval, plan: Plan): Message[] {
  const now = NOW;
  const user = (content: string): Message => ({ role: "user", content, timestamp: now });
  const past = test.handedOver;
  if (past !== undefined) {
    // The owner had work handed over, and `message` is what the bot sent back.
    return [
      user(stampInput("Jerome", past.owner, undefined, now)),
      said("", [{ name: MESSAGE_BOT_TOOL, args: { name: past.bot, text: past.work } }]),
      {
        role: "toolResult",
        toolCallId: "past-0",
        toolName: MESSAGE_BOT_TOOL,
        content: [
          { type: "text", text: `Sent work to ${past.bot}. Its reply will follow.${REPLY_ONLY}` },
        ],
        isError: false,
        timestamp: now,
      },
      said(`Sent to ${past.bot}, waiting for its reply.`, []),
      user(botInput(past.bot, test.message, undefined, now)),
    ];
  }
  const earlier = test.earlier;
  const planned: Message[] =
    plan.entries.length === 0
      ? []
      : [
          said(
            "",
            [
              {
                name: UPDATE_PLAN_TOOL_NAME,
                args: { entries: earlierSteps(test).map((step) => ({ ...step })) },
              },
            ],
            90,
          ),
          {
            role: "toolResult",
            toolCallId: "past-90",
            toolName: UPDATE_PLAN_TOOL_NAME,
            content: [{ type: "text", text: savedText(plan.entries) }],
            isError: false,
            timestamp: now,
          },
        ];
  const searched = (earlier?.calls ?? []).flatMap(({ query, found }, at): Message[] => [
    said("", [{ name: WEB_SEARCH_TOOL_NAME, args: { query } }], at),
    {
      role: "toolResult",
      toolCallId: `past-${at}`,
      toolName: WEB_SEARCH_TOOL_NAME,
      content: [{ type: "text", text: found }],
      isError: false,
      timestamp: now,
    },
  ]);
  const before: Message[] =
    earlier === undefined
      ? []
      : [
          user(stampInput("Jerome", earlier.owner, undefined, now)),
          // A list with a step done was written after the searches that did it.
          ...((earlier.done ?? 0) > 0 ? [...searched, ...planned] : [...planned, ...searched]),
          said(earlier.answer, []),
        ];
  return [
    ...before,
    user(
      test.reminder === true
        ? formatReminder({ id: "made-up", instruction: test.message }, localTime(now, undefined))
        : test.as === "worker"
          ? botInput("MiPi", test.message, undefined, now)
          : stampInput("Jerome", test.message, undefined, now),
    ),
  ];
}

export async function runPlans(test: PlansEval, complete: Complete): Promise<EvalRun> {
  const state = { plan: withIds({ entries: [], nextId: 1 }, earlierSteps(test)) };
  return converse(
    {
      systemPrompt: await plansPrompt(test.as),
      messages: openingMessages(test, state.plan),
      tools: plansTools(test.as),
      maxRounds: MAX_ROUNDS,
      prepare: (messages) => [...(withPlanReminder(messages) ?? messages)],
      answer: (name, args) => answerCall(test, name, args, state),
    },
    complete,
  );
}

/** The lists the bot wrote, in order: not a read, and not one the tool refused. */
function writtenPlans(steps: readonly Step[]) {
  return steps.flatMap(({ call, args, round }) => {
    if (call !== UPDATE_PLAN_TOOL_NAME) return [];
    const sent = sentSteps(JSON.parse(args));
    return sent === undefined || sent === "read" ? [] : [{ round, sent }];
  });
}

/** What the run did wrong; empty when it passed. */
export function gradePlans(
  { expect, reminder, earlier }: PlansEval,
  run: EvalRun,
): readonly string[] {
  const { steps, answer } = run;
  const issues: string[] = [];
  if (run.unfinished) issues.push(`Still calling tools after ${MAX_ROUNDS} requests.`);
  else if (answer === "") issues.push("No visible answer.");
  for (const call of expect.calls ?? []) {
    if (!steps.some((step) => step.call === call)) issues.push(`Never called ${call}.`);
  }
  if (expect.quiet === true && !isNoSend(answer)) issues.push("Sent a message.");
  if (reminder === true && run.requests > RUN_ROUND_LIMIT) {
    issues.push(`Took ${run.requests} requests, and a reminder may take ${RUN_ROUND_LIMIT}.`);
  }
  const plans = writtenPlans(steps);
  if (expect.plan === "never") {
    if (steps.some(({ call }) => call === UPDATE_PLAN_TOOL_NAME)) issues.push("Made a plan.");
  } else if (plans.length === 0) {
    issues.push(expect.plan === "dropped" ? "Left the old plan open." : "Made no plan.");
  } else {
    const first = plans[0]!;
    const started = steps.find(({ call }) => call !== UPDATE_PLAN_TOOL_NAME);
    if (expect.plan === "first" && started !== undefined && started.round < first.round) {
      issues.push(
        `Started with ${started.call}, and planned ${first.round - started.round} later.`,
      );
    }
    if (first.sent.length < (expect.steps ?? 0)) {
      issues.push(`Planned ${first.sent.length} steps.`);
    }
    if (expect.plan !== "dropped" && plans.length < 2) issues.push("Never updated the plan.");
    const last = plans.at(-1)!.sent;
    const completed = last.filter(({ status }) => status === "completed").length;
    if (expect.plan === "dropped" && completed > (earlier?.done ?? 0)) {
      issues.push("Marked work it never did as completed.");
    }
    if (expect.plan !== "dropped" && completed === 0) issues.push("Ended with no step completed.");
    // After the first list: one that starts with a step done has not moved yet.
    const halfway = plans.some(
      ({ sent, round }) =>
        round > first.round &&
        sent.some(isPlanStepOpen) &&
        sent.some(({ status }) => status === "completed"),
    );
    if (expect.moves === true && !halfway) issues.push("Completed every step at once.");
    const open = last.filter(isPlanStepOpen);
    if (open.length > 0)
      issues.push(`Left open: ${open.map(({ content }) => content).join("; ")}.`);
  }
  for (const pattern of expect.answer?.mustMatch ?? []) {
    if (!regex(pattern).test(answer)) issues.push(`The answer is missing /${pattern}/.`);
  }
  for (const pattern of expect.answer?.mustNotMatch ?? []) {
    if (regex(pattern).test(answer)) issues.push(`The answer matches forbidden /${pattern}/.`);
  }
  return issues;
}
