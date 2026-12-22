import { MAX_BOT_PURPOSE_CHARACTERS, MAX_PROMPT_CHARACTERS } from "../protocol.ts";
import { waitsForApproval } from "./approvals.ts";
import { archiveBot, archivedWith, isArchived } from "./archive.ts";
import { BOT_HOP_LIMIT, BOT_REPLY_KIND, maxBotHop } from "./bot-hops.ts";
import {
  activeAssignmentIds,
  admitBotInput,
  AssignmentChanged,
  inheritedBotReply,
} from "./bot-messages.ts";
import {
  BOT_NAME_MAX,
  COBOT_LIMIT,
  type CobotLookup,
  cobotRefusal,
  createBot,
  createCobot,
  findLiveBot,
  findLiveCobot,
  liveBots,
  liveCobots,
} from "./bots.ts";
import { connectorsOf } from "./connectors.ts";
import { bindChannel, ConversationMeta } from "./conversations.ts";
import { measureToday, proactiveHold } from "./gates.ts";
import {
  ConversationIdle,
  defineDoc,
  type ConversationId,
  InboxDoc,
  LiveDoc,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
} from "./pi/durable.ts";
import { type Context } from "./pi/context.ts";
import { bool, obj, oneOf, opt, str } from "./pi/schema.ts";
import { isProfileName, PICKABLE_PROFILES, type Profiles } from "./profiles.ts";
import { contextTouched, untrustedToolNames } from "./untrusted.ts";
import { mergeOriginEntries, originsToCarry, readOriginEntries } from "./egress-lock.ts";
import { clipForCard, UNTRUSTED_GATE_REASON, untrustedGate } from "./untrusted-gate.ts";
import {
  answerOfCall,
  beginWorkerControl,
  finishWorkerControl,
  replacementOf,
  replacementSkip,
  type WorkerControlRecord,
  type WorkerSkip,
  type WorkerTargetRefusal,
  openAssignments,
  replyWaitingFor,
  unfinishedControl,
  workerTargetRefusal,
} from "./worker-control.ts";

const nameField = str({ minLength: 1, maxLength: BOT_NAME_MAX });
const result = (text: string) => ({ output: [{ type: "text" as const, text }] });

/**
 * The tool's receipt for one call: what it made (`id`) or sent work to (`id`, or `sent` once a cobot made by the same
 * call has its task), and what it archived, so a replay does nothing twice.
 */
type BotToolReceiptState = {
  id?: number;
  archived?: number[];
  sent?: true;
  assignmentId?: string;
  /** What a Stop or Redirect cancelled (MIPI-157), for a replay after its control record was pruned. */
  stopped?: {
    superseded: string[];
    withdrawn: number;
    aborted: boolean;
    dropped?: string[];
    continuing?: string[];
    othersEnded?: number;
    /** Tools it was using when stopped, whose effect may have happened anyway. Known once the abort is done. */
    uncertain?: string[];
  };
  /** Why a Redirect's replacement never started, for the same replay. */
  skipped?: { why: WorkerSkip; reason?: string };
};

const BotToolReceipt = defineDoc<BotToolReceiptState>({
  kind: "app.bot-tool-receipt",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => true,
});

async function requireOwner(tx: Tx, api: ToolExecutionApi): Promise<void> {
  const inputs = await connectorsOf(api.registry).origins.runInputs(tx, api.conversationId);
  if (
    inputs.length === 0 ||
    inputs.some(({ authority }) => authority !== "owner") ||
    (await contextTouched(tx, api.conversationId, untrustedToolNames(api.registry)))
  ) {
    throw new Error("This action requires an owner-only turn with no external tool content.");
  }
}

export const BOT_LIST_CHANGE = "app.bot-list-change";
const BotListChange = defineDoc<{ revision: number }>({
  kind: BOT_LIST_CHANGE,
  version: 1,
  scope: "session",
  initial: () => ({ revision: 0 }),
  checkpointWhen: () => true,
});

async function mainName(tx: Tx, id: ConversationId): Promise<string> {
  const meta = await tx.doc(ConversationMeta, id);
  if (meta.kind !== "main" || meta.name === undefined)
    throw new Error("Only MiPi can use this tool.");
  return meta.name;
}

/** The caller's name, when it is a purpose bot: only one manages its own cobots (COD-233). */
async function purposeBotName(tx: Tx, id: ConversationId): Promise<string> {
  const meta = await tx.doc(ConversationMeta, id);
  if (meta.kind !== "bot" || meta.name === undefined) {
    throw new Error(
      meta.kind === "main"
        ? "MiPi manages cobots with list_bots and archive_bot."
        : "Only a purpose bot can manage its cobots.",
    );
  }
  return meta.name;
}

/** The cobot a lookup found, or a refusal naming why: never the bot itself in its place. */
function foundCobot(lookup: CobotLookup, botName: string, name: string): ConversationId {
  switch (lookup.kind) {
    case "found":
      return lookup.cobot.id;
    case "missing":
      throw new Error(`${botName} has no live cobot named ${name}.`);
    case "ambiguous":
      throw new Error(
        `${botName} has ${lookup.count} live cobots named ${name}. Rename one in the web app first.`,
      );
    default: {
      const _: never = lookup;
      throw new Error(`${botName} has no live cobot named ${name}.`);
    }
  }
}

/** Why a bot or cobot isn't idle, in words the owner can be told. */
async function openWorkReasons(tx: Tx, id: ConversationId): Promise<string[]> {
  const reasons: string[] = [];
  const live = await tx.doc(LiveDoc, id);
  if (live.run !== undefined) {
    let asking = false;
    for (const slot of [...(live.tools ?? []), ...(live.nestedTools ?? [])]) {
      if (slot.taskId !== undefined && (await waitsForApproval(tx, slot.taskId))) asking = true;
    }
    reasons.push(asking ? "waiting for the owner's approval" : "running");
  }
  // MiPi's own notes (`write`) aren't work, and an archive leaves them queued: one that says work was cancelled still
  // reaches the model after a restore.
  if ((await tx.doc(InboxDoc, id)).items.some(({ mode }) => mode !== "write")) {
    reasons.push("work queued");
  }
  const unfinished = await unfinishedControl(tx, id);
  if (unfinished !== undefined) {
    reasons.push(unfinished === "stop" ? "being stopped" : "being redirected to new work");
  }
  // Delivery drops a reply to an archived chat (`deliverBotReplies`). Replies it sent itself are still delivered.
  if (await replyWaitingFor(tx, id)) reasons.push("a reply waiting for it");
  return reasons;
}

