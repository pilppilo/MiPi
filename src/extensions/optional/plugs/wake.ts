import { admitChecked } from "../../../agent/admission.ts";
/**
 * The chat that started a sign-in hears how it went (MIPI-142). When a bot ran `plug_add` or `plug_connect`, the
 * owner signs in in their browser, away from the chat (a Telegram chat, say): the return admits one input to that chat
 * saying what happened, and its answer goes where the chat was asked from, as a reminder's does.
 *
 * The input is automated and not the owner's (`plug:` request ids): a run it starts acts as one nobody asked for at
 * that moment. When it carries a service's own words (its tool list), the chat is marked as having read outside
 * content and as holding private data from the plug's host, before the model reads them (MIPI-119, MIPI-122).
 *
 * Gated like a reminder: paused, or over a cap, nothing runs. Then a destination that can push (Telegram) gets the
 * plain words instead, without the model; the web shows how it went in Settings, where the browser lands anyway.
 */
import { isArchived } from "../../../agent/archive.ts";
import { type PrivateOriginSource, recordOrigin } from "../../../agent/egress-lock.ts";
import { expectProactive, heldAsMeasured, measureToday } from "../../../agent/gates.ts";
import { sentBy } from "../../../agent/message-sender.ts";
import { BACKGROUND_CONTEXT } from "../../../agent/pi/context.ts";
import type { ConversationId } from "../../../agent/pi/durable.ts";
import type { ExtensionRouteContext } from "../../../agent/routes.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import { stampInput } from "../../../agent/stamp.ts";
import { markInputUntrusted } from "../../../agent/untrusted.ts";
import type { PendingWake } from "./oauth.ts";

/** The request-id prefix of a sign-in's wake: automated, never the owner's. */
export const PLUG_ORIGIN_PREFIX = "plug";

/**
 * A short, stable name for one sign-in attempt, from its `state`: a failed return's wake is admitted once however often
 * the browser comes back, and the state itself never reaches a transcript.
 */
export async function attemptOf(state: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state)),
  );
  return Array.from(digest.subarray(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type WakeMessage = {
  /** Unique to this sign-in's outcome: the same return never admits twice. */
  readonly requestId: string;
  /** What the chat reads: MiPi's own words, plus a service's fenced and defanged text where `fromHost` is set. */
  readonly text: string;
  /** What a notice about this run calls it ("The sign-in to Cloud"). */
  readonly label: string;
  /** What a destination that can push gets when nothing may run: MiPi's own words only. */
  readonly plain: string;
  /**
   * The plug's host, when `text` holds what its signed-in service said: the chat then holds private data from it, and
   * has read outside content.
   */
  readonly fromHost?: string;
  /**
   * Where that text is recorded as coming from (MIPI-154), as the plug stood when it answered. Absent with `fromHost`
   * set: a plug set to public results only, whose text is untrusted but not private.
   */
  readonly fromSource?: PrivateOriginSource;
};

export type WakeOutcome = "admitted" | "held" | "archived" | "gone" | "no-connectors" | "already";

/** Wakes the chat a sign-in was started from. Never throws: the sign-in already stands, whatever happens here. */
export async function wakeChat(
  context: ExtensionRouteContext,
  wake: PendingWake,
  message: WakeMessage,
  now: number = Date.now(),
): Promise<WakeOutcome> {
  try {
    return await admitWake(context, wake, message, now);
  } catch (failed) {
    context.diag.emit({
      level: "warn",
      source: "plugs",
      kind: "plugs.oauth_wake_failed",
      outcome: "fault",
      summary: "Telling the chat how a plug's sign-in went failed",
      detail: {
        conversationId: wake.conversationId,
        error: failed instanceof Error ? failed.name : "error",
      },
    });
    return "gone";
  }
}

async function admitWake(
  context: ExtensionRouteContext,
  wake: PendingWake,
  message: WakeMessage,
  now: number,
): Promise<WakeOutcome> {
  const { harness, connectors } = context;
  if (connectors === undefined) return "no-connectors";
  const id = wake.conversationId as ConversationId;
  const conversation = await harness.conversation(id, BACKGROUND_CONTEXT);
  if (conversation === undefined) return "gone";
  const { delivery } = connectors;
  const destination = wake.destination;
  // Today's spend first, in a commit of its own, as a reminder does: the next commit admits, and its admit must be
  // its first table write.
  await harness.commit((tx) => measureToday(tx, now), BACKGROUND_CONTEXT);
  // Armed before the admit, as the doors do, so the run never waits for an unrelated wake.
  await context.armAlarm();
  return harness.commit(async (tx): Promise<WakeOutcome> => {
    if (await isArchived(tx, id)) return "archived";
    if ((await tx.submissionByRequest(id, message.requestId)) !== undefined) return "already";
    const held = await heldAsMeasured(tx, now);
    if (held !== undefined) {
      if (delivery.canPush(destination)) {
        await delivery.send(
          tx,
          destination,
          { id: `${message.requestId}:held`, text: message.plain },
          now,
        );
      }
      return "held";
    }
    // Before the admission: a transaction reads entries only before its first table write.
    if (message.fromHost !== undefined) {
      if (message.fromSource !== undefined) {
        await recordOrigin(tx, id, message.fromHost, message.fromSource);
      }
      await markInputUntrusted(tx, id, message.requestId);
    }
    const zone = (await tx.doc(AgentSettings)).timeZone;
    const submissionId = await admitChecked(conversation, tx, {
      type: "input",
      requestId: message.requestId,
      content: stampInput("plug sign-in", message.text, zone, now),
      // The owner reads MiPi's own words; what the model read stays in the entry, for the system entries.
      entry: sentBy({
        type: "plug sign-in",
        style: "notice",
        parts: [{ from: { name: "Plug sign-in" }, text: message.plain }],
      }),
      // Behind whatever runs now, as every door's input; it joins that turn's follow-ups.
      whenBusy: "followUp",
      // Nobody can take it back: the web's Stop leaves it queued (MIPI-71).
      onAbort: "keep",
    });
    await expectProactive(
      tx,
      {
        submissionId,
        sourceId: message.requestId,
        instruction: message.label,
        conversationId: id,
        destination,
        label: message.label,
      },
      now,
    );
    return "admitted";
  }, BACKGROUND_CONTEXT);
}
