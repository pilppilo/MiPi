import { admitChecked } from "./admission.ts";
import { defang } from "../lib/fence.ts";
import { isArchived } from "./archive.ts";
import {
  BOT_HOP_LIMIT,
  BOT_REPLY_KIND,
  BotHops,
  BotWorkStarters,
  type StartedBy,
  starterOf,
} from "./bot-hops.ts";
import type { Delivery, DeliveryAdapter, DeliveryDestination } from "./delivery.ts";
import { botWorkHold, botWorkOff, heldUntil, measureToday, tellHeld } from "./gates.ts";
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import {
  defineDoc,
  LiveDoc,
  type Conversation,
  type ConversationId,
  type Harness,
  type Tx,
} from "./pi/durable.ts";
import { sentBy } from "./message-sender.ts";
import { expectProactive, Proactive } from "./proactive.ts";
import { RUN_CHANGES_KIND } from "../protocol.ts";
import {
  type CarriedChange,
  type ChangeEntry,
  noteCarried,
  readCarried,
  tellCarried,
} from "./run-changes.ts";
import { AgentSettings } from "./settings.ts";
import { stampInput } from "./stamp.ts";
import { carriedEntries, mergeOriginEntries, type PrivateOriginEntry } from "./egress-lock.ts";
import { mergeSeen } from "./seen-addresses.ts";
import { markInputUntrusted } from "./untrusted.ts";
import { isSuperseded, workerEpoch } from "./worker-epochs.ts";

export function botInput(
  name: string,
  text: string,
  zone: string | undefined,
  now: number,
): string {
  const speaker = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}[\]<>]/gu, " ").trim();
  return stampInput(`bot:${speaker}`, `<bot_message>\n${defang(text)}\n</bot_message>`, zone, now);
}

type BotReply = {
  id: string;
  target: number;
  name: string;
  text: string;
  hop: number;
  ownerReply?: DeliveryDestination;
  /** Who started the work it answers (MIPI-246). Optional: an older build's answer counts as external. */
  startedBy?: StartedBy;
  /** What the bot changed for a reminder, not told yet (MIPI-246). Optional: older builds wrote none. */
  changes?: CarriedChange[];
  /** The answering bot's chat could still see untrusted content (MIPI-119). Optional: older builds wrote none. */
  tainted?: true;
  /** The hosts the answering bot's chat holds private data from (MIPI-119). */
  privateOrigins?: string[];
  /** The same, with where each came from (MIPI-154). Optional: older builds wrote none, and each host reads locked. */
  privateOriginSources?: PrivateOriginEntry[];
  /** The addresses in the text its chat had seen, as hashes (MIPI-202). Optional: older builds wrote none. */
  seenAddresses?: string[];
  /**
   * Which worker answered, for which assignment, under which epoch (MIPI-157). Optional: older builds wrote none, and a
   * reply without them is never dropped as superseded.
   */
  from?: number;
  assignmentId?: string;
  assignmentEpoch?: number;
  /** Other assignments the same answer covers (`DeliveryMessage.botAssignment`). */
  alsoAnswers?: string[];
};

/** Every assignment a stored reply answers. */
export const answeredBy = (reply: Readonly<BotReply>): string[] => [
  ...(typeof reply.assignmentId === "string" ? [reply.assignmentId] : []),
  // Stored data: read as data.
  ...(Array.isArray(reply.alsoAnswers) ? reply.alsoAnswers : []),
];

/** The request ids of the work `parent` hands other bots: `bot:<parent>:<call>` (`sendBotWork`). */
export const parentRequestPrefix = (parent: number): string => `bot:${parent}:`;

/** The parent whose work a request id is (`parentRequestPrefix`); undefined for any other, a bot's reply included. */
export function workParent(requestId: string | undefined): number | undefined {
  const parent = /^bot:([1-9]\d*):/.exec(requestId ?? "")?.[1];
  return parent === undefined ? undefined : Number(parent);
}

// pi-ledger L12: settlement queues replies durably. Each admission is a separate transaction.
export const BotReplies = defineDoc<{ pending: BotReply[] }>({
  kind: "app.bot-replies",
  version: 1,
  scope: "session",
  initial: () => ({ pending: [] }),
  checkpointWhen: () => true,
});

/**
 * All assignments being answered by the current run, whoever sent them: for a bot asking about its own work. Queued work
 * does not count until it joins. What one parent may see or steer is `activeAssignmentsFrom`.
 */
export async function activeAssignmentIds(
  tx: Tx,
  conversationId: ConversationId,
): Promise<string[]> {
  return activeAssignments(tx, conversationId, () => true);
}

/** `parent`'s assignments being answered by the worker's current run: never another parent's (MIPI-177). */
export async function activeAssignmentsFrom(
  tx: Tx,
  worker: ConversationId,
  parent: number,
): Promise<string[]> {
  return activeAssignments(tx, worker, (requestId) => workParent(requestId) === parent);
}

