/**
 * Changes that wait for the owner's yes (MIPI-201). A turn never stops for one: the call is stored as it was made, the
 * bot carries on, and when the turn ends MiPi shows one list of what isn't done yet, worded here from the exact calls,
 * so a bot steered by a page can't reword or hide one.
 *
 * - **Yes** is a button, or a plain "yes" as the owner's next message, matched by code (`readYes`). It runs exactly the
 *   stored calls. Anything else is no yes: it runs nothing, and the list goes once that message is answered.
 * - **Running** one is a tool call of Pi Durable's own (a nested one, ledger L29), so it goes through the same tool,
 *   hooks, limits and Stop as any other. `permission.ts` lets it through because this document names its task.
 * - **Kept** for a day, at most five a chat, until a Stop, an archive or a plain reset.
 *
 * Core code: it names no tool, door or extension.
 */
import { admitChecked } from "./admission.ts";
import type { AgentHeldAction } from "../protocol.ts";
import { ACTION_DONE_KIND, ACTION_HELD_KIND, parseStamp, userInputText } from "../protocol.ts";
import type { Delivery } from "./delivery.ts";
import { connectorsOf } from "./connectors.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import { isPaused } from "./gates.ts";
import { haltedSince, haltMark } from "./halts.ts";
import { type HeldAction, HeldActions, type HeldBatch, type HeldState } from "./held-doc.ts";
import { HELD_ORIGIN } from "./held-origin.ts";
import type { Message } from "./pi/ai.ts";
import type { JsonValue } from "./pi/shared.ts";
import type { Context } from "./pi/context.ts";
import {
  type CallArguments,
  type Conversation,
  type ConversationId,
  type Cursor,
  defineExtension,
  defineTask,
  type EntryId,
  type Extension,
  GenerationTask,
  hook,
  hookTask,
  LiveDoc,
  NestedCallDoc,
  type SubmissionId,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  ToolTask,
  type ToolTaskInput,
  type Tx,
  UserEntry,
} from "./pi/durable.ts";
import { addressSourcesOf, mergeSeen, seenIn } from "./seen-addresses.ts";
import { AgentSettings } from "./settings.ts";
import { stampInput } from "./stamp.ts";
import { markInputUntrusted } from "./untrusted.ts";
import { clip, defang } from "../lib/fence.ts";

export const HELD_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_HELD = 5;
/** The longest call that is held, as JSON: the owner must be able to read what they say yes to. */
export const MAX_HELD_CHARACTERS = 20_000;
/** How much of a call's arguments a list in a chat shows. The web shows all of them. */
const LISTED_ARGUMENTS = 1_500;
/** How much of a call's result goes back to the model. */
const MAX_RESULT = 50_000;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// ---- Holding a call ----

export const HELD_TEXT =
  "Not done yet: this waits for the owner's yes. When your turn ends, MiPi shows them this exact call and runs it if they say yes. Don't ask them for it yourself, don't call it again, and don't say it is done. Carry on with what is left.";

const fullText = `Not done: ${MAX_HELD} actions already wait for the owner's yes in this chat. End your turn, so they can answer those first.`;
const tooLongText = `Not done: this needs the owner's yes, and it is too long for them to read (${MAX_HELD_CHARACTERS.toLocaleString("en-US")} characters at most). Split it into shorter calls.`;

type Holding = {
  readonly tool: string;
  readonly arguments: CallArguments;
  readonly summary: string;
  readonly reason: string;
  /** The address it was refused for, as nobody showed it to MiPi. */
  readonly unseen?: string;
};

const sameCall = (item: HeldAction, conversationId: number, holding: Holding): boolean =>
  item.conversationId === conversationId &&
  item.tool === holding.tool &&
  JSON.stringify(item.arguments) === JSON.stringify(holding.arguments);

