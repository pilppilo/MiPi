import { MAX_BOT_PURPOSE_CHARACTERS, MAX_PROMPT_CHARACTERS } from "../protocol.ts";
import { archiveBot, isArchived } from "./archive.ts";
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
  abortConversation,
  ConversationIdle,
  defineDoc,
  type ConversationId,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
} from "./pi/durable.ts";
import { type Context } from "./pi/context.ts";
import { obj, oneOf, opt, str } from "./pi/schema.ts";
import { isProfileName, PICKABLE_PROFILES, type Profiles } from "./profiles.ts";
import { contextTouched, untrustedToolNames } from "./untrusted.ts";
import { mergeOriginEntries, originsToCarry, readOriginEntries } from "./egress-lock.ts";
import { clipForCard, UNTRUSTED_GATE_REASON, untrustedGate } from "./untrusted-gate.ts";

const nameField = str({ minLength: 1, maxLength: BOT_NAME_MAX });
const result = (text: string) => ({ output: [{ type: "text" as const, text }] });

/**
 * The tool's receipt for one call: what it made (`id`) or sent work to (`id`, or `sent` once a cobot made by the same
 * call has its task), and what it archived, so a replay does nothing twice.
 */
type BotToolReceiptState = {
  id?: number;
  archived?: number[];
  at?: number;
  sent?: true;
  assignmentId?: string;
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
        ? "MiPi manages cobots with list_bots and stop_bot."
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

/**
 * Archives what `pick` names, once per task (a replay returns what the first run archived), then stops what each
 * archived conversation was doing. `guard` runs first in the commit: the caller and the turn's authority.
 */
async function archiveAndStop(
  api: ToolExecutionApi,
  context: Context,
  guard: (tx: Tx) => Promise<void>,
  pick: (tx: Tx) => Promise<ConversationId>,
): Promise<void> {
  const { archived, at } = await api.commit(async (tx) => {
    await guard(tx);
    const receipt = await tx.doc(BotToolReceipt, api.taskId);
    if (receipt.archived !== undefined) return { archived: [...receipt.archived], at: receipt.at };
    const id = await pick(tx);
    const at = api.now();
    const archived = await archiveBot(tx, id, at);
    if (archived.length > 0) (await tx.doc(BotListChange)).revision++;
    receipt.archived = archived;
    receipt.at = at;
    return { archived, at };
  }, context);
  for (const id of archived as ConversationId[]) {
    const meta = await api.snapshot(ConversationMeta, id, context);
    if (meta?.archivedAt !== at) continue;
    const conversation = await api.conversation(id, context);
    if (conversation !== undefined) await abortConversation(conversation, context);
  }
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
  | { readonly kind: "held"; readonly gate: string }
  | { readonly kind: "stale" };

type WorkerMessage = {
  name: string;
  text: string;
  mode?: "followUp" | "steer";
  expectedAssignmentId?: string;
};
const messageParameters = obj({
  name: nameField,
  text: str({ minLength: 1, maxLength: MAX_PROMPT_CHARACTERS }),
  mode: opt(
    oneOf(["followUp", "steer"], {
      description:
        "Queue new work (default), or amend an active assignment at the next turn boundary.",
    }),
  ),
  expectedAssignmentId: opt(
    str({
      minLength: 1,
      maxLength: 128,
      description: "Required for steer, and only for steer: the active assignment ID to amend.",
    }),
  ),
});

const staleAssignment =
  "The targeted assignment already finished or changed, or no expectedAssignmentId was supplied. Check its reply or send an explicit followUp.";

/** An ID without `mode: "steer"` would queue new work beside the assignment it names: refused, never guessed. */
const unusedAssignment =
  'Nothing was sent: expectedAssignmentId only goes with mode "steer". Set mode to "steer" to amend that assignment, or leave the ID out to queue new work.';

const assignmentLabel = (id: string | undefined) =>
  id === undefined ? "" : ` Assignment ID: ${id}.`;

function messageWorkResult(sent: SentWork, name: string) {
  switch (sent.kind) {
    case "held":
      throw new Error(`Bot work is on hold (${sent.gate}).`);
    case "stale":
      return result(staleAssignment);
    case "sent":
      return result(
        `Sent work to ${name}. Its reply will follow.${assignmentLabel(sent.assignmentId)}`,
      );
    default: {
      const _: never = sent;
      throw new Error("Unknown bot work result");
    }
  }
}

/** Recheck before asking for approval, after the untrusted gate's egress refusal. */
async function staleSteer(
  tx: Tx,
  target: ConversationId | undefined,
  mode: WorkerMessage["mode"],
  assignmentId: string | undefined,
) {
  if (
    mode === "steer" &&
    target !== undefined &&
    (assignmentId === undefined || !(await activeAssignmentIds(tx, target)).includes(assignmentId))
  ) {
    return result(staleAssignment);
  }
  return undefined;
}

async function activeLabel(tx: Tx, id: ConversationId): Promise<string> {
  const assignments = await activeAssignmentIds(tx, id);
  return assignments.length === 0 ? "" : ` (active assignment IDs: ${assignments.join(", ")})`;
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
  const requestId = `bot:${api.conversationId}:${api.callId}`;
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
      await admitBotInput(
        tx,
        to,
        {
          requestId,
          sender,
          text: work.text,
          mode: work.mode,
          expectedAssignmentId: work.expectedAssignmentId,
          assignmentId,
          hop,
          ownerReply:
            (await origins.replyTo(tx, api.conversationId)) ??
            (await inheritedBotReply(tx, inputs)),
          destination: {
            kind: BOT_REPLY_KIND,
            conversationId: api.conversationId,
            name: receiver.name,
            hop,
          },
          // The egress lock goes with the text (MIPI-119): the target holds what this chat holds.
          ...(await originsToCarry(tx, api.conversationId)),
          ...(tainted ? { tainted: true } : {}),
        },
        now,
      );
      work.markSent(receipt, to.id);
      if (assignmentId !== undefined) receipt.assignmentId = assignmentId;
      return sent();
    }, context)
    .catch((error: unknown): SentWork => {
      if (error instanceof AssignmentChanged || error instanceof ConversationIdle)
        return { kind: "stale" };
      throw error;
    });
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

/** A steer also names the assignment the owner is being asked to amend. */
const messageSummary = (args: Readonly<Record<string, unknown>>, verb: string): string =>
  args["mode"] === "steer"
    ? `${cobotSummary(args, "Steer")} (assignment ${clipForCard(String(args["expectedAssignmentId"] ?? "").trim())})`
    : cobotSummary(args, verb);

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
        "List active bots with their names, purposes and running assignment IDs, each with its active cobots indented under it.",
      parameters: obj({}),
      replay: "safe",
      execute: async (_args, api, context) =>
        api.commit(async (tx) => {
          await mainName(tx, api.conversationId);
          const cobots = await liveCobots(tx);
          const lines: string[] = [];
          for (const { id, name, purpose } of await liveBots(tx)) {
            lines.push(
              (purpose === undefined ? name : `${name} — ${purpose}`) + (await activeLabel(tx, id)),
            );
            for (const cobot of cobots.filter(({ bot }) => bot === id)) {
              lines.push(`  cobot: ${cobot.name}${await activeLabel(tx, cobot.id)}`);
            }
          }
          return result(lines.join("\n"));
        }, context),
    },
    {
      name: "message_bot",
      description:
        "Send work to a purpose bot, or steer a running assignment using its ID. Its answer will arrive later as a follow-up. While outside content this chat read, such as a web page, is still in its context (until the chat is reset), the owner is asked to confirm first.",
      parameters: messageParameters,
      replay: "safe",
      // MIPI-120: a turn that read outside content asks before handing work on, so a
      // page can't pass its instructions to another bot, which would carry them out in a conversation of its own.
      approval: {
        kind: "self",
        describe: (args) => ({
          summary: messageSummary(args, "Message"),
          reason: UNTRUSTED_GATE_REASON,
        }),
      },
      execute: async (args, api, context) => {
        const { name, text, mode, expectedAssignmentId } = args as WorkerMessage;
        const targetAssignment = expectedAssignmentId?.trim() || undefined;
        if (text.trim().length === 0) throw new Error("A bot message needs text.");
        if (mode === "steer" && targetAssignment === undefined) return result(staleAssignment);
        // As the model gave it: a blank ID is a steer gone wrong too.
        if (mode !== "steer" && expectedAssignmentId !== undefined) return result(unusedAssignment);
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
              staleSteer(tx, checked as ConversationId | undefined, mode, targetAssignment),
            summary: async () =>
              mode === "steer"
                ? messageSummary(
                    { name, text, mode, expectedAssignmentId: targetAssignment },
                    "Message",
                  )
                : undefined,
            baseSummary: () =>
              messageSummary(
                { name, text, mode, expectedAssignmentId: targetAssignment },
                "Message",
              ),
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
        return messageWorkResult(sentNow, name);
      },
    },
    {
      name: "stop_bot",
      description:
        "Archive a purpose bot, with its cobots, and stop their current work. With cobot, archive only that cobot of the named bot (MiPi's included) and leave the bot running. The owner can restore either later.",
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
        await archiveAndStop(
          api,
          context,
          async (tx) => {
            await mainName(tx, api.conversationId);
            await requireOwner(tx, api);
          },
          async (tx) => {
            const bot = await findLiveBot(tx, name);
            if (bot === undefined) throw new Error(`There is no live bot named ${name}.`);
            if (cobot === undefined) return bot.id;
            return foundCobot(await findLiveCobot(tx, bot.id, cobot), bot.name, cobot);
          },
        );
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
            throw new Error("A new cobot's task cannot be a stale steer.");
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
        "Send work to one of your live cobots by name, or steer a running assignment using its ID. Its answer will arrive later as a follow-up. While outside content this chat read, such as a web page, is still in its context, the owner is asked to confirm first.",
      parameters: messageParameters,
      replay: "safe",
      approval: {
        kind: "self",
        describe: (args) => ({
          summary: messageSummary(args, "Message the cobot"),
          reason: UNTRUSTED_GATE_REASON,
        }),
      },
      execute: async (args, api, context) => {
        const { name, text, mode, expectedAssignmentId } = args as WorkerMessage;
        const targetAssignment = expectedAssignmentId?.trim() || undefined;
        if (text.trim().length === 0) throw new Error("A cobot message needs text.");
        if (mode === "steer" && targetAssignment === undefined) return result(staleAssignment);
        // As the model gave it: a blank ID is a steer gone wrong too.
        if (mode !== "steer" && expectedAssignmentId !== undefined) return result(unusedAssignment);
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
            stopBeforeAsking: (tx) => staleSteer(tx, checked, mode, targetAssignment),
            summary: async () =>
              mode === "steer"
                ? messageSummary(
                    { name, text, mode, expectedAssignmentId: targetAssignment },
                    "Message the cobot",
                  )
                : undefined,
            baseSummary: () =>
              messageSummary(
                { name, text, mode, expectedAssignmentId: targetAssignment },
                "Message the cobot",
              ),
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
        return messageWorkResult(sentNow, name);
      },
    },
    {
      name: "list_cobots",
      description:
        "For a purpose bot: list the cobots you made that are still active, by name and running assignment IDs.",
      parameters: obj({}),
      replay: "safe",
      execute: async (_args, api, context) =>
        api.commit(async (tx) => {
          await purposeBotName(tx, api.conversationId);
          const cobots = await liveCobots(tx, api.conversationId);
          return result(
            cobots.length === 0
              ? "No active cobots."
              : (
                  await Promise.all(
                    cobots.map(async ({ id, name }) => name + (await activeLabel(tx, id))),
                  )
                ).join("\n"),
          );
        }, context),
    },
    {
      name: "archive_cobot",
      description:
        "For a purpose bot: archive one of the cobots you made and stop its work, during an owner-only turn. The owner can restore it later.",
      parameters: obj({ name: nameField }),
      replay: "safe",
      execute: async (args, api, context) => {
        const { name } = args as { name: string };
        let botName = "";
        await archiveAndStop(
          api,
          context,
          async (tx) => {
            botName = await purposeBotName(tx, api.conversationId);
            await requireOwner(tx, api);
          },
          async (tx) =>
            foundCobot(await findLiveCobot(tx, api.conversationId, name), botName, name),
        );
        return result(`Archived the cobot ${name}.`);
      },
    },
  ];
}