async function activeAssignments(
  tx: Tx,
  conversationId: ConversationId,
  counts: (requestId: string) => boolean,
): Promise<string[]> {
  const inputs = new Set<number>((await tx.doc(LiveDoc, conversationId)).run?.inputs ?? []);
  const active = new Set<string>();
  for (const input of (await tx.doc(Proactive)).pending) {
    if (input.conversationId !== conversationId || !inputs.has(input.submissionId)) continue;
    if (typeof input.assignmentId !== "string" || !counts(input.reminderId)) continue;
    // Stopped or redirected, its run not aborted yet: a steer into it now would outlive the Stop (MIPI-157).
    const superseded = await isSuperseded(tx, {
      worker: conversationId,
      parent: input.destination.conversationId,
      epoch: input.assignmentEpoch,
    });
    if (!superseded) active.add(input.assignmentId);
  }
  return [...active];
}

export class AssignmentChanged extends Error {
  constructor() {
    super(
      "The targeted assignment already finished or changed. Check its reply or send an explicit followUp.",
    );
    this.name = "AssignmentChanged";
  }
}

/**
 * Where the owner reads what bot work leads to (`BOT_ORIGIN`'s `replyTo`, MIPI-246): the chat they asked from, kept with
 * the work through every bot it goes to. Undefined for work started on the web, which stays in the chat it runs in.
 */
export async function botWorkReplyTo(
  tx: Tx,
  { submissionId }: { readonly submissionId: number },
): Promise<DeliveryDestination | undefined> {
  const ownerReply = (await tx.doc(Proactive)).pending.find(
    (input) => input.submissionId === submissionId,
  )?.ownerReply;
  return ownerReply === undefined ? undefined : { ...ownerReply };
}

/**
 * Where a reminder in the run answers, for the work it hands on (MIPI-246): one set in Telegram has what another bot
 * found, and changed, told there too. Undefined for one whose answer stays in its web chat.
 */
export async function reminderReplyTo(
  tx: Tx,
  delivery: Pick<Delivery, "canPush">,
  inputs: readonly { readonly submissionId: number }[],
): Promise<DeliveryDestination | undefined> {
  const ids = new Set(inputs.map(({ submissionId }) => submissionId));
  const destination = (await tx.doc(Proactive)).pending.find(
    (input) =>
      ids.has(input.submissionId) &&
      input.destination.kind !== BOT_REPLY_KIND &&
      delivery.canPush(input.destination),
  )?.destination;
  return destination === undefined ? undefined : { ...destination };
}

export const botReplyDelivery: DeliveryAdapter = {
  kind: BOT_REPLY_KIND,
  canPush: true,
  key: ({ conversationId }) => `bot:${conversationId}`,
  describe: () => "the sending bot",
  send: async (tx, destination, message) => {
    const { conversationId, name, hop } = destination;
    if (typeof conversationId !== "number" || typeof name !== "string" || typeof hop !== "number") {
      throw new Error("Invalid stored bot reply destination");
    }
    const replies = await tx.doc(BotReplies);
    if (replies.pending.some(({ id }) => id === message.id)) return;
    replies.pending = [
      ...replies.pending,
      {
        id: message.id,
        target: conversationId,
        name,
        text: message.text,
        hop: Math.max(hop, message.botHop ?? 0),
        ...(message.ownerReply === undefined ? {} : { ownerReply: { ...message.ownerReply } }),
        ...(message.startedBy === undefined ? {} : { startedBy: message.startedBy }),
        ...(message.changes === undefined || message.changes.length === 0
          ? {}
          : { changes: message.changes.map((change) => ({ ...change })) }),
        ...(message.tainted === true ? { tainted: true as const } : {}),
        ...(message.privateOrigins === undefined || message.privateOrigins.length === 0
          ? {}
          : { privateOrigins: [...message.privateOrigins] }),
        ...(message.privateOriginSources === undefined || message.privateOriginSources.length === 0
          ? {}
          : { privateOriginSources: message.privateOriginSources.map((entry) => ({ ...entry })) }),
        ...(message.seenAddresses === undefined || message.seenAddresses.length === 0
          ? {}
          : { seenAddresses: [...message.seenAddresses] }),
        ...(message.botAssignment === undefined
          ? {}
          : {
              from: message.botAssignment.from,
              assignmentEpoch: message.botAssignment.epoch,
              ...(message.botAssignment.assignmentId === undefined
                ? {}
                : { assignmentId: message.botAssignment.assignmentId }),
              ...(message.botAssignment.alsoAnswers === undefined
                ? {}
                : { alsoAnswers: [...message.botAssignment.alsoAnswers] }),
            }),
      },
    ];
  },
};

