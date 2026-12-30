import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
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
  defineDoc,
  type EntryId,
  type EntryRecord,
  type Extension,
  LiveDoc,
  type RegistrySnapshot,
  type SubmissionId,
  type ToolRegistration,
  UserEntry,
} from "./pi/durable.ts";
import { type RunInput, ownersRun } from "./origin.ts";
import { ResetEntry } from "./pi/shared.ts";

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
): boolean {
  if (tools.size === 0) return false;
  return (entry.model ?? []).some(
    (message) =>
      (message.role === "toolResult" && tools.has(message.toolName)) ||
      (message.role === "assistant" &&
        message.content.some(
          (part) => part.type === "toolCall" && part.id !== exceptCallId && tools.has(part.name),
        )),
  );
}

/** Whether an entry is the answer that made the call `callId`. */
export function holdsCall(entry: EntryRecord, callId: string): boolean {
  return (entry.model ?? []).some(
    (message) =>
      message.role === "assistant" &&
      message.content.some((part) => part.type === "toolCall" && part.id === callId),
  );
}

const PAGE = RAW_ENTRY_BATCH;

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
  /**
   * Calls that don't count, with their results (MIPI-119: reads inside a login card's declared paths). Read in entry
   * order, so only when the run has a first entry to read from; otherwise every call counts.
   */
  ignoreCall?: (call: { readonly name: string; readonly arguments: unknown }) => boolean,
): Promise<boolean> {
  if (tools.size === 0) return false;
  const runFirst = (await tx.doc(LiveDoc, conversationId)).run?.first as EntryId | undefined;
  const first =
    since === undefined ? runFirst : runFirst === undefined || since > runFirst ? since : runFirst;
  const ignored = new Set<string>();
  const counts = (entry: EntryRecord): boolean => {
    if (ignoreCall === undefined || first === undefined)
      return entryTouches(entry, tools, exceptCallId);
    return (entry.model ?? []).some((message) => {
      if (message.role === "toolResult")
        return tools.has(message.toolName) && !ignored.has(message.toolCallId);
      if (message.role !== "assistant") return false;
      let touches = false;
      for (const part of message.content) {
        if (part.type !== "toolCall" || part.id === exceptCallId || !tools.has(part.name)) continue;
        if (ignoreCall({ name: part.name, arguments: part.arguments })) ignored.add(part.id);
        else touches = true;
      }
      return touches;
    });
  };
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
      if (counts(entry)) return true;
      if (first === undefined && UserEntry.is(entry)) return false;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}

/**
 * How far `contextTouched` has read a conversation (MIPI-120): the last entry it scanned, the newest entry still in
 * the model's context that touched an untrusted tool, and the tool set it scanned for. Kept so each check reads only
 * the entries written since the last one.
 */
type UntrustedMarkState = {
  scannedTo?: number;
  taintedAt?: number;
  tools?: string;
  /**
   * Inputs that carry untrusted content of their own (MIPI-119: a bot's answer when its chat could still see a page),
   * by request id, until they are placed. An entry carries no request id (pi-ledger L8), so each is looked up by its
   * submission and moved to `taintEntries`.
   */
  taintRequests?: string[];
  /** The entries those inputs were placed as: each taints like a call to an untrusted tool. */
  taintEntries?: number[];
};