/** What an archive tool says when something it would put away isn't idle: who and why, never the work's own words. */
const notIdleText = (busy: readonly string[]): string =>
  `Nothing was archived: this only puts away what is idle, and there is still open work.\n${busy.join("\n")}\nTell the owner what is still open and wait for the answer. Don't stop it yourself to get this through. The owner can let it finish, ask you to stop the work you handed over, or archive from the web app, which stops everything there.`;

/**
 * Archives what `pick` names if it is idle, its live cobots included, once per task: a replay returns without doing it
 * again. Otherwise changes nothing and returns why (MIPI-183). It never cancels work, so "stop" sent here by mistake
 * ends nothing, and an archive is no way around the stop tools' rules (MIPI-182). The check is in the commit that
 * archives, and an archived chat takes no new work. `guard` runs first: the caller and the turn's authority.
 */
async function archiveIdle(
  api: ToolExecutionApi,
  context: Context,
  guard: (tx: Tx) => Promise<void>,
  pick: (tx: Tx) => Promise<ConversationId>,
): Promise<string | undefined> {
  return api.commit(async (tx) => {
    await guard(tx);
    const receipt = await tx.doc(BotToolReceipt, api.taskId);
    if (receipt.archived !== undefined) return undefined;
    const id = await pick(tx);
    const busy: string[] = [];
    for (const target of await archivedWith(tx, id)) {
      const reasons = await openWorkReasons(tx, target);
      if (reasons.length === 0) continue;
      const { kind, name } = await tx.doc(ConversationMeta, target);
      busy.push(`- ${kind === "cobot" ? "cobot " : ""}${name ?? target}: ${reasons.join(", ")}`);
    }
    if (busy.length > 0) return notIdleText(busy);
    const archived = await archiveBot(tx, id, api.now());
    if (archived.length > 0) (await tx.doc(BotListChange)).revision++;
    receipt.archived = archived;
    return undefined;
  }, context);
}

export async function bindBotDoor(
  tx: Tx,
  keys: ReadonlySet<string>,
  key: string,
  id: ConversationId,
): Promise<void> {
  if (!keys.has(key)) {
    const doors = [...keys].sort().join(", ");
    throw new Error(
      `No rebindable door named ${key}.${doors.length === 0 ? "" : ` The doors are: ${doors}.`}`,
    );
  }
  const meta = await tx.doc(ConversationMeta, id);
  if ((meta.kind !== "bot" && meta.kind !== "main") || meta.archivedAt !== undefined) {
    throw new Error("A door can only be bound to a live bot.");
  }
  await bindChannel(tx, key, id);
}

/** What `sendBotWork` did: admitted the work, or found bot work held today by a gate (spend, pause). */
type SentWork =
  | { readonly kind: "sent"; readonly assignmentId?: string }
  | {
      readonly kind: "redirected";
      readonly assignmentId?: string;
      readonly stopped?: BotToolReceiptState["stopped"];
      /** MiPi is paused: the replacement starts once it isn't. */
      readonly waiting: boolean;
      /** The replacement never started (`WorkerControlRecord.skipped`). */
      readonly skipped?: BotToolReceiptState["skipped"];
    }
  | { readonly kind: "held"; readonly gate: string }
  | { readonly kind: "stale" }
  /** The target can't be redirected as asked: nothing was cancelled. */
  | { readonly kind: "refused"; readonly refusal: WorkerTargetRefusal };

type WorkerMessage = {
  name: string;
  text: string;
  mode?: "followUp" | "steer" | "redirect";
  expectedAssignmentId?: string;
};
const messageParameters = obj({
  name: nameField,
  text: str({ minLength: 1, maxLength: MAX_PROMPT_CHARACTERS }),
  mode: opt(
    oneOf(["followUp", "steer", "redirect"], {
      description:
        "Queue new work (default); steer: amend an active assignment at its next turn boundary; redirect: cancel the assignment and start this text as new work in its place; your other work there goes on.",
    }),
  ),
  expectedAssignmentId: opt(
    str({
      minLength: 1,
      maxLength: 128,
      description:
        "Required for steer and redirect, and only for them: the assignment ID to amend or replace.",
    }),
  ),
});

/** The parent-side request id of a tool call that hands another bot work, or stops it (`bot:<parent>:<call>`). */
const workRequestId = (api: ToolExecutionApi) => `bot:${api.conversationId}:${api.callId}`;

/** What a finished control says for the receipt and the result. */
const stoppedOf = (record: WorkerControlRecord): NonNullable<BotToolReceiptState["stopped"]> => ({
  superseded: [...record.superseded],
  withdrawn: record.withdrawn,
  aborted: record.aborts.length > 0,
  ...(record.dropped === undefined ? {} : { dropped: [...record.dropped] }),
  ...(record.continuing === undefined ? {} : { continuing: [...record.continuing] }),
  ...(record.othersEnded === undefined ? {} : { othersEnded: record.othersEnded }),
});

/** A copy of the receipt's record, to read after its commit. */
const copyStopped = (stopped: BotToolReceiptState["stopped"]): BotToolReceiptState["stopped"] =>
  stopped === undefined ? undefined : (JSON.parse(JSON.stringify(stopped)) as typeof stopped);

/** Adds what only the finished control knows to the receipt, in the caller's commit. */
function noteUncertain(
  receipt: BotToolReceiptState,
  record: WorkerControlRecord | undefined,
): void {
  if (receipt.stopped === undefined || record?.uncertain === undefined) return;
  receipt.stopped.uncertain = [...record.uncertain];
}

/** The words for what a Stop or Redirect cancelled. */
function cancelledLabel(stopped: BotToolReceiptState["stopped"]): string {
  if (stopped === undefined) return "";
  const parts = [
    ...(stopped.superseded.length === 0
      ? []
      : [`Cancelled assignment IDs: ${stopped.superseded.join(", ")}.`]),
    ...(stopped.withdrawn === 0
      ? []
      : [
          `Withdrew ${stopped.withdrawn} queued ${stopped.withdrawn === 1 ? "message" : "messages"}.`,
        ]),
    ...(stopped.dropped === undefined
      ? []
      : [`Dropped undelivered answers to: ${stopped.dropped.join(", ")}.`]),
    ...(stopped.othersEnded === undefined
      ? []
      : [
          `The same run was also answering ${stopped.othersEnded} ${stopped.othersEnded === 1 ? "message" : "messages"} from someone else, which ended with it.`,
        ]),
    ...(stopped.uncertain === undefined
      ? []
      : [
          `It was in the middle of using ${stopped.uncertain.join(", ")}: that may have gone through anyway, in full or in part. Tell the owner so in plain words, and don't say it didn't happen.`,
        ]),
    ...(stopped.continuing === undefined
      ? []
      : [
          `Your other work there goes on: ${stopped.continuing.join(", ")}. Leave it running unless the owner asks to stop it.`,
        ]),
  ];
  return parts.length === 0 ? "" : ` ${parts.join(" ")}`;
}