/** What `admitBotInput` admits; a Redirect stores it (without its request id) to admit after the abort. */
export type BotWorkInput = {
  readonly requestId: string;
  readonly sender: string;
  readonly text: string;
  readonly destination: DeliveryDestination;
  readonly hop: number;
  readonly mode?: "followUp" | "steer" | undefined;
  readonly expectedAssignmentId?: string | undefined;
  /** Pass null only for a reply delivery, which does not start a new assignment. */
  readonly assignmentId?: string | null | undefined;
  /** For a reply delivery: the worker and the assignments the reply answers. */
  readonly answerFrom?: { readonly worker: number; readonly assignments: readonly string[] };
  readonly ownerReply?: DeliveryDestination | undefined;
  /** Who started it (MIPI-246), from the sending run's own inputs. Absent: it counts as external. */
  readonly startedBy?: StartedBy | undefined;
  /** For a reply delivery: what the answering bot changed for a reminder, told with this chat's own message. */
  readonly changes?: readonly CarriedChange[] | undefined;
  /**
   * What the text may carry (MIPI-119): the hosts the sender holds private data from, which the target then holds
   * too, and whether the sender's chat could still see untrusted content, which the target then counts as its own.
   */
  readonly privateOrigins?: readonly string[] | undefined;
  /** The same with provenance (MIPI-154): read back through `carriedEntries`, each host locked where it has none. */
  readonly privateOriginSources?: readonly PrivateOriginEntry[] | undefined;
  readonly tainted?: boolean | undefined;
  /** The addresses in the text the sender's chat had seen, as hashes (MIPI-202): the target has then seen them too. */
  readonly seenAddresses?: readonly string[] | undefined;
};

// pi-ledger L12: every bot input is admitted with its hop and answer expectation in the same commit.
export async function admitBotInput(
  tx: Tx,
  conversation: Pick<Conversation, "id" | "admit">,
  input: BotWorkInput,
  now: number,
) {
  const { requestId, sender, text, destination, hop } = input;
  const steering = input.mode === "steer";
  // A caller's id is trimmed like a steer's target, so the two always compare equal (MIPI-157 PR 2 review).
  let assignmentId =
    input.assignmentId === null ? undefined : (input.assignmentId?.trim() ?? crypto.randomUUID());
  // The caller would go on with an ID nothing answers to: refused rather than replaced with one it never sees.
  if (assignmentId === "") throw new Error("Bot work needs an assignment ID that isn't blank.");
  if (steering) {
    const targetAssignment = input.expectedAssignmentId?.trim() || undefined;
    if (targetAssignment === undefined) throw new AssignmentChanged();
    // Pi Durable rejects an idle admission below. If busy, the target must be among the sender's own live inputs.
    const steeredBy = workParent(requestId);
    if (steeredBy === undefined) throw new AssignmentChanged();
    if (
      (await tx.doc(LiveDoc, conversation.id)).run !== undefined &&
      !(await activeAssignmentsFrom(tx, conversation.id, steeredBy)).includes(targetAssignment)
    ) {
      throw new AssignmentChanged();
    }
    assignmentId = targetAssignment;
  }
  // Work a parent hands this worker carries the epoch it was admitted under (MIPI-157), so its answer can be dropped
  // once the parent stops or redirects the worker. A reply delivery (no assignment) answers no one and carries none.
  const parent =
    assignmentId !== undefined &&
    destination.kind === BOT_REPLY_KIND &&
    typeof destination.conversationId === "number"
      ? destination.conversationId
      : undefined;
  const assignmentEpoch =
    parent === undefined ? undefined : await workerEpoch(tx, conversation.id, parent);
  const zone = (await tx.doc(AgentSettings)).timeZone;
  // Before the admission: a transaction reads entries only before its first table write.
  // If whenIdle rejects, let ConversationIdle escape the commit so these provenance writes roll back too.
  await mergeOriginEntries(
    tx,
    conversation.id,
    carriedEntries(input.privateOrigins ?? [], input.privateOriginSources),
  );
  await mergeSeen(tx, conversation.id, input.seenAddresses);
  if (input.tainted === true) await markInputUntrusted(tx, conversation.id, requestId);
  const isReply = input.assignmentId === null;
  const from = isReply ? input.answerFrom?.worker : workParent(requestId);
  const submissionId = await admitChecked(conversation, tx, {
    type: "input",
    requestId,
    content: botInput(sender, text, zone, now),
    entry: sentBy({
      type: isReply ? "reply" : "work",
      parts: [
        {
          from: { name: sender, ...(from === undefined ? {} : { conversationId: from }) },
          // Only where the model's copy differs, so the owner reads `</div>` and most messages are stored once.
          ...(defang(text) === text ? {} : { text }),
        },
      ],
    }),
    whenBusy: steering ? "steer" : "followUp",
    ...(steering ? { whenIdle: "reject" as const } : {}),
    // Its sender can't take it back: the web's Stop leaves it queued (MIPI-71).
    onAbort: "keep",
  });
  (await tx.doc(BotHops))[submissionId] = hop;
  if (input.startedBy !== undefined) {
    (await tx.doc(BotWorkStarters))[submissionId] = input.startedBy;
  }
  await noteCarried(tx, submissionId, input.changes ?? []);
  await expectProactive(
    tx,
    {
      submissionId,
      ...(assignmentId === undefined ? {} : { assignmentId }),
      ...(assignmentEpoch === undefined ? {} : { assignmentEpoch }),
      ...(input.answerFrom === undefined ? {} : { answerFrom: input.answerFrom }),
      sourceId: requestId,
      instruction: text,
      conversationId: conversation.id,
      destination,
      ...(input.ownerReply === undefined ? {} : { ownerReply: input.ownerReply }),
    },
    now,
  );
  return submissionId;
}