export const UntrustedMark = defineDoc<UntrustedMarkState>({
  kind: "app.untrusted-mark",
  version: 1,
  scope: "conversation",
  history: "latest",
  // A fork starts unscanned: it sees its parent's history only up to the fork point, which may be before a reset the
  // parent's mark already counted, or before the page that tainted it. Its first check reads its own visible history.
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/**
 * Marks an input as untrusted in its conversation, in the commit that admits it (MIPI-119): a bot's answer whose own
 * chat could still see untrusted content. From the entry it is placed as, `contextTouched` counts it like a page.
 */
export async function markInputUntrusted(
  tx: ScanTx,
  conversationId: ConversationId,
  requestId: string,
): Promise<void> {
  const mark = await tx.doc(UntrustedMark, conversationId);
  const pending = mark.taintRequests ?? [];
  if (!pending.includes(requestId)) mark.taintRequests = [...pending, requestId];
}

/**
 * The entries marked inputs were placed as, looking up those placed since the last check. One no longer waiting with
 * no entry (never placed) is dropped. Stored data an older build may have written is read as data.
 */
async function placedTaints(
  tx: ScanTx,
  conversationId: ConversationId,
  mark: UntrustedMarkState,
): Promise<ReadonlySet<number>> {
  const entries = new Set(
    Array.isArray(mark.taintEntries)
      ? mark.taintEntries.filter((id): id is number => typeof id === "number")
      : [],
  );
  const requests = Array.isArray(mark.taintRequests)
    ? mark.taintRequests.filter((id): id is string => typeof id === "string")
    : [];
  if (requests.length === 0) return entries;
  const waiting: string[] = [];
  for (const requestId of requests) {
    const submission = await tx.submissionByRequest(conversationId, requestId);
    if (submission?.status === "queued") waiting.push(requestId);
    else if (submission?.entry !== undefined) entries.add(Number(submission.entry));
  }
  if (waiting.length !== requests.length) {
    if (waiting.length === 0) delete mark.taintRequests;
    else mark.taintRequests = waiting;
    mark.taintEntries = [...entries].sort((a, b) => a - b);
    // An entry placed before the last check was read without its mark: read the conversation again.
    const scannedTo = mark.scannedTo;
    if (scannedTo !== undefined && [...entries].some((id) => id <= scannedTo)) delete mark.tools;
  }
  return entries;
}

/**
 * Whether the model can still see untrusted content in this conversation (MIPI-120): a call to one of `tools`, or its
 * result, anywhere since the conversation's last plain reset. A page read in one run stays in the context of the next,
 * so a clean owner message after it is no reason to trust what the model now asks to do. Compaction doesn't clear it:
 * the summary is written from the page too. Only a plain reset (a fresh context, no handoff text) does.
 *
 * The scan is incremental (`UntrustedMark`): each check reads only the entries since the last, so a long conversation
 * is read in full once. The tool set is part of the mark; a different set reads the conversation again.
 */
export async function contextTouched(
  tx: ScanTx,
  conversationId: ConversationId,
  tools: ReadonlySet<string>,
  /**
   * The asking tool's own call (MIPI-122): it doesn't count against itself, as with `runTouched`. Another call in the
   * same answer still does. The mark is kept from before that answer, so once the call's result is written, the next
   * check reads it.
   */
  exceptCallId?: string,
): Promise<boolean> {
  const mark = await tx.doc(UntrustedMark, conversationId);
  if (
    tools.size === 0 &&
    (mark.taintRequests ?? []).length === 0 &&
    (mark.taintEntries ?? []).length === 0
  )
    return false;
  const taintEntries = await placedTaints(tx, conversationId, mark);
  const key = [...tools].sort().join("\0");
  const fresh = mark.tools !== key;
  let resetAt: number | undefined;
  let scannedTo = fresh ? undefined : mark.scannedTo;
  let taintedAt = fresh ? undefined : mark.taintedAt;
  // One query for every page: a cursor continues the scan it came from (MIPI-120 review).
  const query =
    scannedTo === undefined
      ? { conversationId, order: "ascending" as const }
      : { conversationId, minEntryId: (scannedTo + 1) as EntryId, order: "ascending" as const };
  // What the mark keeps: frozen just before the entry holding the asking call (MIPI-122). That entry was read without
  // its own call, so keeping it would skip that call for every later check.
  let kept: { scannedTo?: number; taintedAt?: number } | undefined;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, PAGE, cursor);
    for (const entry of page.items) {
      const id = Number(entry.id);
      if (kept === undefined && exceptCallId !== undefined && holdsCall(entry, exceptCallId))
        kept = { scannedTo, taintedAt };
      // A plain reset starts a fresh context; a handoff carries text the model wrote, so it keeps the mark.
      if (ResetEntry.is(entry) && entry.model === undefined) {
        taintedAt = undefined;
        resetAt = id;
      }
      if (entryTouches(entry, tools, exceptCallId) || taintEntries.has(id)) taintedAt = id;
      scannedTo = id;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  const keep = kept ?? { scannedTo, taintedAt };
  // A marked input before a plain reset can never count again: dropped, so the list stays short.
  if (
    resetAt !== undefined &&
    kept === undefined &&
    (mark.taintEntries ?? []).some((id) => id < resetAt!)
  ) {
    const left = (mark.taintEntries ?? []).filter((id) => id > resetAt!);
    if (left.length === 0) delete mark.taintEntries;
    else mark.taintEntries = left;
  }
  // Written only when it moved, so gated calls in one answer that find nothing new don't all write the same doc
  // (MIPI-120 review).
  if (fresh || keep.scannedTo !== mark.scannedTo || keep.taintedAt !== mark.taintedAt) {
    mark.tools = key;
    if (keep.scannedTo === undefined) delete mark.scannedTo;
    else mark.scannedTo = keep.scannedTo;
    if (keep.taintedAt === undefined) delete mark.taintedAt;
    else mark.taintedAt = keep.taintedAt;
  }
  return taintedAt !== undefined;
}

/**
 * The first entry of the owner's run: `run.first`, or the earliest entry its inputs were placed as when that is before
 * it. Pi Durable gives a run that has no `first` (one an older build started) its next answer's entry, which is too late:
 * a page read before it would be missed.
 */
async function runStart(
  tx: ScanTx,
  conversationId: ConversationId,
  inputs: readonly RunInput[],
): Promise<EntryId | undefined> {
  let start = (await tx.doc(LiveDoc, conversationId)).run?.first as EntryId | undefined;
  for (const { submissionId } of inputs) {
    const entry = (await tx.submission(submissionId as SubmissionId))?.entry;
    if (entry !== undefined && (start === undefined || entry < start)) start = entry;
  }
  return start;
}

/**
 * Whether outside content counts against what the running turn asks to do (MIPI-224: reminders, memory, bots and work
 * for them). On the owner's own run, only what that run brought in: a call to an untrusted tool or its result, or an
 * input marked untrusted (`markInputUntrusted`). A chat that is never reset would otherwise be marked for good by one
 * page. Any other run, the relay's or one of bot work the owner didn't start, is judged by everything the chat can still see.
 *
 * `inputs`: the run's own (`Origins.runInputs`).
 */
export async function outsideContentCounts(
  tx: ScanTx,
  registry: Pick<RegistrySnapshot, "extension">,
  conversationId: ConversationId,
  inputs: readonly RunInput[],
): Promise<boolean> {
  const tools = untrustedToolNames(registry);
  if (!ownersRun(inputs)) return contextTouched(tx, conversationId, tools);
  // First of all, also with no such tools: a marked input may have been placed since the last check.
  const marked = await placedTaints(
    tx,
    conversationId,
    await tx.doc(UntrustedMark, conversationId),
  );
  if (tools.size === 0 && marked.size === 0) return false;
  const first = await runStart(tx, conversationId, inputs);
  // The owner's inputs are always placed as entries. Were none found, this one call asks; the chat is never judged.
  if (first === undefined) return true;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      { conversationId, minEntryId: first, order: "ascending" },
      PAGE,
      cursor,
    );
    if (page.items.some((entry) => marked.has(Number(entry.id)) || entryTouches(entry, tools)))
      return true;
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}