/** Stores a call instead of running it. The same call again is the same item. Returns what the bot is told. */
export async function holdCall(
  tx: Tx,
  api: Pick<ToolExecutionApi, "conversationId" | "registry" | "now">,
  holding: Holding,
): Promise<string> {
  const { conversationId } = api;
  const doc = await tx.doc(HeldActions);
  await prune(tx, doc, api.now());
  const state = holding.unseen !== undefined ? "unseen" : "new";
  const known = doc.items.find(
    (item) => item.state !== "running" && sameCall(item, conversationId, holding),
  );
  if (known !== undefined) {
    // Asked for again: it goes on the next list too.
    if (known.state === "listed") known.state = "new";
    return HELD_TEXT;
  }
  if (JSON.stringify(holding.arguments).length > MAX_HELD_CHARACTERS) return tooLongText;
  const waiting = doc.items.filter(
    (item) => item.conversationId === conversationId && item.state !== "running",
  );
  // A refused address takes no place from a change: the oldest one goes.
  const unseen = waiting.find((item) => item.state === "unseen");
  if (waiting.length >= MAX_HELD) {
    if (unseen === undefined) return fullText;
    doc.items = doc.items.filter(({ id }) => id !== unseen.id);
  }
  const replyTo = await connectorsOf(api.registry).origins.replyTo(tx, conversationId);
  const now = api.now();
  const id = String(doc.next);
  doc.next += 1;
  doc.items = [
    ...doc.items,
    {
      id,
      conversationId,
      tool: holding.tool,
      arguments: copy(holding.arguments) as Record<string, JsonValue>,
      summary: holding.summary,
      reason: holding.reason,
      createdAt: now,
      expiresAt: now + HELD_TTL_MS,
      mark: await haltMark(tx, conversationId),
      state,
      ...(holding.unseen === undefined ? {} : { address: holding.unseen }),
      ...(replyTo === undefined ? {} : { replyTo: copy(replyTo) }),
    },
  ];
  return HELD_TEXT;
}

/** Addresses refused earlier in the turn are opened after all (seen since): nothing to ask about any more. */
export async function forgetUnseen(
  api: ToolExecutionApi,
  addresses: readonly string[],
  context: Context,
): Promise<void> {
  const forgotten = (item: HeldAction): boolean =>
    item.state === "unseen" &&
    item.conversationId === api.conversationId &&
    item.address !== undefined &&
    addresses.includes(item.address);
  // Looked up first, so an ordinary read writes nothing.
  if ((await api.snapshot(HeldActions, context))?.items.some(forgotten) !== true) return;
  await api.commit(async (tx) => {
    const doc = await tx.doc(HeldActions);
    doc.items = doc.items.filter((item) => !forgotten(item));
  }, context);
}

/** Drops what timed out, or was cleared by a Stop or a reset since. */
async function prune(tx: Tx, doc: HeldState, now: number): Promise<void> {
  const gone = new Set<string>();
  for (const item of doc.items) {
    if (item.state === "running") continue;
    if (
      item.expiresAt <= now ||
      (await haltedSince(tx, item.conversationId as ConversationId, item.mark))
    )
      gone.add(item.id);
  }
  if (gone.size > 0) doc.items = doc.items.filter(({ id }) => !gone.has(id));
}

// ---- The list ----

/** A call's arguments as short lines the owner can read: `name: "value"`. */
export function argumentsLine(args: CallArguments, max: number): string {
  const line = Object.entries(args)
    .map(([name, value]) => `${name}: ${JSON.stringify(value)}`)
    .join(", ");
  return line.length <= max
    ? line
    : `${line.slice(0, max)}… (cut: read all of it in MiPi on the web)`;
}

/** The list as the owner and the model read it. */
export function listText(items: readonly HeldAction[]): string {
  const lines = items.map(
    ({ number, summary, reason, arguments: args }) =>
      `${number}. ${summary}${Object.keys(args).length === 0 ? "" : `\n   ${argumentsLine(args, LISTED_ARGUMENTS)}`}\n   ${reason}`,
  );
  const one = items.length === 1;
  return defang(
    `Not done yet:\n${lines.join("\n")}\nSay yes to do ${one ? "it" : 'all of them, or for example "yes 1" for one'}. Any other answer does nothing.`,
  );
}

