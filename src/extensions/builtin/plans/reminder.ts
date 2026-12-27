/**
 * Two reminders about the plan (MIPI-174). The instructions work at the start of a job; a model that doesn't think rarely
 * weighs them again on the way.
 *
 * - **No plan yet**, where it shows by now that there is more to the job: after `ROUNDS` rounds of tool calls, or one
 *   round of `MANY` calls. Once a run.
 * - **Steps left open**, once there was a round to finish one in: otherwise a job can end with a plan that stays on the
 *   owner's screen as unfinished. Once for each time the plan is written.
 *
 * A round in which a call failed or was refused gets none, since what to do about that comes first: the next round
 * without one does. Each goes on one request, never in the chat, so a question answered sooner never sees one. They are
 * read off the messages alone, so a retry or a restart sends the same again. They come last, so what came before them
 * stays cached (pi-ledger L3); only the result one was on is read anew by the request after it.
 */
import type { Message } from "../../../agent/pi/ai.ts";
import { isPauseCall, isPlanStepOpen, type PlanStep } from "../../../protocol.ts";
import { preparePlanArguments } from "./prepare.ts";
import { NO_PLAN, UPDATE_PLAN_TOOL_NAME } from "./tool.ts";

/** Search, then read what was found. */
const ROUNDS = 2;
/** Several things looked up at once. */
const MANY = 3;

export const NO_PLAN_REMINDER =
  "[Note from MiPi, not from the tool: there is no plan for this work yet. If three or more steps are left, such as " +
  `pages still to open, call ${UPDATE_PLAN_TOOL_NAME} now, before or beside the next one. If not, just carry on. Either ` +
  "way, don't mention this note.]";

export const OPEN_STEPS_REMINDER =
  "[Note from MiPi, not from the tool: your plan still has open steps. Mark the ones that are done with " +
  `${UPDATE_PLAN_TOOL_NAME}: beside your next tool call, or, when all the work is done, before you write your answer. ` +
  "Don't mention this note.]";

/** What a call to `update_plan` left: a list with steps open, or one with none. Undefined: it left no list. */
type PlanLeft = "open" | "closed" | undefined;

type ToolResult = Extract<Message, { role: "toolResult" }>;
type ToolCall = Extract<
  Extract<Message, { role: "assistant" }>["content"][number],
  { type: "toolCall" }
>;

/**
 * Read off the call where it wrote the list, and off the answer where it read the list back, as after a compaction. The
 * arguments are the model's, so they are read as anything.
 */
function planLeft(call: ToolCall, result: ToolResult | undefined): PlanLeft {
  if (result === undefined || result.isError) return undefined;
  const { entries } = (preparePlanArguments(call.arguments) ?? {}) as {
    readonly entries?: unknown;
  };
  if (entries === undefined) {
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (text.startsWith(NO_PLAN)) return undefined;
    return /^\[[ ~]\] /mu.test(text) ? "open" : "closed";
  }
  return Array.isArray(entries) &&
    entries.some((entry: Partial<PlanStep> | null) => {
      const status = entry?.status;
      return status !== undefined && isPlanStepOpen({ status });
    })
    ? "open"
    : "closed";
}

/** One answer with tool calls: how many calls of work it made, what it left of the plan, and whether all went well. */
interface Round {
  readonly work: number;
  readonly plan: PlanLeft;
  readonly clean: boolean;
}

/** The rounds since the last word from outside: a message that joined the run starts the count again. */
function roundsOf(messages: readonly Message[]): readonly Round[] {
  const run = messages.slice(messages.findLastIndex(({ role }) => role === "user") + 1);
  const results = new Map(
    run.flatMap((message) =>
      message.role === "toolResult" ? [[message.toolCallId, message] as const] : [],
    ),
  );
  return run.flatMap((message): Round[] => {
    if (message.role !== "assistant") return [];
    // The made-up call that reads a new message (pi-ledger L27) is no round.
    const calls = message.content.flatMap((part) =>
      part.type === "toolCall" && !isPauseCall(part.id) ? [part] : [],
    );
    if (calls.length === 0) return [];
    const plans = calls.filter(({ name }) => name === UPDATE_PLAN_TOOL_NAME);
    return [
      {
        work: calls.length - plans.length,
        plan: plans.map((call) => planLeft(call, results.get(call.id))).findLast(Boolean),
        clean: calls.every(({ id }) => results.get(id)?.isError !== true),
      },
    ];
  });
}

/** The reminder a request with these messages needs, if any. */
function reminderFor(messages: readonly Message[]): string | undefined {
  const rounds = roundsOf(messages);
  const written = rounds.findLastIndex(({ plan }) => plan !== undefined);
  if (written !== -1 && rounds[written]!.plan === "closed") return undefined;
  // A plan written by itself comes before any work: the round after it only starts the first step.
  const alone = written !== -1 && rounds[written]!.work === 0;
  const since = rounds.slice(written + 1).filter(({ work }) => work > 0);
  const due = written === -1 ? ((since[0]?.work ?? 0) >= MANY ? 1 : ROUNDS) : alone ? 2 : 1;
  // The first round from then on in which nothing failed, and only while that is the newest.
  const at = since.findIndex(({ clean }, index) => index + 1 >= due && clean);
  if (at === -1 || since[at] !== rounds.at(-1)) return undefined;
  return written === -1 ? NO_PLAN_REMINDER : OPEN_STEPS_REMINDER;
}

/** The messages of a request with its reminder on the last tool result; undefined when it needs none. */
export function withPlanReminder(messages: readonly Message[]): readonly Message[] | undefined {
  const last = messages.at(-1);
  // The made-up call's result is dropped before the request goes out (`pauses.ts`), and a note on it with it.
  if (last?.role !== "toolResult" || isPauseCall(last.toolCallId)) return undefined;
  const text = reminderFor(messages);
  return text === undefined
    ? undefined
    : [
        ...messages.slice(0, -1),
        { ...last, content: [...last.content, { type: "text", text: `\n${text}` }] },
      ];
}
