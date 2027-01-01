/**
 * The Web Push door (MIPI-134), pure parts: the outbox's transitions, what a browser may subscribe with, and that a
 * notification is always redacted.
 */
import { describe, expect, it } from "vitest";
import {
  dropWaiting,
  enqueuePush,
  FINISHED_KEPT,
  MAX_ATTEMPTS,
  MAX_RETRY_AFTER_MS,
  nextOutboxWake,
  pickSend,
  type PushOutboxState,
  recordSend,
} from "../src/doors/web-push/outbox.ts";
import { pushResultOf } from "../src/doors/web-push/runtime.ts";
import type { WebPushSubscriptionsState } from "../src/doors/web-push/state.ts";
import {
  MAX_SUBSCRIPTIONS,
  readSubscription,
  removeSubscription,
  upsertSubscription,
  viewOf,
} from "../src/doors/web-push/subscriptions.ts";
import { renderSummary, shownName } from "../src/doors/web-push/summary.ts";

const NOTE = {
  title: "Reminder from Garden",
  body: "Open MiPi to see it.",
  conversationId: 3,
  tag: "reminder:3",
};
const DAY = 86_400_000;
const subs = (...ids: string[]) => ids.map((id) => ({ id }));
const empty = (): PushOutboxState => ({ items: [] });

describe("the Web Push outbox", () => {
  it("queues a message once per device, and sends each in turn", () => {
    const state = empty();
    expect(enqueuePush(state, subs("a", "b"), "m1", NOTE, 0)).toBe(2);
    expect(enqueuePush(state, subs("a", "b"), "m1", NOTE, 0)).toBe(0);
    const first = pickSend(state, new Set(["a", "b"]), new Set(), 0)!;
    expect(first).toMatchObject({ itemId: "m1@a", subscriptionId: "a", notification: NOTE });
    // A send in flight isn't picked twice; the next device's is.
    expect(pickSend(state, new Set(["a", "b"]), new Set([first.itemId]), 0)?.itemId).toBe("m1@b");
    recordSend(state, first, { kind: "sent" }, 1);
    expect(state.items[0]).toMatchObject({ status: "sent", attempts: 1 });
  });

  it("retries a busy service after Retry-After (capped) or backoff, and gives up after the last attempt", () => {
    const state = empty();
    enqueuePush(state, subs("a"), "m", NOTE, 0);
    const ids = new Set(["a"]);
    let send = pickSend(state, ids, new Set(), 0)!;
    recordSend(state, send, { kind: "retry", reason: "busy", afterMs: 10 * 60 * 60_000 }, 0);
    expect(state.items[0]!.notBefore).toBe(MAX_RETRY_AFTER_MS);
    expect(pickSend(state, ids, new Set(), 1_000)).toBeUndefined();
    expect(nextOutboxWake(state, 1_000)).toBe(MAX_RETRY_AFTER_MS);
    // Each later try once its backoff (at most ten minutes) has passed, all within the day.
    for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
      const at = MAX_RETRY_AFTER_MS + attempt * 20 * 60_000;
      send = pickSend(state, ids, new Set(), at)!;
      recordSend(state, send, { kind: "retry", reason: "busy" }, at);
    }
    expect(state.items[0]).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(nextOutboxWake(state, 0)).toBeUndefined();
    expect(DAY).toBeGreaterThan(MAX_RETRY_AFTER_MS + MAX_ATTEMPTS * 20 * 60_000);
  });

  it("drops a device the service says is gone, with everything else waiting for it", () => {
    const state = empty();
    enqueuePush(state, subs("a", "b"), "m1", NOTE, 0);
    enqueuePush(state, subs("a"), "m2", NOTE, 0);
    const send = pickSend(state, new Set(["a", "b"]), new Set(), 0)!;
    expect(recordSend(state, send, { kind: "gone", reason: "410" }, 0)).toEqual({ gone: "a" });
    expect(state.items.map(({ id, status }) => [id, status])).toEqual([
      ["m1@a", "failed"],
      ["m1@b", "pending"],
      ["m2@a", "failed"],
    ]);
  });

  it("expires what a device didn't get within a day, ends what a removed device had, and retries a cut-off send", () => {
    const state = empty();
    enqueuePush(state, subs("a", "b", "c"), "m", NOTE, 0);
    const cut = pickSend(state, new Set(["a", "b", "c"]), new Set(), 0)!;
    // A restart: the send isn't in flight any more, and device b was removed meanwhile.
    expect(pickSend(state, new Set(["a", "c"]), new Set(), 1)?.itemId).toBe(cut.itemId);
    expect(state.items.find(({ id }) => id === "m@b")).toMatchObject({ status: "failed" });
    expect(pickSend(state, new Set(["a", "c"]), new Set([cut.itemId]), DAY)).toBeUndefined();
    expect(state.items.find(({ id }) => id === "m@c")).toMatchObject({ status: "expired" });
  });

  it("keeps a bounded number of finished items, and ends everything waiting when Web Push is off", () => {
    const state = empty();
    for (let index = 0; index < FINISHED_KEPT + 10; index++) {
      enqueuePush(state, subs("a"), `m${index}`, NOTE, 0);
      recordSend(state, pickSend(state, new Set(["a"]), new Set(), 0)!, { kind: "sent" }, 0);
    }
    expect(state.items).toHaveLength(FINISHED_KEPT);
    enqueuePush(state, subs("a"), "late", NOTE, 0);
    expect(dropWaiting(state, "off")).toBe(true);
    expect(state.items.at(-1)).toMatchObject({ status: "failed", error: "off" });
    expect(dropWaiting(state, "off")).toBe(false);
  });

  it("reads a push service's status: sent, gone, retry with Retry-After, or refused", () => {
    expect(pushResultOf(201, null, 0)).toEqual({ kind: "sent" });
    expect(pushResultOf(410, null, 0)).toMatchObject({ kind: "gone" });
    expect(pushResultOf(404, null, 0)).toMatchObject({ kind: "gone" });
    expect(pushResultOf(429, "30", 0)).toMatchObject({ kind: "retry", afterMs: 30_000 });
    expect(pushResultOf(503, new Date(60_000).toUTCString(), 0)).toMatchObject({
      kind: "retry",
      afterMs: 60_000,
    });
    expect(pushResultOf(503, null, 0)).toEqual({
      kind: "retry",
      reason: "The push service is busy or failing (503)",
    });
    for (const status of [400, 401, 403, 413])
      expect(pushResultOf(status, null, 0).kind).toBe("failed");
  });
});

