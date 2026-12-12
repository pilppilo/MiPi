/**
 * The Web Push door's registration with core (MIPI-134): an alert-only door. It is never a place a message goes
 * (`canPush: false`); core alerts it with a redacted `PushSummary` (`Delivery.notify`, `tellOwner`), and it queues a
 * notification for each of the owner's subscribed devices. Its runtime (`runtime.ts`) sends them; the composition root
 * runs it, and the Worker's `/api/push` routes manage the subscriptions through the agent.
 *
 * Only this folder reads or writes the door's documents (`app.web-push`, `app.web-push-outbox`; lint-enforced).
 */
import type { DoorRegistration } from "../../agent/connectors.ts";
import { ConversationMeta } from "../../agent/conversations.ts";
import type { ConversationId, Tx } from "../../agent/pi/durable.ts";
import { enqueuePush, WebPushOutbox } from "./outbox.ts";
import { WebPushSubscriptions } from "./state.ts";
import { type DoorSummary, renderSummary } from "./summary.ts";

export const WEB_PUSH_KIND = "web-push";

/** The bot's own name, for the notification's title: undefined for MiPi or a chat with none. */
async function botName(tx: Tx, conversationId: number): Promise<string | undefined> {
  const meta = await tx.doc(ConversationMeta, conversationId as ConversationId);
  return meta.kind === "main" ? undefined : meta.name;
}

/**
 * Queues a notification for every subscribed device, in the caller's transaction. Returns whether any device has it
 * (newly or already: the same id is queued once), so a notice with only Web Push to reach counts as told.
 */
export async function queueNotification(
  tx: Tx,
  id: string,
  summary: DoorSummary,
  now: number,
  only?: string,
): Promise<boolean> {
  const subscriptions = (await tx.doc(WebPushSubscriptions)).subscriptions.filter(
    (subscription) => only === undefined || subscription.id === only,
  );
  if (subscriptions.length === 0) return false;
  const name =
    summary.kind === "notice" || summary.kind === "test"
      ? undefined
      : await botName(tx, summary.conversationId);
  enqueuePush(await tx.doc(WebPushOutbox), subscriptions, id, renderSummary(summary, name), now);
  return true;
}

export function createWebPushDoor(enabled: () => boolean | Promise<boolean>): DoorRegistration {
  return {
    name: "web-push",
    delivery: {
      kind: WEB_PUSH_KIND,
      canPush: false,
      key: () => "owner",
      describe: () => "Web Push",
      notify: async (tx, id, summary, now) =>
        (await enabled()) && queueNotification(tx, id, summary, now),
    },
  };
}

export const webPushDoor = createWebPushDoor(() => false);
