/**
 * The durable Web Push outbox (MIPI-134): one item per notification and device, sent from there by the door's runtime
 * (`runtime.ts`). It holds only redacted notifications (`summary.ts`). A send's intent is stored before the request
 * goes out; one cut off by a restart is tried again, which at worst shows a notification twice, and its tag makes the
 * device replace the first. Pure transitions on the document's state, as Telegram's outbox, so they test without a
 * harness.
 */
import { defineDoc } from "../../agent/pi/durable.ts";
import type { PushNotification } from "./summary.ts";
import type { WebPushSubscription } from "./state.ts";

export type PushItemStatus = "pending" | "sending" | "sent" | "failed" | "expired";

export type PushItem = {
  /** `<message id>@<subscription id>`: enqueueing the same message twice is a no-op. */
  id: string;
  subscriptionId: string;
  notification: PushNotification;
  createdAt: number;
  status: PushItemStatus;
  /** Requests started for it. */
  attempts: number;
  /** A retry waits until then (`Retry-After`, or backoff). */
  notBefore?: number;
  /** Why it ended `failed` or `expired`, or why the last try failed: MiPi's words, never the service's body. */
  error?: string;
};

export type PushOutboxState = { items: PushItem[] };

export const WEB_PUSH_OUTBOX_KIND = "app.web-push-outbox";

/** Finished items kept for inspection; older ones are dropped. */
export const FINISHED_KEPT = 50;
/** Requests per item before a retryable failure is final. */
export const MAX_ATTEMPTS = 5;
/** How long a push service keeps a message for an offline device, and how long MiPi keeps trying: a day. */
export const PUSH_TTL_SECONDS = 86_400;
const TTL_MS = PUSH_TTL_SECONDS * 1000;
/** The longest `Retry-After` honoured; a longer one waits this long. */
export const MAX_RETRY_AFTER_MS = 60 * 60_000;
const MAX_BACKOFF_MS = 10 * 60_000;

const FINISHED: ReadonlySet<PushItemStatus> = new Set(["sent", "failed", "expired"]);
export const isFinished = (item: PushItem): boolean => FINISHED.has(item.status);

export const WebPushOutbox = defineDoc<PushOutboxState>({
  kind: WEB_PUSH_OUTBOX_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  // Changed by every send: a small base whenever nothing is waiting keeps replay short.
  checkpointWhen: (value) => value.items.every(isFinished),
});

/** How one push request ended, as the runtime read the push service's answer. */
export type PushResult =
  /** 200, 201 or 202. */
  | { readonly kind: "sent" }
  /** 404 or 410: the subscription is gone for good. */
  | { readonly kind: "gone"; readonly reason: string }
  /** 429, a 5xx, a timeout or no answer: try again, after `afterMs` when the service said. */
  | { readonly kind: "retry"; readonly reason: string; readonly afterMs?: number }
  /** Anything else (400, 401, 403, 413, a redirect, an address MiPi refuses): final. */
  | { readonly kind: "failed"; readonly reason: string };

/** An item picked for sending: its intent is already stored. */
export type PickedPush = {
  readonly createdAt: number;
  readonly itemId: string;
  readonly subscriptionId: string;
  readonly notification: PushNotification;
};

/**
 * Adds `notification` for each subscription, unless that device already has this message. Returns how many were added.
 */
export function enqueuePush(
  state: PushOutboxState,
  subscriptions: readonly Pick<WebPushSubscription, "id">[],
  messageId: string,
  notification: PushNotification,
  now: number,
): number {
  let added = 0;
  for (const { id: subscriptionId } of subscriptions) {
    const id = `${messageId}@${subscriptionId}`;
    if (state.items.some((item) => item.id === id)) continue;
    state.items.push({
      id,
      subscriptionId,
      notification: { ...notification },
      createdAt: now,
      status: "pending",
      attempts: 0,
    });
    added += 1;
  }
  if (added > 0) prune(state);
  return added;
}

/**
 * Ends what can no longer go: an item past its day (a device offline that long gets nothing late), one whose device
 * was removed, and one left `sending` by a send that is no longer running, which goes back to pending (or ends after
 * its last attempt).
 */
