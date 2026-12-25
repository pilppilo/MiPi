/** What the agent is doing in the open chat: the line under it says so (MIPI-157), and the bot's face shows it. */
import { isPauseCall, type Options } from "../protocol.ts";
import { toolName } from "./names.ts";
import { pendingRows } from "./session/sending.ts";
import type { ConversationSnapshot } from "./session/session-state.ts";
import type { PiSession } from "./usePiSession.ts";

export type ChatDoing =
  | { readonly kind: "thinking" }
  | { readonly kind: "tools"; readonly names: string };

/**
 * Nothing when the chat already shows it: a reply as it is written, one being tried again, or a running tool, whose own
 * line has a dot and its name. That line is out of sight above messages waiting below it, so the tool is named again.
 */
export function chatDoing(
  conversation: ConversationSnapshot | undefined,
  sending: PiSession["sending"],
  options: Options | undefined,
): ChatDoing | undefined {
  if (conversation === undefined) return undefined;
  const { live, tools, partial } = conversation;
  if (live?.retry !== undefined) return undefined;
  const waiting = pendingRows(conversation, sending);
  const names = (ids: readonly string[]): string =>
    [...new Set(ids.map((id) => toolName(id, options)))].join(", ");
  if (live?.active !== true) {
    // On its way from here, and no run has begun yet: one is about to. Not a photo already queued, which an ended run
    // or a hold can leave waiting.
    return waiting.some((row) => row.kind === "own" && row.input === undefined)
      ? { kind: "thinking" }
      : undefined;
  }
  const running = tools.filter(({ status }) => status !== "done");
  if (running.length > 0) {
    return waiting.length > 0
      ? { kind: "tools", names: names(running.map(({ name }) => name)) }
      : undefined;
  }
  if (live.text.length > 0) return undefined;
  const calling = names(
    (partial?.content ?? []).flatMap((part) =>
      part.type === "toolCall" && !isPauseCall(part.id) ? [part.name] : [],
    ),
  );
  return calling === "" ? { kind: "thinking" } : { kind: "tools", names: calling };
}