const inChat = (doc: HeldState, conversationId: number, ...states: HeldAction["state"][]) =>
  doc.items.filter((item) => item.conversationId === conversationId && states.includes(item.state));

/** The owner's own messages among a run's entries, oldest first. */
async function ownersWords(
  tx: Tx,
  conversationId: ConversationId,
  first: EntryId | undefined,
  owner: string,
): Promise<string[]> {
  if (first === undefined) return [];
  const query = { conversationId, minEntryId: first, order: "ascending" as const };
  const words: string[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, RAW_ENTRY_BATCH, cursor);
    for (const entry of page.items) {
      const message = UserEntry.is(entry) ? entry.model?.[0] : undefined;
      if (message?.role !== "user") continue;
      const { text, stamp } = parseStamp(userInputText(message.content));
      if (stamp?.speaker === owner) words.push(text);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return words;
}

/** How long a list waits for the turn's answer to be handed to its door, so it comes after it. */
const ANSWER_FIRST_MS = 3_000;

const wait = (ms: number, context: Context): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    context.abortSignal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("Stopped"));
      },
      { once: true },
    );
  });

/** Shows the list when a turn ends, if there is anything new on it. */
const ListHeld = defineTask<{ readonly first?: number }, { phase: "list" }, Record<string, never>>({
  name: "app.list-held-actions",
  version: 1,
  initial: () => ({ phase: "list" }),
  phases: {
    list: async (task, runtime, context) => {
      const { conversationId, registry } = runtime;
      const { pending, delivery } = connectorsOf(registry);
      const before = await runtime.snapshot(HeldActions, context);
      if (before?.items.some((item) => item.conversationId === conversationId && item.replyTo)) {
        const until = runtime.now() + ANSWER_FIRST_MS;
        const waits = () => {
          let left = false;
          return runtime
            .commit(async (tx) => {
              for (const source of pending) {
                const inputs = await source.readPending(tx);
                left ||= inputs.some((input) => input.conversationId === conversationId);
              }
              return undefined;
            }, context)
            .then(() => left);
        };
        while (runtime.now() < until && (await waits())) await wait(50, context);
      }
      const conversation = (await runtime.conversation(conversationId, context))!;
      await runtime.commit(async (tx) => {
        const done = { status: "terminal", outcome: { status: "completed", result: {} } } as const;
        const doc = await tx.doc(HeldActions);
        await prune(tx, doc, runtime.now());
        const words = await ownersWords(
          tx,
          conversationId,
          task.input.first as EntryId | undefined,
          addressSourcesOf(registry).owner,
        );
        // The owner answered with something else: what they had been shown goes. A yes that couldn't be told apart (other
        // messages came after the list), or one to a part of it, leaves the rest, and shows it again.
        const answer = words.at(-1);
        const said = answer !== undefined && readYes(answer) !== undefined;
        if (words.length > 0 && !said) {
          doc.items = doc.items.filter(
            (item) => item.conversationId !== conversationId || item.state !== "listed",
          );
        }
        const fresh = inChat(doc, conversationId, "new", "unseen").length > 0;
        const items = inChat(doc, conversationId, "new", "unseen", "listed");
        if (items.length === 0 || !(fresh || said)) return done;
        const requestId = `list:${doc.next}`;
        doc.next += 1;
        for (const [index, item] of items.entries()) {
          item.state = "listed";
          item.number = index + 1;
        }
        const text = listText(items);
        doc.lists = [
          ...doc.lists.filter((list) => list.conversationId !== conversationId),
          { conversationId, requestId },
        ];
        const replyTo = items.findLast((item) => item.replyTo !== undefined)?.replyTo;
        const destination = replyTo === undefined ? undefined : copy(replyTo);
        const told = destination !== undefined && words.length > 0;
        if (!told) {
          doc.notices = [
            ...doc.notices.filter((notice) => notice.conversationId !== conversationId),
            {
              id: requestId,
              conversationId,
              text:
                items.length === 1
                  ? `Not done yet: ${items[0]!.summary}. Open MiPi on the web to say yes or no.`
                  : `${items.length} actions wait for your yes. Open MiPi on the web to say yes or no.`,
              // Nobody was in the chat: told even while MiPi is open somewhere.
              always: words.length === 0,
            },
          ];
        }
        await conversation.admit(tx, {
          type: "write",
          requestId,
          entry: {
            kind: ACTION_HELD_KIND,
            model: [await systemMessage(tx, text, runtime.now())],
          },
        });
        if (told) await delivery.send(tx, destination, { id: requestId, text }, runtime.now());
        return done;
      }, context);
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});

const systemMessage = async (tx: Tx, text: string, now: number) => ({
  role: "user" as const,
  content: stampInput("system", text, (await tx.doc(AgentSettings)).timeZone, now),
  timestamp: now,
});

// ---- The yes ----

const WHOLE_YES = new Set([
  "yes",
  "yes please",
  "yes do it",
  "yes all",
  "yes to all",
  "yes do all",
]);

/**
 * A plain yes: to everything listed, or to the numbers it names. Undefined for anything else, also a yes with more to
 * it: "yes, but change the title" is no yes to the call as it stands.
 */
export function readYes(text: string): "all" | readonly number[] | undefined {
  const plain = text
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, "")
    .replace(/\s+/g, " ");
  if (WHOLE_YES.has(plain.replace(",", ""))) return "all";
  const numbers = /^yes,? (?:to )?(\d{1,2}(?:(?:, ?| and |, and | & | )\d{1,2})*)$/.exec(
    plain,
  )?.[1];
  return numbers === undefined ? undefined : [...numbers.matchAll(/\d+/g)].map(([n]) => Number(n));
}

/** Whether nothing the model reads came after the chat's last list, so a yes can only be to that. */
async function listIsLast(tx: Tx, doc: HeldState, conversationId: ConversationId) {
  const requestId = doc.lists.find((list) => list.conversationId === conversationId)?.requestId;
  if (requestId === undefined) return false;
  if ((await tx.doc(LiveDoc, conversationId)).run !== undefined) return false;
  const entry = (await tx.submissionByRequest(conversationId, requestId))?.entry;
  if (entry === undefined) return false;
  const newest = await tx.scanEntries(
    { conversationId, minEntryId: entry, order: "ascending" },
    RAW_ENTRY_BATCH,
  );
  return newest.items.every(({ id, model }) => id === entry || model === undefined);
}

/** The listed calls a message of the owner's says yes to; none when it says anything else. */
async function saidYesTo(
  tx: Tx,
  conversationId: ConversationId,
  text: string,
  now: number,
): Promise<string[]> {
  const yes = readYes(text);
  if (yes === undefined) return [];
  const doc = await tx.doc(HeldActions);
  await prune(tx, doc, now);
  const listed = inChat(doc, conversationId, "listed");
  if (listed.length === 0 || !(await listIsLast(tx, doc, conversationId))) return [];
  if (yes === "all") return listed.map(({ id }) => id);
  const picked = listed.filter(({ number }) => number !== undefined && yes.includes(number));
  // A number that isn't on the list: the owner means something else than what is here.
  return picked.length === new Set(yes).size ? picked.map(({ id }) => id) : [];
}

/**
 * Admits a message the owner typed, whichever door it came through. A plain yes to the list just shown also starts the
 * calls, in the same commit; the turn it starts waits for them, and its model reads what came of them
 * (`heldActionsExtension`).
 */
export async function admitOwner(
  conversation: Pick<Conversation, "id" | "admit">,
  tx: Tx,
  draft: Parameters<Conversation["admit"]>[1],
  text: string,
  now: number,
): Promise<SubmissionId> {
  const ids = await saidYesTo(tx, conversation.id, text, now);
  const submissionId = await admitChecked(conversation, tx, draft);
  if (ids.length > 0) await startHeld(tx, conversation.id, ids, submissionId);
  return submissionId;
}

/** Starts the calls `ids` under one yes. */
async function startHeld(
  tx: Tx,
  conversationId: ConversationId,
  ids: readonly string[],
  submissionId?: SubmissionId,
): Promise<void> {
  const doc = await tx.doc(HeldActions);
  const batch: HeldBatch = {
    id: String(doc.next),
    conversationId,
    ...(submissionId === undefined ? {} : { submissionId }),
  };
  doc.next += 1;
  for (const item of doc.items) {
    if (!ids.includes(item.id)) continue;
    item.state = "running";
    item.batch = batch.id;
  }
  // Read only by the turn that waits for it: the chat's earlier ones are over.
  doc.batches = [...doc.batches.filter((one) => one.conversationId !== conversationId), batch];
  await tx.createTask(
    RunHeld,
    { batch: batch.id },
    { ownership: { kind: "conversation" }, conversationId },
  );
}

export const HELD_GONE = "That was already answered, or it no longer waits.";

/** The owner's answer with a button to some of what waits in one chat. Returns why nothing was done, if so. */
export async function answerHeld(
  tx: Tx,
  conversation: Pick<Conversation, "id" | "admit">,
  ids: readonly string[],
  decision: "approve" | "deny",
  now: number,
): Promise<string | undefined> {
  const doc = await tx.doc(HeldActions);
  await prune(tx, doc, now);
  const items = inChat(doc, conversation.id, "listed").filter(({ id }) => ids.includes(id));
  if (items.length === 0 || items.length !== new Set(ids).size) return HELD_GONE;
  switch (decision) {
    case "approve":
      await startHeld(tx, conversation.id, ids);
      return undefined;
    case "deny": {
      const lines = items.map(({ summary }) => `- ${summary}`).join("\n");
      const text = defang(`The owner said no to this, and it wasn't done:\n${lines}`);
      await conversation.admit(tx, {
        type: "write",
        requestId: `denied:${items.map(({ id }) => id).join("-")}`,
        entry: { kind: ACTION_DONE_KIND, model: [await systemMessage(tx, text, now)] },
      });
      doc.items = doc.items.filter(({ id }) => !ids.includes(id));
      return undefined;
    }
    default: {
      const _: never = decision;
      return HELD_GONE;
    }
  }
}

// ---- Running what the owner said yes to ----

/** The result text of a held call, beside its details: a nested call's result has no text for the model. */
const HELD_RESULT = "heldText";

const HELD_CALL = "held-";

/** Whether the running call is one the owner said yes to: the document names its task, which no model can write. */
export async function isHeldRun(api: ToolExecutionApi, context: Context): Promise<boolean> {
  // Only a hint, which saves every other call the look: a model's call could be named so too.
  if (!api.callId.startsWith(HELD_CALL)) return false;
  const doc = await api.snapshot(HeldActions, context);
  return doc?.items.some((item) => item.state === "running" && item.taskId === api.taskId) === true;
}

/** Keeps what a held call answered where the task that runs it can read it. */
export function keepResultText(result: ToolExecutionResult): ToolExecutionResult {
  const text = (result.output ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
  return { ...result, details: { [HELD_RESULT]: clip(text, MAX_RESULT) } };
}

type Ended = { readonly summary: string; readonly failed: boolean; readonly text: string };

export function doneNote(ended: readonly Ended[]): string {
  const lines = ended.map(
    ({ summary, failed, text }) =>
      `- ${failed ? "Failed" : "Done"}: ${defang(summary)}${text === "" ? "" : `\n${text}`}`,
  );
  return `The owner said yes. MiPi ran exactly what was listed:\n${lines.join("\n")}\nTell the owner briefly what came of it, and don't run it again.`;
}

const RunHeld = defineTask<{ readonly batch: string }, { phase: "run" }, Record<string, never>>({
  name: "app.run-held-actions",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: async (task, runtime, context) => {
      const { batch } = task.input;
      const doc = await runtime.snapshot(HeldActions, context);
      const items = (doc?.items ?? []).filter((item) => item.batch === batch).map(copy);
      const ended: Ended[] = [];
      // One after another, in the order of the list.
      for (const item of items) {
        const taskId = await startCall(runtime, item, context);
        await runtime.waitForTask(taskId, context);
        // pi-ledger L29
        const stored = await runtime.snapshot(NestedCallDoc, runtime.taskId, item.id, context);
        const result = stored?.result;
        const details = result?.details as { readonly [HELD_RESULT]?: unknown } | undefined;
        const text = details?.[HELD_RESULT];
        ended.push({
          summary: item.summary,
          failed: result?.isError ?? true,
          text:
            typeof text === "string"
              ? text
              : (result?.diagnostics.map(({ message }) => message).join("\n") ??
                "It ended without a result."),
        });
      }
      await finish(runtime, batch, doneNote(ended), context);
    },
  },
  abort: async (task, runtime, context) => {
    await finish(
      runtime,
      task.input.batch,
      "The owner said yes to what was listed, and then stopped it. It may have been done in full, in part or not at all: check before doing it again.",
      context,
      "aborted",
    );
  },
});

type Runtime = Parameters<NonNullable<(typeof RunHeld)["definition"]["phases"]["run"]>>[1];

/** Starts one stored call as a tool task, or finds the one an earlier attempt started. */
async function startCall(runtime: Runtime, item: HeldAction, context: Context): Promise<TaskId> {
  let id: TaskId | undefined;
  await runtime.commit(async (tx) => {
    // pi-ledger L29: what `executeTool()` does for a tool that calls another, from a task that is no tool.
    const nested = await tx.doc(NestedCallDoc, runtime.taskId, item.id, null);
    if (nested.taskId !== undefined) {
      id = nested.taskId;
      return undefined;
    }
    const callId = `${HELD_CALL}${item.id}`;
    const input: ToolTaskInput = {
      kind: "nested",
      parent: runtime.taskId,
      parentCallId: callId,
      key: item.id,
      call: { type: "toolCall", id: callId, name: item.tool, arguments: item.arguments },
      progress: false,
    };
    const held = (await tx.doc(HeldActions)).items.find((one) => one.id === item.id);
    if (held === undefined) throw new Error("A held action is gone");
    const created = await tx.createTask(ToolTask, input, {
      ownership: { kind: "task", taskId: runtime.taskId },
    });
    nested.kind = "nested";
    nested.taskId = created;
    held.taskId = Number(created);
    id = created;
    return undefined;
  }, context);
  return id!;
}

/** Ends a yes: its calls leave the list, and the model gets `note`. */
async function finish(
  runtime: Runtime,
  batchId: string,
  note: string,
  context: Context,
  status: "completed" | "aborted" = "completed",
): Promise<void> {
  const { conversationId } = runtime;
  const conversation = (await runtime.conversation(conversationId, context))!;
  await runtime.commit(async (tx) => {
    const doc = await tx.doc(HeldActions);
    const batch = doc.batches.find(({ id }) => id === batchId);
    const requestId = `${HELD_ORIGIN.prefix}:${batchId}`;
    const message = await systemMessage(tx, note, runtime.now());
    // What a page or a service answered is outside content here too, and brings its addresses along (MIPI-202).
    await markInputUntrusted(tx, conversationId, requestId);
    await mergeSeen(tx, conversationId, seenIn(note));
    // With a typed yes a turn already waits for this. After a button nobody does: the bot gets a turn to say what came
    // of it and carry on, unless MiPi is paused or the owner stopped it.
    if (batch?.submissionId === undefined && status === "completed" && !(await isPaused(tx))) {
      await admitChecked(conversation, tx, {
        type: "input",
        requestId,
        content: message.content,
        whenBusy: "followUp",
        onAbort: "keep",
      });
    } else {
      await conversation.admit(tx, {
        type: "write",
        requestId,
        entry: { kind: ACTION_DONE_KIND, model: [message] },
      });
    }
    doc.items = doc.items.filter((item) => item.batch !== batchId);
    if (batch !== undefined) batch.note = message.content;
    return status === "completed"
      ? { status: "terminal", outcome: { status: "completed", result: {} } }
      : { status: "terminal", outcome: { status: "aborted" } };
  }, context);
}

/** The longest a turn waits for the calls its yes started: past it the model is told they still run. */
const WAIT_MS = 5 * 60_000;
const STILL_RUNNING =
  "The owner said yes, and MiPi is running what was listed. It isn't finished yet: say so, and don't run it yourself.";

export function heldActionsExtension(): Extension {
  return defineExtension({
    name: "held-actions",
    tasks: [ListHeld, RunHeld],
    hooks: [
      hook(GenerationTask, {
        // The turn a typed yes started: its first request waits for the calls, then reads what came of them. The note is
        // placed in the transcript only after this response, so it is added here until it is there.
        beforeRequest: async ({ messages }, api, context) => {
          const inputs = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.inputs;
          const until = api.now() + WAIT_MS;
          for (;;) {
            const doc = await api.snapshot(HeldActions, context);
            const batch = doc?.batches.find(
              ({ conversationId, submissionId }) =>
                conversationId === api.conversationId &&
                submissionId !== undefined &&
                inputs?.includes(submissionId as SubmissionId) === true,
            );
            if (batch === undefined) return undefined;
            const text = batch.note ?? (api.now() >= until ? STILL_RUNNING : undefined);
            if (text !== undefined) {
              const there = messages.some(
                (message) => message.role === "user" && userInputText(message.content) === text,
              );
              if (there) return undefined;
              const note: Message = { role: "user", content: text, timestamp: api.now() };
              return { messages: [...messages, note] };
            }
            await wait(100, context);
          }
        },
        afterRun: async (run, api, context) => {
          const doc = await api.snapshot(HeldActions, context);
          const waiting = doc?.items.some(
            (item) => item.conversationId === api.conversationId && item.state !== "running",
          );
          return waiting === true
            ? {
                tasks: [
                  hookTask(ListHeld, run.first === undefined ? {} : { first: Number(run.first) }),
                ],
              }
            : undefined;
        },
      }),
    ],
  });
}

// ---- For the doors ----

/** What waits, as the web shows it: only what the owner was shown, or is running. */
export async function readHeld(tx: Tx, now: number): Promise<AgentHeldAction[]> {
  const doc = await tx.doc(HeldActions);
  await prune(tx, doc, now);
  return doc.items.flatMap((item) =>
    item.number === undefined || (item.state !== "listed" && item.state !== "running")
      ? []
      : [
          {
            id: item.id,
            conversationId: item.conversationId,
            number: item.number,
            tool: item.tool,
            summary: item.summary,
            reason: item.reason,
            arguments: JSON.stringify(item.arguments, null, 2),
            expiresAt: item.expiresAt,
            ...(item.state === "running" ? { running: true as const } : {}),
          },
        ],
  );
}

/** Tells the owner about lists they may not have seen: shown in a chat nobody was in, or while MiPi isn't open. */
export async function tellHeld(
  tx: Tx,
  delivery: Pick<Delivery, "tellOwner">,
  watched: boolean,
  now: number,
): Promise<void> {
  const doc = await tx.doc(HeldActions);
  if (doc.notices.length === 0) return;
  for (const { id, conversationId, text, always } of copy(doc.notices)) {
    const waits = inChat(doc, conversationId, "listed").length > 0;
    if (!waits || (watched && !always)) continue;
    await delivery.tellOwner(
      tx,
      { id: `held:${id}`, text, push: { kind: "approval", conversationId } },
      now,
    );
  }
  doc.notices = [];
}