/**
 * Deliver pending replies, or return the next time their caps permit another try. A held one never keeps the rest from
 * being looked at: one that a Stop dropped still has its changes to tell (MIPI-246).
 */
export async function deliverBotReplies(
  harness: Harness,
  pending: readonly BotReply[],
  delivery: Delivery,
  now: number,
  /** Whether the owner is looking at MiPi now, as `reconcileAnswers` takes it. */
  watched: () => boolean = () => true,
): Promise<number | undefined> {
  let due: number | undefined;
  for (const reply of pending) {
    const conversation = await harness.conversation(
      reply.target as ConversationId,
      BACKGROUND_CONTEXT,
    );
    await harness.commit((tx) => measureToday(tx, now), BACKGROUND_CONTEXT);
    const next = await harness.commit(async (tx) => {
      const replies = await tx.doc(BotReplies);
      const stored = replies.pending.find(({ id }) => id === reply.id);
      if (stored === undefined) return undefined;
      const requestId = `bot:reply:${reply.id}`;
      const changes = readCarried(stored.changes);
      let untold: ChangeEntry | undefined;
      // A Stop or Redirect since the worker answered (MIPI-157): the parent never sees the old answer.
      const superseded = await isSuperseded(tx, {
        worker: stored.from,
        parent: stored.target,
        epoch: stored.assignmentEpoch,
      });
      const admitted =
        conversation !== undefined &&
        (await tx.submissionByRequest(conversation.id, requestId)) !== undefined;
      if (admitted) {
        // Its changes went with it.
      } else if (
        superseded ||
        conversation === undefined ||
        (await isArchived(tx, conversation.id))
      ) {
        // Dropped, but what the bot changed is told all the same (MIPI-246).
        const told = { chat: stored.target, ownerReply: stored.ownerReply, changes };
        untold = await tellCarried(tx, delivery, told, watched, now);
      } else {
        const hold = await botWorkHold(tx, now);
        // A cap of 0, or a deployment that is paused, can resume the replies when it is enabled again.
        if (hold !== undefined) {
          if (hold === "paused" || (await botWorkOff(tx))) return Infinity;
          // The reminders used to say it, but the cap no longer holds them (MIPI-213).
          if (hold === "run-cap") await tellHeld(tx, delivery, hold, reply.ownerReply, now);
          return heldUntil(tx, hold, now, true);
        }
        await admitBotInput(
          tx,
          conversation,
          {
            requestId,
            sender: reply.name,
            text: reply.text,
            destination: reply.ownerReply ?? delivery.transcriptOf(conversation.id),
            ownerReply: reply.ownerReply,
            startedBy: starterOf(reply.startedBy),
            changes,
            hop: Math.min(reply.hop, BOT_HOP_LIMIT),
            assignmentId: null,
            ...(typeof stored.from === "number"
              ? { answerFrom: { worker: stored.from, assignments: answeredBy(stored) } }
              : {}),
            // Stored data an older build may have written: read as data.
            privateOrigins: Array.isArray(reply.privateOrigins)
              ? reply.privateOrigins.filter((host): host is string => typeof host === "string")
              : [],
            ...(Array.isArray(reply.privateOriginSources)
              ? { privateOriginSources: reply.privateOriginSources }
              : {}),
            tainted: reply.tainted === true,
            ...(Array.isArray(reply.seenAddresses) ? { seenAddresses: reply.seenAddresses } : {}),
          },
          now,
        );
      }
      replies.pending = replies.pending.filter(({ id }) => id !== reply.id);
      if (untold !== undefined) {
        await tx.appendEntry(untold.conversationId, { kind: RUN_CHANGES_KIND, data: untold.data });
      }
      return undefined;
    }, BACKGROUND_CONTEXT);
    if (next !== undefined) due = Math.min(due ?? Infinity, next);
  }
  return due;
}
