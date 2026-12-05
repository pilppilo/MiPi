/**
 * Untrusted content (COD-209): output a page or another outside party wrote, which must not write itself into what MiPi
 * keeps (memory). An extension declares which of its tools return it (`MipiExtension.untrustedTools`); core answers
 * whether entries, or the run calling a tool, contain a call to one or its result. Core names no such tool.
 *
 * What a composition declared is kept on its own core extension object (`bindUntrustedTools`), which `composeAgent`
 * makes fresh for every agent: a tool reads it back from its registry snapshot, and nothing is shared between
 * compositions or left behind by an earlier one.
 */
import {
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Extension,
  LiveDoc,
  type RegistrySnapshot,
  type ToolRegistration,
  UserEntry,
} from "./pi/durable.ts";

/** The name of core's own extension (the preamble), which carries the composition's untrusted tools. */
export const CORE_EXTENSION_NAME = "chat";

const bound = new WeakMap<Extension, ReadonlySet<string>>();

/** Records the composition's untrusted tool names on its core extension (`composeAgent`). */
export function bindUntrustedTools(core: Extension, tools: ReadonlySet<string>): void {
  bound.set(core, new Set(tools));
}

/** The untrusted tool names of the agent a registry belongs to (a tool's `api.registry`); none if it bound none. */
export function untrustedToolNames(
  registry: Pick<RegistrySnapshot, "extension">,
): ReadonlySet<string> {
  const core = registry.extension(CORE_EXTENSION_NAME);
  return (core === undefined ? undefined : bound.get(core)) ?? new Set();
}

/** Whether an entry is a call to one of `tools` or its result. */
export function entryTouches(
  entry: EntryRecord,
  tools: ReadonlySet<string>,
  exceptCallId?: string,
  trusted?: TrustedCalls,
): boolean {
  if (tools.size === 0) return false;
  return (entry.model ?? []).some(
    (message) =>
      (message.role === "toolResult" &&
        tools.has(message.toolName) &&
        trusted?.ids.has(message.toolCallId) !== true) ||
      (message.role === "assistant" &&
        message.content.some((part) => {
          if (part.type !== "toolCall" || part.id === exceptCallId || !tools.has(part.name))
            return false;
          if (trusted?.is(part.name, part.arguments) === true) {
            trusted.ids.add(part.id);
            return false;
          }
          return true;
        })),
  );
}

/**
 * Calls a check leaves out, with their results (MIPI-117: the login card's own reads on its site). `is` picks a call
 * by its name and arguments, and `ids` gathers the ids it picked, so their results, which come later, are left out
 * too. Use it only with an ascending scan, where a call is seen before its result.
 */
export type TrustedCalls = {
  readonly is: (name: string, args: Readonly<Record<string, unknown>>) => boolean;
  readonly ids: Set<string>;
};

const PAGE = 100;

type ScanTx = Parameters<Parameters<Parameters<ToolRegistration["execute"]>[1]["commit"]>[0]>[0];

/**
 * Whether the run calling a tool has called one of `tools`: its entries from `run.first` on. A run without `first` (one
 * started before it was recorded) is read back to its last user message. A call in the same answer as the asking tool
 * counts too, since that answer is committed before its tools run. A tool can skip its own call when checking
 * whether the run was already untrusted. Its output still counts.
 */
export async function runTouched(
  tx: ScanTx,
  conversationId: ConversationId,
  tools: ReadonlySet<string>,
  exceptCallId?: string,
  /** Count only entries from this one on (the login card's answer, MIPI-117), when it is later than `run.first`. */
  since?: EntryId,
  /** Calls to leave out, with their results (ascending scans only: needs `since` or `run.first`). */
  trusted?: TrustedCalls,
): Promise<boolean> {
  if (tools.size === 0) return false;
  const runFirst = (await tx.doc(LiveDoc, conversationId)).run?.first as EntryId | undefined;
  const first =
    since === undefined ? runFirst : runFirst === undefined || since > runFirst ? since : runFirst;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      first === undefined
        ? { conversationId, order: "descending" }
        : { conversationId, minEntryId: first, order: "ascending" },
      PAGE,
      cursor,
    );
    for (const entry of page.items) {
      if (entryTouches(entry, tools, exceptCallId, first === undefined ? undefined : trusted))
        return true;
      if (first === undefined && UserEntry.is(entry)) return false;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}