describe("Web Push subscriptions", () => {
  const P256DH = `B${"A".repeat(86)}`;
  const AUTH = "AAAAAAAAAAAAAAAAAAAAAA";
  const input = (more: Record<string, unknown> = {}) => ({
    endpoint: "https://fcm.googleapis.com/fcm/send/endpoint-token",
    keys: { p256dh: P256DH, auth: AUTH },
    label: "Chrome on Mac",
    ...more,
  });

  it("takes a browser's subscription and refuses one it can't use", () => {
    expect(readSubscription(input({ expirationTime: null }), [])).toMatchObject({
      ok: true,
      value: { label: "Chrome on Mac" },
    });
    expect(readSubscription(input({ label: undefined }), [])).toMatchObject({
      value: { label: "This device" },
    });
    for (const [bad, reason] of [
      [input({ endpoint: "http://fcm.googleapis.com/x" }), /isn't https/],
      [input({ endpoint: "https://127.0.0.1/x" }), /refused/],
      [input({ endpoint: "https://mipi.example.com/api" }), /refused/],
      [input({ endpoint: "https://user:pw@push.example.com/x" }), /sign-in/],
      [input({ keys: { p256dh: "AAAA", auth: AUTH } }), /P-256/],
      [input({ keys: { p256dh: P256DH, auth: "AAAA" } }), /16 bytes/],
      [input({ label: "x".repeat(61) }), /one line/],
      [input({ extra: 1 }), /isn't a subscription field/],
    ] as const) {
      expect(readSubscription(bad, ["mipi.example.com"]), JSON.stringify(bad)).toMatchObject({
        ok: false,
        reason: expect.stringMatching(reason),
      });
    }
  });

  it("keeps one per endpoint, up to the cap, and shows Settings no key or path", () => {
    const state: WebPushSubscriptionsState = { subscriptions: [] };
    const read = readSubscription(input(), []);
    if (!read.ok) throw new Error(read.reason);
    const added = upsertSubscription(state, read.value, 5);
    if (!added.ok) throw new Error(added.reason);
    const renewed = upsertSubscription(state, { ...read.value, auth: "BBBBBBBBBBBBBBBBBBBBBB" }, 9);
    expect(renewed).toMatchObject({
      ok: true,
      subscription: { id: added.subscription.id, createdAt: 5 },
    });
    expect(state.subscriptions).toHaveLength(1);
    const view = viewOf(state.subscriptions[0]!);
    expect(view).toEqual({
      id: added.subscription.id,
      label: "Chrome on Mac",
      service: "fcm.googleapis.com",
      createdAt: 5,
    });
    expect(JSON.stringify(view)).not.toContain("endpoint-token");
    for (let index = 1; index < MAX_SUBSCRIPTIONS; index++) {
      upsertSubscription(
        state,
        { ...read.value, endpoint: `https://push.example.com/${index}` },
        0,
      );
    }
    expect(
      upsertSubscription(state, { ...read.value, endpoint: "https://push.example.com/x" }, 0),
    ).toMatchObject({ ok: false });
    expect(removeSubscription(state, added.subscription.id)).toBe(true);
    expect(removeSubscription(state, added.subscription.id)).toBe(false);
  });
});

describe("what a notification says", () => {
  it("names the bot and the kind of event, never more", () => {
    expect(renderSummary({ kind: "reminder", conversationId: 3 }, "Garden")).toEqual({
      title: "Reminder from Garden",
      body: "Open MiPi to see it.",
      conversationId: 3,
      tag: "reminder:3",
    });
    expect(renderSummary({ kind: "activity", conversationId: 3 }, undefined).title).toBe(
      "Update from MiPi",
    );
    expect(renderSummary({ kind: "approval", conversationId: 4 }, "Bank\nbot").title).toBe(
      "Bank bot needs your approval",
    );
    expect(
      renderSummary({ kind: "notice", label: "Daily run cap reached" }, undefined),
    ).toMatchObject({
      title: "Daily run cap reached",
    });
    expect(shownName("x".repeat(60))).toHaveLength(40);
  });
});
