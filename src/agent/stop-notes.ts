/**
 * What a chat's model reads about a run that was stopped, in one place because two sides need it: the Stops write it
 * (`run-control.ts`, `worker-control.ts`), and `pauses.ts` has to know it from the owner's own words. Core code: it
 * names no door.
 *
 * A stopped request stays in the transcript, and Pi Durable leaves the answer it cut off out of every later request
 * (ledger L28). Without a note, the model finds an unanswered request and does it after all, or instead of the next one
 * (MIPI-157 PR 3b, MIPI-196).
 */
import type { Message } from "./pi/ai.ts";
import { type Conversation, InboxDoc, type Tx } from "./pi/durable.ts";
import { AgentSettings } from "./settings.ts";
import { stampInput } from "./stamp.ts";
import { quoted } from "../lib/fence.ts";
import { parseStamp, userInputText, WORK_CANCELLED_KIND } from "../protocol.ts";

/** Who notes are from, in their stamp. */
const SPEAKER = "system";

const STOPPED = "The owner stopped your reply before you finished it.";

/**
 * After the owner's own Stop. The same words whether anything was written or not. Unlike cancelled work, the owner may
 * come back to it ("carry on", "what did I stop?").
 */
export const STOPPED_NOTE = `${STOPPED} Don't continue it, answer it or bring it up unless the owner asks. Messages after this note are separate: handle those as usual.`;

const LISTED = "The work below was cancelled before you finished it.";
const UNLISTED = "The work you were on was cancelled before you finished it.";

/**
 * After a Stop or Redirect of work another bot handed over: `texts` is that work, as it was worded. `others`: the
 * owner's Stop also ended a message in the same run that no bot sent, which the list can't name.
 */
export function cancelledNote(texts: readonly string[], others: boolean): string {
  return [
    `${texts.length === 0 ? UNLISTED : LISTED} Don't continue it, answer it or bring it up. Messages after this note are separate work: do those as usual.`,
    ...texts.map((text) => `- ${quoted(text, 200)}`),
    ...(others
      ? [
          "The owner also stopped your reply to the other message you were answering with it. Don't answer that one either, unless the owner asks.",
        ]
      : []),
  ].join("\n");
}

/** Which note a user message is: about the owner's Stop, about cancelled work, or any `other` of MiPi's own. */
export type NoteKind = "stopped" | "cancelled" | "other";

/** `undefined` for a message somebody sent. Read off its text, the only thing a request still has of its entry. */
export function noteKind(message: Extract<Message, { role: "user" }>): NoteKind | undefined {
  const { text, stamp } = parseStamp(userInputText(message.content));
  if (stamp?.speaker !== SPEAKER) return undefined;
  if (text.startsWith(STOPPED)) return "stopped";
  return text.startsWith(LISTED) || text.startsWith(UNLISTED) ? "cancelled" : "other";
}

/**
 * Queues a note for the model of a run that is about to be aborted, in the commit just before. A write, because the run
 * is live: an abort leaves writes queued, and Pi Durable places them before any waiting input, so the note comes before
 * whatever runs next, also after a restart. Once per `requestId`.
 */
export async function queueStopNote(
  tx: Tx,
  conversation: Pick<Conversation, "id" | "admit">,
  requestId: string,
  text: string,
  now: number,
): Promise<void> {
  // A reset waits: the stopped messages leave the context with it, and the note would bring them back.
  const resets = (await tx.doc(InboxDoc, conversation.id)).items.some(
    (item) => item.mode === "write" && item.entry.head === "self",
  );
  if (resets) return;
  const content = stampInput(SPEAKER, text, (await tx.doc(AgentSettings)).timeZone, now);
  // pi-ledger L19: an abort leaves queued writes in place, and a boundary places them before any input.
  // Not `admitChecked`: a full queue must never stop a Stop, and the note is small.
  await conversation.admit(tx, {
    type: "write",
    requestId,
    entry: { kind: WORK_CANCELLED_KIND, model: [{ role: "user", content, timestamp: now }] },
  });
}
