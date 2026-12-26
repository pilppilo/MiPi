/**
 * One reminder to plan, for a job that only turned out to be long (MIPI-174). The instructions work at the start of a
 * job; a model that doesn't think rarely weighs them again on the way. So after `ROUNDS` rounds of tool calls without a
 * plan, the next request ends with a line that asks for one, if enough is left to do.
 *
 * It goes on that one request, never in the chat: a question answered sooner never sees it, nor does a run that has a
 * plan. It is read off the messages alone, so a retry or a restart sends the same again, and it comes last, so the
 * cached prefix stays the same (pi-ledger L3).
 */
import type { Message } from "../../../agent/pi/ai.ts";
import { isPauseCall } from "../../../protocol.ts";
import { UPDATE_PLAN_TOOL_NAME } from "./tool.ts";

/** Search, then read what was found: by then it shows whether there is more to it. */
const ROUNDS = 2;

export const PLAN_REMINDER =
  `[Note from MiPi, not from the tool: there is no plan for this work yet. If three or more steps are left, such as ` +
  `pages still to open, call ${UPDATE_PLAN_TOOL_NAME} now, before or beside the next one. If not, just carry on. Either ` +
  "way, don't mention this note.]";

/** The messages of a request with the reminder on the last tool result; undefined when this request needs none. */
export function withPlanReminder(messages: readonly Message[]): readonly Message[] | undefined {
  const last = messages.at(-1);
  if (last?.role !== "toolResult") return undefined;
  let rounds = 0;
  // Back to the last word from outside: a message that joined the run starts the count again.
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    const message = messages[at]!;
    if (message.role === "user") break;
    if (message.role !== "assistant") continue;
    const calls = message.content.flatMap((part) =>
      part.type === "toolCall" && !isPauseCall(part.id) ? [part.name] : [],
    );
    if (calls.includes(UPDATE_PLAN_TOOL_NAME)) return undefined;
    if (calls.length > 0) rounds += 1;
  }
  if (rounds !== ROUNDS) return undefined;
  return [
    ...messages.slice(0, -1),
    { ...last, content: [...last.content, { type: "text", text: PLAN_REMINDER }] },
  ];
}
