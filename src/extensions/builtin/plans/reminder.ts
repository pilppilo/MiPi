/**
 * Two reminders about the plan (MIPI-174). The instructions work at the start of a job; a model that doesn't think rarely
 * weighs them again on the way.
 *
 * - **No plan yet**, where it shows by now that there is more to the job: after `ROUNDS` rounds of tool calls, or one
 *   round of `MANY` calls. Once a run.
 * - **Steps left open**, after each of the first `NUDGES` rounds of work since the plan was last written. Without it, a
 *   plan stands still while the work is done, or stays on the owner's screen as unfinished.
 *
 * A round in which a call failed or was refused gets none, since what to do about that comes first: the next round
 * without one does. Each goes on one request, never in the chat, so a question answered sooner never sees one. They are
 * read off the messages alone, so a retry or a restart sends the same again. They come last, so what came before them
 * stays cached (pi-ledger L3); only the result one was on is read anew by the request after it.
 */
import type { Message } from "../../../agent/pi/ai.ts";
import { noteKind } from "../../../agent/stop-notes.ts";
import { isPauseCall, isPlanStepOpen, type PlanStep } from "../../../protocol.ts";
import { preparePlanArguments } from "./prepare.ts";
import { NO_PLAN, UPDATE_PLAN_TOOL_NAME } from "./tool.ts";

/** Search, then read what was found. */
const ROUNDS = 2;
/** Several things looked up at once. */
const MANY = 3;

/** The first often finishes a step, and the second is the end of many a job. More would only nag. */
const NUDGES = 2;

export const NO_PLAN_REMINDER =
  "[Note from MiPi, not from the tool: there is no plan for this work yet. If three or more steps are left, such as " +
  `pages still to open, call ${UPDATE_PLAN_TOOL_NAME} now, before or beside the next one. If not, just carry on. Either ` +
  "way, don't mention this note.]";

/** Names the step the owner sees: a model skips a note that only says that steps are open. */
export const openStepsReminder = (current: string | undefined): string =>
  `[Note from MiPi, not from the tool: the owner still sees ${current === undefined ? "open steps" : JSON.stringify(current)} ` +
  `as what you are doing. If these results finish that step, or any other, call ${UPDATE_PLAN_TOOL_NAME} now, beside ` +
  "your next tool calls, with each finished step completed. If they finish all the work, close the plan before you " +
  "write your answer. Don't mention this note.]";

/**
 * What a call to `update_plan` left: a list with steps open, one with every step closed, or no list, as after clearing
 * it. Undefined: the call failed, so it says nothing.
 */
type PlanLeft = "open" | "closed" | "none" | undefined;

type ToolResult = Extract<Message, { role: "toolResult" }>;
type ToolCall = Extract<
  Extract<Message, { role: "assistant" }>["content"][number],
  { type: "toolCall" }
>;

const resultText = ({ content }: ToolResult): string =>
  content.map((part) => (part.type === "text" ? part.text : "")).join("");

/** The step in progress in a plan's text (`planText`), or else the first one to do. */
const currentStep = (text: string): string | undefined =>
  (/^\[~\] (.+)$/mu.exec(text) ?? /^\[ \] (.+)$/mu.exec(text))?.[1];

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
    const text = resultText(result);
    if (text.startsWith(NO_PLAN)) return "none";
    return /^\[[ ~]\] /mu.test(text) ? "open" : "closed";
  }
  // Not a list the tool takes.
  if (!Array.isArray(entries)) return undefined;
  if (entries.length === 0) return "none";
  const statuses = entries.map((entry: Partial<PlanStep> | null) => entry?.status);
  if (!statuses.every((status) => status !== undefined)) return undefined;
  return statuses.some((status) => isPlanStepOpen({ status })) ? "open" : "closed";
}

/** One answer with tool calls. */
interface Round {
  /** How many calls of work it made: any but those about the plan. */
  readonly work: number;
  readonly plan: PlanLeft;
  /** The step the plan is at, off what the tool answered: it lists the plan either way. */
  readonly current: string | undefined;
  /** No call in it failed or was refused, as far as its result is marked as an error. */
  readonly clean: boolean;
  /** It came after the newest message from outside. */
  readonly newest: boolean;
}

/** Whether a run ended here: with an answer without calls, or stopped, which leaves only MiPi's note of it. */
function endsRun(message: Message): boolean {
  if (message.role === "assistant") return !message.content.some(({ type }) => type === "toolCall");
  if (message.role !== "user") return false;
  const note = noteKind(message);
  return note === "stopped" || note === "cancelled";
}

/**
 * The rounds of the run so far. It goes back to where the last one ended, so a message that joined it halfway doesn't
 * hide the plan written before. A response cut short to read one (pi-ledger L27) ends no run, and is no round.
 */
function roundsOf(messages: readonly Message[]): readonly Round[] {
  const ended = messages.findLastIndex(endsRun);
  // A note of MiPi's own asks for nothing new.
  const joined = messages.findLastIndex(
    (message) => message.role === "user" && noteKind(message) === undefined,
  );
  const results = new Map(
    messages
      .slice(ended + 1)
      .flatMap((message) =>
        message.role === "toolResult" ? [[message.toolCallId, message] as const] : [],
      ),
  );
  return messages.flatMap((message, at): Round[] => {
    if (at <= ended || message.role !== "assistant") return [];
    const calls = message.content.flatMap((part) =>
      part.type === "toolCall" && !isPauseCall(part.id) ? [part] : [],
    );
    if (calls.length === 0) return [];
    const plans = calls.filter(({ name }) => name === UPDATE_PLAN_TOOL_NAME);
    const written = plans.findLast((call) => planLeft(call, results.get(call.id)) !== undefined);
    const answer = written === undefined ? undefined : results.get(written.id);
    return [
      {
        work: calls.length - plans.length,
        plan: written === undefined ? undefined : planLeft(written, answer),
        current: answer === undefined ? undefined : currentStep(resultText(answer)),
        clean: calls.every(({ id }) => results.get(id)?.isError !== true),
        newest: at > joined,
      },
    ];
  });
}

const didWork = ({ work }: Round): boolean => work > 0;

/** The reminder a request with these messages needs, if any. */
function reminderFor(messages: readonly Message[]): string | undefined {
  const rounds = roundsOf(messages);
  const at = rounds.findLastIndex(({ plan }) => plan !== undefined);
  const written = rounds[at];
  if (written?.plan === "open") {
    // Rounds in which nothing failed: a call tried once more is no second step.
    const since = rounds.slice(at + 1).filter((round) => didWork(round) && round.clean);
    const nudged = since.length <= NUDGES && since.length > 0 && since.at(-1) === rounds.at(-1);
    return nudged ? openStepsReminder(written.current) : undefined;
  }
  // Finished for what was asked last. One finished before that says nothing about the new message.
  if (written?.plan === "closed" && written.newest) return undefined;
  // A new message, or a plan cleared, starts the count again. A call tried once more after a failure is no second step.
  const work = rounds.slice(Math.max(at, 0)).filter((round) => round.newest && didWork(round));
  const reminded = work.find(({ clean }, index) => {
    if (!clean) return false;
    const soFar = work.slice(0, index + 1);
    return (
      soFar.some((round) => round.work >= MANY) ||
      soFar.filter((round) => round.clean).length >= ROUNDS
    );
  });
  return reminded !== undefined && reminded === rounds.at(-1) ? NO_PLAN_REMINDER : undefined;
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
