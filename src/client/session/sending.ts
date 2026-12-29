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
 * become an entry, and the message stays where it is. A photo stays until it is an entry.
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
      // Queued, it stays: only this tab has its pictures, and the queue's copy has none (`pendingRows` shows one row).
      const queued = queuedCopy(message, snapshot.queued, takenQueued);
      if (queued !== undefined) takenQueued.add(queued.submissionId);
      const entryId = queued === undefined ? placedPhoto(message, snapshot, takenEntry) : undefined;
      if (entryId === undefined) left.push(message);
      else takenEntry = Math.max(takenEntry, entryId);
      continue;
    }
    const after = Math.max(message.afterEntry, takenEntry);
    const entry = snapshot.entries.find(
      ({ id, role, text, images, origin }) =>
        !images &&
        // Another sender's same words are no copy of the owner's (MIPI-253).
        origin === undefined &&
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
          // A photo is told by its submission, never by what was queued before it.
          ...(message.images ? {} : { queuedBefore: [...message.queuedBefore, ...takenQueued] }),
        }
      : message,
  );
}

/**
 * The entry a photo message became. By the agent's receipt when it named one (also an entry above the loaded ones), else
 * by what it holds: the view that places a queued photo comes before the answer that names its entry (pi-ledger L8), and
 * until then the photo would show twice.
 */
function placedPhoto(
  { entryId, submissionId, afterEntry, text, images }: SendingMessage,
  { entries, earlier }: ConversationSnapshot,
  takenEntry: number,
): number | undefined {
  if (entryId !== undefined) {
    const oldest = entries[0]?.id;
    return entries.some(({ id }) => id === entryId) ||
      (earlier && oldest !== undefined && oldest > entryId)
      ? entryId
      : undefined;
  }
  if (submissionId === undefined) return undefined;
  const after = Math.max(afterEntry, takenEntry);
  return entries.find(
    (entry) =>
      entry.id > after &&
      entry.role === "user" &&
      entry.origin === undefined &&
      entry.images?.length === images?.length &&
      (entry.caption ?? "").trim() === text,
  )?.id;
}

const queuedCopy = (
  message: SendingMessage,
  queued: readonly QueuedInput[],
  taken: { readonly has: (submissionId: number) => boolean },
): QueuedInput | undefined =>
  queued.find(({ submissionId, text, imageCount, origin }) =>
    message.images
      ? !taken.has(submissionId) && message.submissionId === submissionId
      : !imageCount &&
        origin === undefined &&
        !message.queuedBefore.includes(submissionId) &&
        !taken.has(submissionId) &&
        text.trim() === message.text,
  );

/**
 * A message the chat shows below the reply until a run takes it: this tab's own, with its pictures, or only the queue's.
 * An own one with no `input` is still on its way.
 */
export type PendingRow =
  | { readonly kind: "own"; readonly message: SendingMessage; readonly input?: QueuedInput }
  | { readonly kind: "queued"; readonly input: QueuedInput };

/**
 * The messages no run has taken yet, each once, in the order they will be read (MIPI-157): the steers as they wait, what
 * is still on its way, then the inputs that wait for the run's end (reminders, the relay, bots).
 */
export function pendingRows(
  snapshot: ConversationSnapshot,
  sending: readonly SendingMessage[],
): readonly PendingRow[] {
  const own = new Map<number, SendingMessage>();
  const onTheWay: PendingRow[] = [];
  for (const message of sending) {
    if (message.conversationId !== snapshot.id) continue;
    const copy = queuedCopy(message, snapshot.queued, own);
    if (copy === undefined) onTheWay.push({ kind: "own", message });
    else own.set(copy.submissionId, message);
  }
  const waiting = (mode: QueuedInput["mode"]): readonly PendingRow[] =>
    snapshot.queued
      .filter((input) => input.mode === mode)
      .map((input) => {
        const message = own.get(input.submissionId);
        return message === undefined ? { kind: "queued", input } : { kind: "own", message, input };
      });
  return [...waiting("steer"), ...onTheWay, ...waiting("followUp")];
}