const staleAssignment =
  "The targeted assignment already finished or changed, or no expectedAssignmentId was supplied. Check its reply or send an explicit followUp.";

/** An assignment's own words, as a list quotes them. */
const workWords = (text: string) =>
  text === "" ? "" : `: ${JSON.stringify(clipForCard(text.slice(0, 160)))}`;

/** Why a Stop or Redirect cancelled nothing, and what to ask before trying again. */
function refusalText(refusal: WorkerTargetRefusal, name: string): string {
  if (refusal.kind === "stale") return staleAssignment;
  const list = refusal.assignments
    .map(({ id, state, text, together }) => {
      const others =
        together === undefined ? "" : `, answered together with ${together.join(", ")}`;
      return `- ${id} (${state}${others})${workWords(text)}`;
    })
    .join("\n");
  switch (refusal.kind) {
    case "choose":
      return `Nothing was stopped: ${name} has ${refusal.assignments.length} assignments from you. If the owner already said which one to stop, such as by its subject, call this again with its expectedAssignmentId; no need to ask. Otherwise ask the owner which of these to stop, or all of them, and wait for the answer: all is refused until a new message arrives. Don't pick one yourself. Ones answered together can't be stopped one at a time.\n${list}`;
    case "confirm":
      return `Nothing was stopped: all would cancel ${refusal.assignments.length} assignments ${name} has from you. If the owner asked in so many words to stop everything, call this again with all set to true. If they only said to stop ${name}, or it, that doesn't say which: ask the owner which of these to stop, or all of them, and wait for the answer.\n${list}`;
    case "unlisted":
      return `Nothing was stopped yet: ${name} has ${refusal.assignments.length} assignments from you. If the owner said which one to stop, such as by its subject, call this again with that expectedAssignmentId; no need to ask. If they only said to stop ${name}, or it, that doesn't say which: ask the owner which of these to stop, or all of them, and wait for the answer: all is refused until a new message arrives. Don't pick one yourself, even the running one.\n${list}`;
    case "again":
      return `Nothing more was stopped: you already stopped work of ${name}'s for the owner's last message, and this is what is left. Leave it running and tell the owner what you stopped and what goes on. Ask whether to stop this too, and wait for the answer.\n${list}`;
    case "askAll":
      return `Nothing was stopped: all is refused until a new message arrives, because an earlier call for this message didn't ask for it. Don't call this again now. Tell the owner what ${name} has from you, ask the owner which of these to stop, or all of them, and wait for the answer.\n${list}`;
    case "merged":
      return `Nothing was stopped: ${name} answers several of these together, as the list says, so one of those can't be cancelled alone. Ask the owner whether to stop all of ${name}'s work from you, which is everything listed here, or leave it running, and wait for the answer. Only then use the stop tool with all set to true: it is refused until a new message arrives.\n${list}`;
    default: {
      const _: never = refusal;
      return staleAssignment;
    }
  }
}

/** An ID without a mode that uses it would queue new work beside the assignment it names: refused, never guessed. */
const unusedAssignment =
  'Nothing was sent: expectedAssignmentId only goes with mode "steer" or "redirect". Set the mode to amend or replace that assignment, or leave the ID out to queue new work.';

/** Why a message's mode and target, as the model gave it, don't go together, or undefined. A blank ID is no target. */
function targetRefusal(mode: WorkerMessage["mode"], given: string | undefined) {
  if (mode === "steer" || mode === "redirect") {
    return given === undefined || given.trim() === "" ? staleAssignment : undefined;
  }
  return given === undefined ? undefined : unusedAssignment;
}

const assignmentLabel = (id: string | undefined) =>
  id === undefined ? "" : ` Assignment ID: ${id}.`;

function messageWorkResult(sent: SentWork, name: string, mode: WorkerMessage["mode"]) {
  switch (sent.kind) {
    case "held":
      throw new Error(`Bot work is on hold (${sent.gate}).`);
    case "stale":
      return result(staleAssignment);
    case "refused":
      return result(refusalText(sent.refusal, name));
    case "sent":
      return result(
        `${mode === "steer" ? `Steered ${name}'s work` : `Sent work to ${name}`}. Its reply will follow.${assignmentLabel(sent.assignmentId)}`,
      );
    case "redirected":
      if (sent.skipped !== undefined) {
        return result(
          `Cancelled ${name}'s work, but the new work didn't start: ${skipText(sent.skipped, name)}${cancelledLabel(sent.stopped)} Answers to the cancelled work won't arrive.`,
        );
      }
      return result(
        `Redirected ${name} to the new work.${cancelledLabel(sent.stopped)} Answers to the cancelled work won't arrive. ${
          sent.waiting ? "The new work starts once bot work resumes." : "Its reply will follow."
        }${assignmentLabel(sent.assignmentId)}`,
      );
    default: {
      const _: never = sent;
      throw new Error("Unknown bot work result");
    }
  }
}

/** Why a Redirect's replacement never started. It won't start later either, so sending it again is safe. */
function skipText({ why, reason }: NonNullable<BotToolReceiptState["skipped"]>, name: string) {
  switch (why) {
    case "archived":
      return `${name} was archived first.`;
    case "superseded":
      return "a newer stop or redirect of it came first.";
    case "refused":
      return `${name} couldn't take it (${reason ?? "its queue refused it"}). It won't start later: send it again as new work.`;
    default: {
      const _: never = why;
      return "it was refused.";
    }
  }
}

/** Recheck before asking for approval, after the untrusted gate's egress refusal. */
async function staleTarget(
  tx: Tx,
  target: ConversationId | undefined,
  name: string,
  api: ToolExecutionApi,
  mode: WorkerMessage["mode"],
  assignmentId: string | undefined,
) {
  if (target === undefined) return undefined;
  switch (mode) {
    case "steer":
      return assignmentId === undefined ||
        !(await activeAssignmentIds(tx, target)).includes(assignmentId)
        ? result(staleAssignment)
        : undefined;
    case "redirect": {
      if (assignmentId === undefined) return result(staleAssignment);
      const parent = api.conversationId;
      const askedIn = await answerOfCall(tx, parent, api.callId);
      const refusal = await workerTargetRefusal(
        tx,
        target,
        parent,
        assignmentId,
        askedIn,
        api.now(),
      );
      return refusal === undefined ? undefined : result(refusalText(refusal, name));
    }
    case "followUp":
    case undefined:
      return undefined;
    default: {
      const _: never = mode;
      return undefined;
    }
  }
}

