import type { Attachment } from "../../lib/chat-images.ts";
/**
 * Messages on their way (MIPI-129): shown at once, and until the agent's own copy arrives, as an entry or in the queue.
 * Images use the durable submission and placement IDs (pi-ledger L8). Only text sends use the legacy caption match.
 */
import type { PromptMode, QueuedInput } from "../../protocol.ts";
import type { ConversationSnapshot } from "./session-state.ts";

export interface SendingMessage {
  readonly mode?: PromptMode;
  readonly images?: readonly Attachment[];
  readonly submissionId?: number;
  readonly entryId?: number;
  readonly id: string;
  readonly conversationId: number;
  readonly text: string;
  /** `waiting`: behind an earlier message. `sent`: no answer yet. `accepted`: the agent has it. */
  readonly state: "waiting" | "sent" | "accepted";
  /** The newest entry and the queued inputs when it was sent: its own copy is none of these. */
  readonly afterEntry: number;
  readonly queuedBefore: readonly number[];
}

export function sendingMessage(
  id: string,
  conversationId: number,
  text: string,
  snapshot: ConversationSnapshot | undefined,
): SendingMessage {
  return {
    id,
    conversationId,
    text,
    state: "waiting",
    afterEntry: snapshot?.entries.at(-1)?.id ?? 0,
    queuedBefore: snapshot?.queued.map(({ submissionId }) => submissionId) ?? [],
  };
}

/**
 * The messages still to show after `snapshot`: each one whose copy it holds is gone, and one copy answers one message,
 * so the same text sent twice keeps two. A queued copy counts only while a run is going; without one it is about to
 * become an entry, and the message stays where it is.
 */
export function stillSending(
  sending: readonly SendingMessage[],
  snapshot: ConversationSnapshot,
): readonly SendingMessage[] {
  if (!sending.some(({ conversationId }) => conversationId === snapshot.id)) return sending;
  const left: SendingMessage[] = [];
  let takenEntry = 0;
  const takenQueued = new Set<number>();
  for (const message of sending) {
    if (message.conversationId !== snapshot.id || message.state === "waiting") {
      left.push(message);
      continue;
    }
    if (message.images) {
      const queued = queuedCopy(message, snapshot.queued, takenQueued);
      if (queued) takenQueued.add(queued.submissionId);
      else if (
        message.entryId === undefined ||
        (!snapshot.entries.some((entry) => entry.id === message.entryId) &&
          !(
            snapshot.earlier &&
            snapshot.entries.length > 0 &&
            snapshot.entries[0]!.id > message.entryId
          ))
      )
        left.push(message);
      continue;
    }
    const after = Math.max(message.afterEntry, takenEntry);
    const entry = snapshot.entries.find(
      ({ id, role, text, images }) =>
        !images &&
        id > after &&
        (role === "user" || role === "scheduled") &&
        text.trim() === message.text,
    );
    if (entry !== undefined) {
      takenEntry = entry.id;
      continue;
    }
    const queued =
      snapshot.live?.active === true
        ? queuedCopy(message, snapshot.queued, takenQueued)
        : undefined;
    if (queued !== undefined) {
      takenQueued.add(queued.submissionId);
      continue;
    }
    left.push(message);
  }
  if (left.length === sending.length) return sending;
  // What was taken is older than every message still waiting here.
  return left.map((message) =>
    message.conversationId === snapshot.id
      ? {
          ...message,
          afterEntry: Math.max(message.afterEntry, takenEntry),
          queuedBefore: [...message.queuedBefore, ...takenQueued],
        }
      : message,
  );
}

const queuedCopy = (
  message: SendingMessage,
  queued: readonly QueuedInput[],
  taken: ReadonlySet<number>,
): QueuedInput | undefined =>
  queued.find(({ submissionId, text, imageCount }) =>
    message.images
      ? !taken.has(submissionId) && message.submissionId === submissionId
      : !imageCount &&
        !message.queuedBefore.includes(submissionId) &&
        !taken.has(submissionId) &&
        text.trim() === message.text,
  );

/** The queue as the composer lists it: without the copies of messages still shown as on their way. */
export function queuedRows(
  snapshot: ConversationSnapshot,
  sending: readonly SendingMessage[],
): readonly QueuedInput[] {
  const shown = new Set<number>();
  for (const message of sending) {
    if (message.conversationId !== snapshot.id) continue;
    const copy = queuedCopy(message, snapshot.queued, shown);
    if (copy !== undefined) shown.add(copy.submissionId);
  }
  return snapshot.queued.filter(({ submissionId }) => !shown.has(submissionId));
}