export function settle(
  state: PushOutboxState,
  subscriptionIds: ReadonlySet<string>,
  inFlight: ReadonlySet<string>,
  now: number,
): void {
  for (const item of state.items) {
    if (isFinished(item)) continue;
    if (!subscriptionIds.has(item.subscriptionId)) {
      item.status = "failed";
      item.error = "The device was removed";
      continue;
    }
    if (now - item.createdAt >= TTL_MS) {
      item.status = "expired";
      item.error = "Not delivered within a day";
      continue;
    }
    if (item.status === "sending" && !inFlight.has(item.id)) {
      if (item.attempts >= MAX_ATTEMPTS) {
        item.status = "failed";
        item.error = `Gave up after ${item.attempts} attempts: the send was cut off`;
      } else {
        item.status = "pending";
        item.error = "The send was cut off before the push service answered";
      }
    }
  }
}

/** The next item that may go out now, marked `sending` with its attempt counted; undefined when none can. */
export function pickSend(
  state: PushOutboxState,
  subscriptionIds: ReadonlySet<string>,
  inFlight: ReadonlySet<string>,
  now: number,
): PickedPush | undefined {
  settle(state, subscriptionIds, inFlight, now);
  const item = state.items.find(
    (candidate) => candidate.status === "pending" && (candidate.notBefore ?? 0) <= now,
  );
  if (item === undefined) return undefined;
  item.status = "sending";
  item.attempts += 1;
  delete item.notBefore;
  return {
    createdAt: item.createdAt,
    itemId: item.id,
    subscriptionId: item.subscriptionId,
    notification: { ...item.notification },
  };
}

const backoff = (attempts: number): number => Math.min(MAX_BACKOFF_MS, 5_000 * 2 ** attempts);

/**
 * Records how a picked send ended. Returns the subscription to remove when the push service said it is gone, so the
 * caller removes it in the same commit.
 */
export function recordSend(
  state: PushOutboxState,
  send: PickedPush,
  result: PushResult,
  now: number,
): { readonly gone?: string } {
  const item = state.items.find(({ id }) => id === send.itemId);
  if (item === undefined || item.status !== "sending") return {};
  let gone: string | undefined;
  switch (result.kind) {
    case "sent":
      item.status = "sent";
      delete item.error;
      break;
    case "gone":
      item.status = "failed";
      item.error = result.reason;
      gone = item.subscriptionId;
      // Nothing else waiting for that device can go either.
      for (const other of state.items) {
        if (other.subscriptionId === gone && !isFinished(other)) {
          other.status = "failed";
          other.error = "The device's subscription ended";
        }
      }
      break;
    case "retry":
      if (item.attempts >= MAX_ATTEMPTS) {
        item.status = "failed";
        item.error = `Gave up after ${item.attempts} attempts: ${result.reason}`;
        break;
      }
      item.status = "pending";
      item.notBefore = now + Math.min(result.afterMs ?? backoff(item.attempts), MAX_RETRY_AFTER_MS);
      item.error = result.reason;
      break;
    case "failed":
      item.status = "failed";
      item.error = result.reason;
      break;
    default: {
      const _: never = result;
      throw new Error("Unknown push result");
    }
  }
  prune(state);
  return gone === undefined ? {} : { gone };
}

/**
 * When the outbox next has something to do: now for an item left `sending`, otherwise the earliest time a pending item
 * may go out or must expire. Undefined when nothing waits.
 */
export function nextOutboxWake(state: PushOutboxState, now: number): number | undefined {
  let at: number | undefined;
  for (const item of state.items) {
    if (isFinished(item)) continue;
    const ready =
      item.status === "sending"
        ? now
        : Math.min(Math.max(item.notBefore ?? 0, now), item.createdAt + TTL_MS);
    at = at === undefined ? ready : Math.min(at, ready);
  }
  return at;
}

/** Drops the oldest finished items past `FINISHED_KEPT`. */
export function prune(state: PushOutboxState): void {
  let finished = state.items.filter(isFinished).length;
  if (finished <= FINISHED_KEPT) return;
  state.items = state.items.filter((item) => {
    if (finished <= FINISHED_KEPT || !isFinished(item)) return true;
    finished -= 1;
    return false;
  });
}

/** Ends everything waiting: Web Push was turned off on this lane, so nothing queued can go. */
export function dropWaiting(state: PushOutboxState, reason: string): boolean {
  let dropped = false;
  for (const item of state.items) {
    if (isFinished(item)) continue;
    item.status = "failed";
    item.error = reason;
    dropped = true;
  }
  if (dropped) prune(state);
  return dropped;
}