/**
 * The caller's own open work on a worker, a line each, for the list tools (MIPI-182): queued work too, or the running
 * assignment looks like the only one. "active" is what a steer needs. Someone else's work there is never shown.
 */
async function openWorkLines(
  tx: Tx,
  worker: ConversationId,
  caller: ConversationId,
  indent = "  ",
): Promise<string[]> {
  return (await openAssignments(tx, worker, caller)).map(
    ({ id, state, text }) =>
      `${indent}- assignment ${id} (${state === "running" ? "active" : state})${workWords(text)}`,
  );
}

/**
 * Hands `text` to the bot or cobot `to` as work (MIPI-136 widened it from `message_bot`): admitted there with its hop,
 * its answer expected back here as a follow-up (`BOT_REPLY_KIND`), and the egress lock going with it (MIPI-119): the
 * target holds the hosts this chat holds private data from, and with `tainted` counts the text as untrusted when this
 * chat can still see outside content. Once per call (`isSent`); the caller runs the untrusted-turn gate first. Says
 * `held` when a gate (spend, pause) holds bot work today, after recording it.
 */
async function sendBotWork(
  api: ToolExecutionApi,
  context: Context,
  work: {
    readonly to: ConversationId;
    /** The refusal when the target is gone or archived by the time the work is admitted. */
    readonly gone: string;
    readonly text: string;
    readonly mode?: WorkerMessage["mode"];
    readonly expectedAssignmentId?: string | undefined;
    /** The sending bot's name, checked in the admitting commit. */
    readonly sender: (tx: Tx) => Promise<string>;
    readonly isSent: (receipt: BotToolReceiptState) => boolean;
    readonly markSent: (receipt: BotToolReceiptState, to: ConversationId) => void;
    readonly tainted: boolean;
    /** The tool, for the hold's diagnostic. */
    readonly at: string;
  },
): Promise<SentWork> {
  const to = await api.conversation(work.to, context);
  if (to === undefined) throw new Error(work.gone);
  const { origins, diag } = connectorsOf(api.registry);
  // pi-ledger L12: store the target admission, its hop and the pending reply atomically.
  const requestId = workRequestId(api);
  const redirect = work.mode === "redirect";
  const now = api.now();
  await api.commit((tx) => measureToday(tx, now), context);
  // A hold ends the commit without a write; it is recorded and refused after the commit returns.
  const outcome = await api
    .commit(async (tx): Promise<SentWork> => {
      const receipt = await tx.doc(BotToolReceipt, api.taskId);
      const sent = (): SentWork => ({
        kind: "sent",
        ...(receipt.assignmentId === undefined ? {} : { assignmentId: receipt.assignmentId }),
      });
      if (work.isSent(receipt)) return sent();
      if ((await tx.submissionByRequest(to.id, requestId)) !== undefined) {
        work.markSent(receipt, to.id);
        return sent();
      }
      const sender = await work.sender(tx);
      const receiver = await tx.doc(ConversationMeta, to.id);
      if (receiver.name === undefined || (await isArchived(tx, to.id))) throw new Error(work.gone);
      const inputs = await origins.runInputs(tx, api.conversationId);
      const hop = 1 + (await maxBotHop(tx, inputs));
      if (hop > BOT_HOP_LIMIT) throw new Error(`The bot message hop limit is ${BOT_HOP_LIMIT}.`);
      const hold = await proactiveHold(tx, now);
      if (hold !== undefined) return { kind: "held", gate: hold };
      const tainted =
        work.tainted &&
        (await contextTouched(
          tx,
          api.conversationId,
          untrustedToolNames(api.registry),
          api.callId,
        ));
      const assignmentId = work.mode === "steer" ? work.expectedAssignmentId : crypto.randomUUID();
      const input = {
        sender,
        text: work.text,
        hop,
        ownerReply:
          (await origins.replyTo(tx, api.conversationId)) ?? (await inheritedBotReply(tx, inputs)),
        destination: {
          kind: BOT_REPLY_KIND,
          conversationId: api.conversationId,
          name: receiver.name,
          hop,
        },
        // The egress lock goes with the text (MIPI-119): the target holds what this chat holds.
        ...(await originsToCarry(tx, api.conversationId)),
        ...(tainted ? { tainted: true } : {}),
      };
      if (redirect) {
        // MIPI-157: the replacement waits in the control record until the worker's run is aborted.
        const began = await beginWorkerControl(
          tx,
          {
            requestId,
            kind: "redirect",
            parent: api.conversationId,
            worker: to.id,
            expectedAssignmentId: work.expectedAssignmentId,
            askedIn: await answerOfCall(tx, api.conversationId, api.callId),
            replacement: replacementOf(assignmentId!, input),
          },
          now,
        );
        if (began.kind === "nothing") return { kind: "stale" };
        if (began.kind !== "begun") return { kind: "refused", refusal: began };
        receipt.stopped = stoppedOf(began.record);
      } else {
        await admitBotInput(
          tx,
          to,
          {
            requestId,
            ...input,
            mode: work.mode === "steer" ? "steer" : "followUp",
            expectedAssignmentId: work.expectedAssignmentId,
            assignmentId,
          },
          now,
        );
      }
      work.markSent(receipt, to.id);
      if (assignmentId !== undefined) receipt.assignmentId = assignmentId;
      return sent();
    }, context)
    .catch((error: unknown): SentWork => {
      if (error instanceof AssignmentChanged || error instanceof ConversationIdle)
        return { kind: "stale" };
      throw error;
    });
  if (redirect && outcome.kind === "sent") {
    // A replay finishes it too: a restart may have cut the control short after its record was written.
    const record = await finishWorkerControl(api, requestId, context, {
      queue: connectorsOf(api.registry).runQueue,
      now: () => api.now(),
    });
    // Kept on the receipt too: a late replay may find the control's record pruned.
    const { stopped, skipped } = await api.commit(async (tx) => {
      const receipt = await tx.doc(BotToolReceipt, api.taskId);
      noteUncertain(receipt, record);
      const skip = receipt.skipped ?? (await replacementSkip(tx, to.id, requestId, record));
      if (skip !== undefined) receipt.skipped = { ...skip };
      return {
        stopped: copyStopped(receipt.stopped),
        skipped: receipt.skipped === undefined ? undefined : { ...receipt.skipped },
      };
    }, context);
    return {
      kind: "redirected",
      ...(outcome.assignmentId === undefined ? {} : { assignmentId: outcome.assignmentId }),
      ...(stopped === undefined ? {} : { stopped }),
      waiting: record !== undefined && record.phase !== "done",
      ...(skipped === undefined ? {} : { skipped }),
    };
  }
  if (outcome.kind !== "held") return outcome;
  const held = outcome.gate;
  diag.emit({
    level: "info",
    source: "gate",
    kind: "gate.held",
    outcome: "held",
    summary: `A bot message is held by the ${held} gate`,
    convId: api.conversationId,
    detail: { gate: held, at: work.at },
  });
  return outcome;
}

