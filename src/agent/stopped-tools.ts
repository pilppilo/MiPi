/**
 * What a stopped tool call may have done (MIPI-157 PR 5a-1). A Stop ends MiPi's side of a call, not what the call set
 * off: a click, a command or a write may have gone through. Pi Durable's result says only that the call "was aborted",
 * which reads as if nothing happened. For a tool that isn't safe to run again (`replay: "unsafe"`, the default) core
 * says that nobody knows, whoever stopped it: the owner, a parent's Stop or Redirect of a worker, or an archive.
 *
 * A tool can say more. On a stop its `context.abortSignal` fires: it ends what it started there, and what it reported
 * with `api.output()` or `api.diagnostic()` stays in the result, before this note.
 */
import {
  type ConversationId,
  type Cursor,
  defineExtension,
  type EntryId,
  hook,
  LiveDoc,
  type ToolRegistration,
  ToolTask,
  type Tx,
} from "./pi/durable.ts";
import { ToolResultEntry } from "./pi/shared.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";

/** The diagnostic code of a call stopped while it ran, in its stored result (persisted). */
export const OUTCOME_UNKNOWN = "outcome_unknown";

export const outcomeUnknownText = (tool: string): string =>
  `Tool ${tool} was stopped while it was running. What it was doing may have happened anyway, in full or in part. Don't say that it didn't happen, and check before doing it again.`;

/** Core's own, beside the approval gate. `tools` is read lazily: this is made before the table is resolved. */
export function stoppedToolsExtension(tools: () => ReadonlyMap<string, ToolRegistration>) {
  return defineExtension({
    name: "stopped-tools",
    hooks: [
      hook(ToolTask, {
        // pi-ledger L26. Recognised by the code Pi Durable gives a stopped call, the last diagnostic of its result.
        async afterTool(call, result, api, context) {
          const diagnostics = result.diagnostics ?? [];
          if (result.isError !== true || diagnostics.at(-1)?.code !== "aborted") return undefined;
          if (tools().get(call.name)?.replay === "safe") return undefined;
          const live = await api.snapshot(LiveDoc, api.conversationId, context);
          const slot = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].find(
            ({ taskId }) => taskId === api.taskId,
          );
          // Only once it ran: one still waiting for the owner's yes did nothing.
          if (slot?.status !== "running") return undefined;
          return {
            ...result,
            diagnostics: [
              ...diagnostics.slice(0, -1),
              { severity: "error", code: OUTCOME_UNKNOWN, message: outcomeUnknownText(call.name) },
            ],
          };
        },
      }),
    ],
  });
}

/** The tools stopped while they ran, by the results a conversation got after the entry `after`: each name once. */
export async function outcomeUnknownSince(
  tx: Tx,
  conversationId: ConversationId,
  after: number,
): Promise<string[]> {
  const names = new Set<string>();
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      { conversationId, minEntryId: (after + 1) as EntryId, order: "ascending" },
      RAW_ENTRY_BATCH,
      cursor,
    );
    for (const entry of page.items) {
      const message = entry.model?.[0];
      if (!ToolResultEntry.is(entry) || message?.role !== "toolResult") continue;
      if (entry.data.diagnostics.some(({ code }) => code === OUTCOME_UNKNOWN)) {
        names.add(message.toolName);
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return [...names];
}
