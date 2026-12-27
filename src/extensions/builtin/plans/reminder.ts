/**
 * Two reminders about the plan (MIPI-174). The instructions work at the start of a job; a model that doesn't think rarely
 * weighs them again on the way.
 *
 * - **No plan yet**, where it shows by now that there is more to the job: after `ROUNDS` rounds of tool calls, or one
 *   round of `MANY` calls. Once a run.
 * - **Steps left open**, a round after the plan was last written: otherwise a job can end with a plan that stays on the
 *   owner's screen as unfinished. Once for each time the plan is written.
 *
 * Neither goes on a call that failed or was refused. Each goes on one request, never in the chat: a question answered sooner never sees one. They are read off the messages
 * alone, so a retry or a restart sends the same again, and come last, so the cached prefix stays the same (pi-ledger L3).
 */
import type { Message } from "../../../agent/pi/ai.ts";
import { isPauseCall, isPlanStepOpen, type PlanStep } from "../../../protocol.ts";
import { preparePlanArguments } from "./prepare.ts";
import { UPDATE_PLAN_TOOL_NAME } from "./tool.ts";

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

/** Whether a call to `update_plan` left steps open. The arguments are the model's, so they are read as anything. */
function leavesOpen(args: unknown): boolean {
  const { entries } = (preparePlanArguments(args) ?? {}) as { readonly entries?: unknown };
  return (
    Array.isArray(entries) &&
    entries.some((entry: Partial<PlanStep> | null) => {
      const status = entry?.status;
      return status !== undefined && isPlanStepOpen({ status });
    })
  );
}

/** The reminder a request with these messages needs, if any. */
function reminderFor(messages: readonly Message[]): string | undefined {
  let rounds = 0;
  let calls = 0;
  // Back to the last word from outside: a message that joined the run starts the count again.
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    const message = messages[at]!;
    if (message.role === "user") break;
    if (message.role !== "assistant") continue;
    const made = message.content.flatMap((part) =>
      part.type === "toolCall" && !isPauseCall(part.id) ? [part] : [],
    );
    const plan = made.findLast(({ name }) => name === UPDATE_PLAN_TOOL_NAME);
    if (plan !== undefined) {
      return rounds === 1 && leavesOpen(plan.arguments) ? OPEN_STEPS_REMINDER : undefined;
    }
    if (made.length === 0) continue;
    rounds += 1;
    calls = made.length;
  }
  // `calls` is the first round's now. One that made many had its reminder then.
  const due = calls >= MANY ? 1 : ROUNDS;
  return rounds === due ? NO_PLAN_REMINDER : undefined;
}

/** The messages of a request with its reminder on the last tool result; undefined when it needs none. */
export function withPlanReminder(messages: readonly Message[]): readonly Message[] | undefined {
  const last = messages.at(-1);
  // A refusal, or a failure, stands alone: what to do about it comes first.
  if (last?.role !== "toolResult" || last.isError) return undefined;
  const text = reminderFor(messages);
  return text === undefined
    ? undefined
    : [
        ...messages.slice(0, -1),
        { ...last, content: [...last.content, { type: "text", text: `\n${text}` }] },
      ];
}