/**
 * After a Stop that found nothing to stop (MIPI-183): on staging, a second "make it stop" then archived the idle worker,
 * as the nearest thing left to do.
 */
const idleAfterStop = (name: string) =>
  `That settles a request to stop, also when the owner asks again: tell the owner ${name} has nothing of yours to stop and stays available. Don't archive it for this: only when the owner asks to archive or remove it.`;

/**
 * Stops one assignment this chat handed a worker, or `all` of them (MIPI-157), and leaves the worker live: running work
 * is aborted, queued work withdrawn, and an answer not yet delivered dropped (`worker-control.ts`). With several and none
 * named it stops nothing and says to ask; one of several, or `all` of them, stops nothing either until a stop tool gave
 * the caller their list in an earlier answer, and a second Stop there waits for a new message, as does `all` after a
 * call that was refused without it (MIPI-182). Core can't
 * judge the owner's words, so the list says when to ask. Never gated: a Stop sends nothing anywhere, and a gate would
 * refuse it on a turn with a bot's reply, when a runaway worker most needs one. Once per call: a replay finishes the
 * same control and never begins another.
 */
async function stopWorkerRun(
  api: ToolExecutionApi,
  context: Context,
  name: string,
  /** The worker, checked in the commit that begins the Stop: the caller's kind first, then the lookup. */
  target: (tx: Tx) => Promise<ConversationId>,
  /** As the model gave it: blank is a target no assignment matches, never "no target" (PR 3 review). */
  { expectedAssignmentId, all }: { expectedAssignmentId?: string; all?: boolean },
  next: string,
) {
  const expected = expectedAssignmentId?.trim();
  if (expected === "") return result(staleAssignment);
  if (expected !== undefined && all === true) {
    return result("Nothing was stopped: give expectedAssignmentId or all, not both.");
  }
  const requestId = workRequestId(api);
  const began = await api.commit(async (tx) => {
    const receipt = await tx.doc(BotToolReceipt, api.taskId);
    if (receipt.id !== undefined) return "begun" as const;
    const worker = await target(tx);
    if (worker === api.conversationId) throw new Error("A bot can't stop its own work this way.");
    const outcome = await beginWorkerControl(
      tx,
      {
        requestId,
        kind: "stop",
        parent: api.conversationId,
        worker,
        expectedAssignmentId: expected,
        all,
        askedIn: await answerOfCall(tx, api.conversationId, api.callId),
      },
      api.now(),
    );
    if (outcome.kind === "nothing") {
      // On the receipt all the same: a replay never stops work sent after this.
      receipt.id = worker;
      return "begun" as const;
    }
    if (outcome.kind !== "begun") return outcome;
    receipt.id = worker;
    receipt.stopped = stoppedOf(outcome.record);
    return "begun" as const;
  }, context);
  if (began !== "begun") return result(refusalText(began, name));
  const record = await finishWorkerControl(api, requestId, context, {
    queue: connectorsOf(api.registry).runQueue,
    now: () => api.now(),
  });
  const stopped = await api.commit(async (tx) => {
    const receipt = await tx.doc(BotToolReceipt, api.taskId);
    noteUncertain(receipt, record);
    return copyStopped(receipt.stopped);
  }, context);
  if (stopped === undefined || (!stopped.aborted && stopped.superseded.length === 0)) {
    return result(
      stopped?.dropped === undefined
        ? `${name} had no work from you running, queued or waiting to be delivered, so there was nothing to stop. ${idleAfterStop(name)}`
        : `That work had already finished, so there was nothing of it to stop.${cancelledLabel(stopped)} ${stopped.continuing === undefined ? idleAfterStop(name) : `${name} stays available.`}`,
    );
  }
  return result(
    `Stopped ${name}'s work from you.${cancelledLabel(stopped)} Answers to it won't arrive. ${name} stays available: ${next}`,
  );
}

const stopTarget = opt(
  str({
    minLength: 1,
    maxLength: 128,
    description:
      "The one assignment to stop, running or queued. Your other work there goes on. If it already finished and answered, nothing is stopped.",
  }),
);
const stopAll = opt(
  bool({
    description:
      'Stop everything you handed it. Only when the owner asked for everything to stop, never for just "stop" and its name. Not together with expectedAssignmentId.',
  }),
);
/** What both stop tools say about their target. */
const STOP_TARGETING =
  "With one assignment there, that one stops. With several, the first call stops nothing and gives you the list, with when to ask the owner; then stop one with expectedAssignmentId. When the owner asked for everything to stop, set all from the first call: after a call without it, all waits for the owner's next message. After a stop, a second one of the same worker waits for the owner's next message.";

/** The caller's name, when it is MiPi or a live purpose bot: only one of those makes and messages cobots (MIPI-136). */
async function cobotParentName(tx: Tx, id: ConversationId): Promise<string> {
  const meta = await tx.doc(ConversationMeta, id);
  if (meta.kind === "cobot") throw new Error("A cobot can't make or message cobots of its own.");
  if ((meta.kind !== "main" && meta.kind !== "bot") || meta.name === undefined) {
    throw new Error("Only MiPi or a purpose bot can make or message cobots.");
  }
  if (await isArchived(tx, id)) throw new Error(`${meta.name} is archived.`);
  return meta.name;
}

/** The cobot tools' card line (MIPI-120): what a page would be asking for, in full. */
const cobotSummary = (args: Readonly<Record<string, unknown>>, verb: string): string =>
  `${verb} ${clipForCard(String(args["name"] ?? ""))}: ${JSON.stringify(clipForCard(String(args["text"] ?? args["task"] ?? args["purpose"] ?? "")))}`;

