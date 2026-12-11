/**
 * The Web Push door's documents (MIPI-134): the owner's browser subscriptions, and the outbox of redacted
 * notifications waiting to go out. Only this folder reads or writes them (lint-enforced), as with Telegram's.
 *
 * A subscription's endpoint and keys are what its browser gave; they never leave the agent except to that endpoint. The
 * outbox holds only redacted text (`summary.ts`): never a message's own words.
 */
import { defineDoc } from "../../agent/pi/durable.ts";

export type WebPushSubscription = {
  /** `wps_` and 16 hex digits: what Settings names it by. */
  id: string;
  /** The push service's address for this browser, as it gave it: https, a public host. */
  endpoint: string;
  /** The browser's P-256 public key (65 bytes, base64url) and its auth secret (16 bytes, base64url). */
  p256dh: string;
  auth: string;
  /** What Settings calls it, such as "Chrome on Mac". */
  label: string;
  createdAt: number;
  /** When a push to it last went through. */
  lastSuccessAt?: number;
};

export type WebPushSubscriptionsState = { subscriptions: WebPushSubscription[] };

export const WEB_PUSH_DOC_KIND = "app.web-push";

export const WebPushSubscriptions = defineDoc<WebPushSubscriptionsState>({
  kind: WEB_PUSH_DOC_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ subscriptions: [] }),
  checkpointWhen: () => true,
});