/** A steer or redirect also names the assignment the owner is being asked to amend or replace. */
const messageSummary = (args: Readonly<Record<string, unknown>>, to: "bot" | "cobot"): string => {
  const whom = to === "cobot" ? " the cobot" : "";
  const assignment = clipForCard(String(args["expectedAssignmentId"] ?? "").trim());
  switch (args["mode"]) {
    case "steer":
      return `${cobotSummary(args, `Steer${whom}`)} (assignment ${assignment})`;
    case "redirect":
      return `${cobotSummary(args, `Redirect${whom}`)} (replacing assignment ${assignment})`;
    default:
      return cobotSummary(args, `Message${whom}`);
  }
};

export function botTools(profiles: () => Profiles): readonly ToolRegistration[] {
  return [
    {
      name: "create_bot",
      description:
        "Create a purpose bot on the default or empty profile during an owner-only turn.",
      parameters: obj({
        name: nameField,
        purpose: str({ minLength: 1, maxLength: MAX_BOT_PURPOSE_CHARACTERS }),
        profile: str({ description: PICKABLE_PROFILES.join(" or ") }),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const { name, purpose, profile } = args as {
          name: string;
          purpose: string;
          profile: string;
        };
        if (purpose.trim().length === 0) throw new Error("A bot needs a purpose.");
        if (!isProfileName(profile) || !PICKABLE_PROFILES.includes(profile)) {
          throw new Error(
            `${profile} can't be a bot's profile: pick one of ${PICKABLE_PROFILES.join(", ")}.`,
          );
        }
        return api.commit(async (tx) => {
          const sender = await mainName(tx, api.conversationId);
          await requireOwner(tx, api);
          const receipt = await tx.doc(BotToolReceipt, api.taskId);
          if (receipt.id === undefined) {
            receipt.id = await createBot(
              tx,
              { kind: "bot", name, purpose, profile, createdBy: `bot:${sender}` },
              profiles(),
            );
            (await tx.doc(BotListChange)).revision++;
          }
          return result(`Created ${name} (conversation ${receipt.id}).`);
        }, context);
      },
    },
    {
      name: "bind_door",
      description:
        "Bind an owner-configurable door such as relay:pidu to a live bot during an owner-only turn. Name MiPi to bind the door back to MiPi.",
      parameters: obj({ name: nameField, channel: str({ minLength: 1, maxLength: 128 }) }),
      replay: "safe",
      execute: async (args, api, context) => {
        const { name, channel } = args as { name: string; channel: string };
        return api.commit(async (tx) => {
          await mainName(tx, api.conversationId);
          await requireOwner(tx, api);
          const receipt = await tx.doc(BotToolReceipt, api.taskId);
          if (receipt.id === undefined) {
            const target = await findLiveBot(tx, name);
            if (target === undefined) throw new Error(`There is no live bot named ${name}.`);
            await bindBotDoor(tx, connectorsOf(api.registry).rebindableKeys, channel, target.id);
            receipt.id = target.id;
          }
          return result(`Bound ${channel} to ${name}.`);
        }, context);
      },
    },
    {
      name: "list_bots",
      description:
        "List active bots with their names and purposes, each with its active cobots indented under it. Under each are the assignments you gave it that are still open, active (running, so it can be steered) or queued.",
      parameters: obj({}),
      replay: "safe",
      execute: async (_args, api, context) =>
        api.commit(async (tx) => {
          await mainName(tx, api.conversationId);
          const cobots = await liveCobots(tx);
          const lines: string[] = [];
          for (const { id, name, purpose } of await liveBots(tx)) {
            lines.push(purpose === undefined ? name : `${name} — ${purpose}`);
            lines.push(...(await openWorkLines(tx, id, api.conversationId)));
            for (const cobot of cobots.filter(({ bot }) => bot === id)) {
              lines.push(`  cobot: ${cobot.name}`);
              lines.push(...(await openWorkLines(tx, cobot.id, api.conversationId, "    ")));
            }
          }
          return result(lines.join("\n"));
        }, context),
    },
    {
      name: "message_bot",
      description:
        "Send work to a purpose bot, or use an assignment's ID to steer it while it runs, or to redirect it. Its answer will arrive later as a follow-up. While outside content this chat read, such as a web page, is still in its context (until the chat is reset), the owner is asked to confirm first.",
      parameters: messageParameters,
      replay: "safe",
      // MIPI-120: a turn that read outside content asks before handing work on, so a
      // page can't pass its instructions to another bot, which would carry them out in a conversation of its own.
      approval: {
        kind: "self",
        describe: (args) => ({
          summary: messageSummary(args, "bot"),
          reason: UNTRUSTED_GATE_REASON,
        }),
      },
      execute: async (args, api, context) => {
        const { name, text, mode, expectedAssignmentId } = args as WorkerMessage;
        const targetAssignment = expectedAssignmentId?.trim() || undefined;
        if (text.trim().length === 0) throw new Error("A bot message needs text.");
        const refused = targetRefusal(mode, expectedAssignmentId);
        if (refused !== undefined) return result(refused);
        const sent = await api.commit(
          async (tx) => (await tx.doc(BotToolReceipt, api.taskId)).id !== undefined,
          context,
        );
        // The bot to send to, refused when there is none or it is this one.
        const resolveTarget = async () => {
          const found = await api.commit(async (tx) => {
            await mainName(tx, api.conversationId);
            const receipt = await tx.doc(BotToolReceipt, api.taskId);
            return receipt.id ?? (await findLiveBot(tx, name))?.id;
          }, context);
          if (found === undefined) throw new Error(`There is no live bot named ${name}.`);
          if (found === api.conversationId) throw new Error("MiPi cannot message itself.");
          return found;
        };
        // A replay of a message already sent goes on to its receipt without asking again. A fresh call is checked
        // before it asks, so the owner never approves one that can only fail; a wake reads the answer first.
        // A fresh call that went straight through uses the target it just checked; an approved one, or a replay, looks
        // it up again, since the bot may have gone while the card waited (MIPI-120 review).
        const checked = !sent && api.wake === undefined ? await resolveTarget() : undefined;
        if (!sent) {
          const gate = await untrustedGate(api, context, {
            external: "allow",
            arguments: args,
            stopBeforeAsking: (tx) =>
              staleTarget(
                tx,
                checked as ConversationId | undefined,
                name,
                api,
                mode,
                targetAssignment,
              ),
            summary: async () =>
              mode === "steer" || mode === "redirect"
                ? messageSummary(
                    { name, text, mode, expectedAssignmentId: targetAssignment },
                    "bot",
                  )
                : undefined,
            baseSummary: () =>
              messageSummary({ name, text, mode, expectedAssignmentId: targetAssignment }, "bot"),
          });
          if (gate.kind === "return") return gate.value;
        }
        const target = checked ?? (await resolveTarget());
        const sentNow = await sendBotWork(api, context, {
          to: target as ConversationId,
          gone: `The bot ${name} is no longer active.`,
          text,
          mode,
          expectedAssignmentId: targetAssignment,
          sender: (tx) => mainName(tx, api.conversationId),
          isSent: (receipt) => receipt.id !== undefined,
          markSent: (receipt, id) => {
            receipt.id = id;
          },
          // As before MIPI-136: the owner approved this exact text when the chat could see a page.
          tainted: false,
          at: "message_bot",
        });
        return messageWorkResult(sentNow, name, mode);
      },
    },
    {
      name: "stop_bot_run",
      description: `Stop work you handed a purpose bot, running or queued, without archiving it. The answer to it won't arrive, and the bot stays available for new work. ${STOP_TARGETING}`,
      parameters: obj({ name: nameField, expectedAssignmentId: stopTarget, all: stopAll }),
      replay: "safe",
      execute: async (args, api, context) => {
        const { name, ...which } = args as {
          name: string;
          expectedAssignmentId?: string;
          all?: boolean;
        };
        return stopWorkerRun(
          api,
          context,
          name,
          async (tx) => {
            await mainName(tx, api.conversationId);
            const bot = await findLiveBot(tx, name);
            if (bot === undefined) throw new Error(`There is no live bot named ${name}.`);
            return bot.id;
          },
          which,
          "send it new work with message_bot.",
        );
      },
    },
    {
      name: "archive_bot",
      description:
        "Put away an idle purpose bot, with its cobots, only when the owner asks to archive or remove it, during an owner-only turn. With cobot, archive only that cobot of the named bot (MiPi's included). It never stops work: while any is open there, it changes nothing and says why. Never use it for a request to stop, not even when the bot is idle or the owner asks again: that is stop_bot_run, or stop_cobot_run for a cobot. The owner can restore either later.",
      parameters: obj({
        name: nameField,
        cobot: opt(
          str({
            minLength: 1,
            maxLength: BOT_NAME_MAX,
            description: "The cobot's name, as list_bots shows it, to archive only that cobot",
          }),
        ),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const { name, cobot } = args as { name: string; cobot?: string };
        const refused = await archiveIdle(
          api,
          context,
          async (tx) => {
            await mainName(tx, api.conversationId);
            await requireOwner(tx, api);
          },
          async (tx) => {
            const bot = await findLiveBot(tx, name);
            if (bot === undefined) throw new Error(`There is no live bot named ${name}.`);
            if (cobot === undefined) {
              // It is running this very turn: said as it is, not as work to wait for.
              if (bot.id === api.conversationId) throw new Error("MiPi can't be archived.");
              return bot.id;
            }
            return foundCobot(await findLiveCobot(tx, bot.id, cobot), bot.name, cobot);
          },
        );
        if (refused !== undefined) return result(refused);
        return result(
          cobot === undefined ? `Archived ${name}.` : `Archived ${name}'s cobot ${cobot}.`,
        );
      },
    },
    {
      name: "create_cobot",
      description:
        "Make a cobot: a worker of your own with a name, a purpose (its fixed instructions) and a profile (" +
        PICKABLE_PROFILES.join(" or ") +
        `). It works for you, with your vault access, until you archive it. Give it a task to start it now; its answer arrives later as a follow-up. At most ${COBOT_LIMIT} live cobots, each with its own name. While outside content this chat read, such as a web page, is still in its context, the owner is asked to confirm first.`,
      parameters: obj({
        name: nameField,
        purpose: str({ minLength: 1, maxLength: MAX_BOT_PURPOSE_CHARACTERS }),
        profile: str({ description: PICKABLE_PROFILES.join(" or ") }),
        task: opt(
          str({
            minLength: 1,
            maxLength: MAX_PROMPT_CHARACTERS,
            description: "Work to hand the cobot as soon as it is made",
          }),
        ),
      }),
      replay: "safe",
      // MIPI-136: no owner-only turn (a reminder run may make one), but a turn that read outside content asks first,
      // as `message_bot` does (MIPI-120): a page can't make a worker that holds this bot's vault access.
      approval: {
        kind: "self",
        describe: (args) => ({
          summary: cobotSummary(args, "Make the cobot"),
          reason: UNTRUSTED_GATE_REASON,
        }),
      },
      execute: async (args, api, context) => {
        const { name, purpose, profile, task } = args as {
          name: string;
          purpose: string;
          profile: string;
          task?: string;
        };
        if (purpose.trim().length === 0) throw new Error("A cobot needs a purpose.");
        if (task !== undefined && task.trim().length === 0)
          throw new Error("A cobot's task needs text.");
        if (!isProfileName(profile) || !PICKABLE_PROFILES.includes(profile)) {
          throw new Error(
            `${profile} can't be a cobot's profile: pick one of ${PICKABLE_PROFILES.join(", ")}.`,
          );
        }
        const made = await api.commit(
          async (tx) => (await tx.doc(BotToolReceipt, api.taskId)).id as ConversationId | undefined,
          context,
        );
        // A task goes on as bot work, one hop further: past the limit, refuse before any cobot is made (MIPI-136 review).
        const hopRefusal = async (tx: Tx): Promise<void> => {
          if (task === undefined) return;
          const inputs = await connectorsOf(api.registry).origins.runInputs(tx, api.conversationId);
          if (1 + (await maxBotHop(tx, inputs)) > BOT_HOP_LIMIT)
            throw new Error(`The bot message hop limit is ${BOT_HOP_LIMIT}.`);
        };
        if (made === undefined) {
          // A fresh call is checked before it asks, so the owner never approves one that can only fail.
          if (api.wake === undefined) {
            await api.commit(async (tx) => {
              const checked = await cobotRefusal(tx, api.conversationId, name);
              if (checked.kind === "refused") throw new Error(checked.reason);
              await hopRefusal(tx);
            }, context);
          }
          const gate = await untrustedGate(api, context, {
            external: "allow",
            arguments: args,
            baseSummary: () => cobotSummary({ name, text: task ?? purpose }, "Make the cobot"),
          });
          if (gate.kind === "return") return gate.value;
        }
        const id =
          made ??
          (await api.commit(async (tx) => {
            const receipt = await tx.doc(BotToolReceipt, api.taskId);
            if (receipt.id === undefined) {
              // Again here: an approved call made no pre-check, and the turn may have moved on while the card waited.
              await hopRefusal(tx);
              receipt.id = await createCobot(
                tx,
                api.conversationId,
                { name, purpose, profile },
                profiles(),
              );
              (await tx.doc(BotListChange)).revision++;
            }
            return receipt.id as ConversationId;
          }, context));
        // The egress lock goes with it before it ever runs (MIPI-119), task or not: its purpose may carry private data,
        // and a task held by a gate or refused later must not leave it without the hosts. A commit of its own, since the
        // one that made it has written; a replay merges again, which changes nothing.
        await api.commit(
          async (tx) => mergeOriginEntries(tx, id, await readOriginEntries(tx, api.conversationId)),
          context,
        );
        if (task === undefined) {
          return result(`Made the cobot ${name}. Send it work with message_cobot.`);
        }
        const sent = await sendBotWork(api, context, {
          to: id,
          gone: `The cobot ${name} is no longer active.`,
          text: task,
          sender: (tx) => cobotParentName(tx, api.conversationId),
          isSent: (receipt) => receipt.sent === true,
          markSent: (receipt) => {
            receipt.sent = true;
          },
          tainted: true,
          at: "create_cobot",
        });
        switch (sent.kind) {
          case "held":
            return result(
              `Made the cobot ${name}, but its task wasn't sent: bot work is on hold (${sent.gate}). Send it later with message_cobot.`,
            );
          case "sent":
            return result(
              `Made the cobot ${name} and sent it the task. Its reply will follow.${assignmentLabel(sent.assignmentId)}`,
            );
          case "stale":
          case "refused":
          case "redirected":
            throw new Error("A new cobot's task is never a steer or a redirect.");
          default: {
            const _: never = sent;
            throw new Error("Unknown bot work result");
          }
        }
      },
    },
    {
      name: "message_cobot",
      description:
        "Send work to one of your live cobots by name, or use an assignment's ID to steer it while it runs, or to redirect it. Its answer will arrive later as a follow-up. While outside content this chat read, such as a web page, is still in its context, the owner is asked to confirm first.",
      parameters: messageParameters,
      replay: "safe",
      approval: {
        kind: "self",
        describe: (args) => ({
          summary: messageSummary(args, "cobot"),
          reason: UNTRUSTED_GATE_REASON,
        }),
      },
      execute: async (args, api, context) => {
        const { name, text, mode, expectedAssignmentId } = args as WorkerMessage;
        const targetAssignment = expectedAssignmentId?.trim() || undefined;
        if (text.trim().length === 0) throw new Error("A cobot message needs text.");
        const refused = targetRefusal(mode, expectedAssignmentId);
        if (refused !== undefined) return result(refused);
        const sent = await api.commit(
          async (tx) => (await tx.doc(BotToolReceipt, api.taskId)).id !== undefined,
          context,
        );
        // The caller's own live cobot of that name: never another bot's, never a side chat.
        const resolveTarget = async () =>
          api.commit(async (tx) => {
            const parentName = await cobotParentName(tx, api.conversationId);
            const receipt = await tx.doc(BotToolReceipt, api.taskId);
            if (receipt.id !== undefined) return receipt.id as ConversationId;
            return foundCobot(await findLiveCobot(tx, api.conversationId, name), parentName, name);
          }, context);
        const checked = !sent && api.wake === undefined ? await resolveTarget() : undefined;
        if (!sent) {
          const gate = await untrustedGate(api, context, {
            external: "allow",
            arguments: args,
            stopBeforeAsking: (tx) => staleTarget(tx, checked, name, api, mode, targetAssignment),
            summary: async () =>
              mode === "steer" || mode === "redirect"
                ? messageSummary(
                    { name, text, mode, expectedAssignmentId: targetAssignment },
                    "cobot",
                  )
                : undefined,
            baseSummary: () =>
              messageSummary({ name, text, mode, expectedAssignmentId: targetAssignment }, "cobot"),
          });
          if (gate.kind === "return") return gate.value;
        }
        const target = checked ?? (await resolveTarget());
        const sentNow = await sendBotWork(api, context, {
          to: target,
          gone: `The cobot ${name} is no longer active.`,
          text,
          mode,
          expectedAssignmentId: targetAssignment,
          sender: (tx) => cobotParentName(tx, api.conversationId),
          isSent: (receipt) => receipt.id !== undefined,
          markSent: (receipt, id) => {
            receipt.id = id;
          },
          tainted: true,
          at: "message_cobot",
        });
        return messageWorkResult(sentNow, name, mode);
      },
    },
    {
      name: "stop_cobot_run",
      description: `Stop work you handed one of your live cobots, running or queued, without archiving it. The answer to it won't arrive, and the cobot keeps its history for new work. ${STOP_TARGETING}`,
      parameters: obj({ name: nameField, expectedAssignmentId: stopTarget, all: stopAll }),
      replay: "safe",
      execute: async (args, api, context) => {
        const { name, ...which } = args as {
          name: string;
          expectedAssignmentId?: string;
          all?: boolean;
        };
        return stopWorkerRun(
          api,
          context,
          name,
          async (tx) => {
            const parentName = await cobotParentName(tx, api.conversationId);
            return foundCobot(await findLiveCobot(tx, api.conversationId, name), parentName, name);
          },
          which,
          "send it new work with message_cobot.",
        );
      },
    },
    {
      name: "list_cobots",
      description:
        "For a purpose bot: list the cobots you made that are still active, by name. Under each are the assignments you gave it that are still open, active (running, so it can be steered) or queued.",
      parameters: obj({}),
      replay: "safe",
      execute: async (_args, api, context) =>
        api.commit(async (tx) => {
          await purposeBotName(tx, api.conversationId);
          const cobots = await liveCobots(tx, api.conversationId);
          const lines: string[] = [];
          for (const { id, name } of cobots) {
            lines.push(name, ...(await openWorkLines(tx, id, api.conversationId)));
          }
          return result(lines.length === 0 ? "No active cobots." : lines.join("\n"));
        }, context),
    },
    {
      name: "archive_cobot",
      description:
        "For a purpose bot: put away one of the cobots you made while it is idle, only when the owner asks to archive or remove it, during an owner-only turn. It never stops work: while any is open there, it changes nothing and says why. Never use it for a request to stop, not even when the cobot is idle or the owner asks again: that is stop_cobot_run. The owner can restore it later.",
      parameters: obj({ name: nameField }),
      replay: "safe",
      execute: async (args, api, context) => {
        const { name } = args as { name: string };
        let botName = "";
        const refused = await archiveIdle(
          api,
          context,
          async (tx) => {
            botName = await purposeBotName(tx, api.conversationId);
            await requireOwner(tx, api);
          },
          async (tx) =>
            foundCobot(await findLiveCobot(tx, api.conversationId, name), botName, name),
        );
        return result(refused ?? `Archived the cobot ${name}.`);
      },
    },
  ];
}
