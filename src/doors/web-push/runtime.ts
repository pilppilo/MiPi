/**
 * The Web Push door's runtime (MIPI-134): drains the outbox to each device's push service, and serves the owner's
 * subscription changes from Settings (`/api/push`, through the agent). A wake source, so the alarm sends what a restart
 * left and a retry waits for its time.
 *
 * Each request is encrypted for its device (RFC 8291) and signed as MiPi (VAPID, RFC 8292), goes only to an https
 * public address that isn't MiPi's own, never follows a redirect, and has one deadline. A device whose push service says
 * it is gone (404, 410) is removed in the commit that records it. Nothing a push service says reaches the owner as it
 * said it.
 */
import type { DiagSink } from "../../agent/diag.ts";
import { NOOP_DIAG } from "../../agent/diag.ts";
import { FETCH_TIMEOUT_MS } from "../../agent/outbound.ts";
import { BACKGROUND_CONTEXT } from "../../agent/pi/context.ts";
import type { Harness, Tx } from "../../agent/pi/durable.ts";
import { AgentSettings } from "../../agent/settings.ts";
import type { CommitChanges, SourceWake, WakeSource } from "../../agent/wake-sources.ts";
import {
  fetchNoRedirect,
  type NoRedirectFetcher,
  RedirectRefused,
} from "../../lib/fetch-no-redirect.ts";
import { KeyedSerialQueue } from "../../lib/serial.ts";
import {
  checkVapidKeys,
  encryptPushPayload,
  fromBase64Url,
  type VapidConfig,
  vapidAuthorization,
} from "./crypto.ts";
import { queueNotification } from "./index.ts";
import {
  dropWaiting,
  nextOutboxWake,
  type PickedPush,
  pickSend,
  PUSH_TTL_SECONDS,
  type PushResult,
  recordSend,
  WEB_PUSH_OUTBOX_KIND,
  WebPushOutbox,
} from "./outbox.ts";
import { WEB_PUSH_DOC_KIND, type WebPushSubscription, WebPushSubscriptions } from "./state.ts";
import {
  endpointRefusal,
  readSubscription,
  removeSubscription,
  SUBSCRIPTION_ID,
  type SubscriptionView,
  upsertSubscription,
  viewOf,
} from "./subscriptions.ts";

const context = BACKGROUND_CONTEXT;
const SOURCE = "web-push";
/** Requests per drain; the alarm brings the rest. */
const SENDS_PER_DRAIN = 20;
/** What MiPi's capability is called: advertised only while Web Push is on (`session.snapshot`). */
export const WEB_PUSH_CAPABILITY = "web.push";

/** Whether a commit changed the door's documents: then another part may have queued a notification. */
export function isWebPushChange(publication: CommitChanges): boolean {
  return publication.changes.some(
    (change) =>
      change.type === "document" &&
      (change.record?.kind === WEB_PUSH_OUTBOX_KIND || change.record?.kind === WEB_PUSH_DOC_KIND),
  );
}

/** What Settings sees: whether Web Push is on, the key a browser subscribes with, and the devices. */
export type PushStatus = {
  readonly enabled: boolean;
  readonly vapidPublicKey?: string;
  readonly subscriptions: readonly SubscriptionView[];
};

export type PushOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly reason: string };

export interface WebPushRuntimeOptions {
  readonly harness: Harness;
  /** The lane's VAPID settings, read (`readVapidConfig`). */
  readonly config: VapidConfig;
  /** The public key as the lane set it, for browsers to subscribe with. */
  readonly publicKey?: string;
  readonly fetch?: NoRedirectFetcher;
  readonly now?: () => number;
  readonly diag?: DiagSink;
  readonly report: (message: string, error: unknown) => void;
  /** Persists the alarm for the runtime's current `wake()`. */
  readonly onWakeChange: () => void;
}

/** A 3-digit status's meaning for the outbox. `afterMs` is the service's `Retry-After`, when it gave one. */
export function pushResultOf(status: number, retryAfter: string | null, now: number): PushResult {
  if (status >= 200 && status <= 202) return { kind: "sent" };
  if (status === 404 || status === 410) {
    return { kind: "gone", reason: `The push service no longer has this device (${status})` };
  }
  if (status === 429 || status >= 500) {
    const afterMs = retryAfterMs(retryAfter, now);
    return {
      kind: "retry",
      reason: `The push service is busy or failing (${status})`,
      ...(afterMs === undefined ? {} : { afterMs }),
    };
  }
  return { kind: "failed", reason: `The push service refused the notification (${status})` };
}

/** `Retry-After` in milliseconds: seconds, or an HTTP date. Undefined when absent or unreadable. */
function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

export class WebPushRuntime implements WakeSource {
  readonly name = "Web Push door";
  readonly #options: WebPushRuntimeOptions;
  readonly #now: () => number;
  readonly #queue = new KeyedSerialQueue<"drain">();
  readonly #inFlight = new Set<string>();
  #wake: SourceWake = { active: false };
  /** Whether the keys were proven a pair (`checkVapidKeys`): until then, and if not, Web Push is off. */
  #ready: Promise<boolean>;
  #enabled = false;
  #closed = false;
  #refreshing = false;
  #refreshAgain = false;

  constructor(options: WebPushRuntimeOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    const { config } = options;
    this.#ready =
      config.kind === "on"
        ? checkVapidKeys(config.keys).then((paired) => {
            this.#enabled = paired;
            if (!paired) {
              this.#diag.emit({
                level: "warn",
                source: SOURCE,
                kind: "web_push.config_invalid",
                outcome: "refused",
                summary:
                  "Web Push is off: VAPID_PRIVATE_KEY isn't the private key of VAPID_PUBLIC_KEY",
              });
            }
            return paired;
          })
        : Promise.resolve(false);
    if (config.kind === "invalid") {
      this.#diag.emit({
        level: "warn",
        source: SOURCE,
        kind: "web_push.config_invalid",
        outcome: "refused",
        summary: `Web Push is off: ${config.reason}`,
      });
    }
  }

  get #diag(): DiagSink {
    return this.#options.diag ?? NOOP_DIAG;
  }

  /** Whether Web Push is on: all three settings valid, and the keys a pair. Settles once checked. */
  enabled(): Promise<boolean> {
    return this.#ready;
  }

  /** Whether Web Push is on, as last checked: false until the check settles. For the session's capabilities. */
  enabledNow(): boolean {
    return this.#enabled;
  }

  wake(): SourceWake {
    return this.#wake;
  }

  run(): Promise<void> {
    return this.drain();
  }

  observes(publication: CommitChanges): boolean {
    return isWebPushChange(publication);
  }

  /** Sends what another part queued now, rather than at the next alarm. Harmless to call often. */
  refresh(): void {
    if (this.#closed) return;
    if (this.#refreshing) {
      this.#refreshAgain = true;
      return;
    }
    this.#refreshing = true;
    void (async () => {
      try {
        do {
          this.#refreshAgain = false;
          await this.#commit(() => undefined);
        } while (this.#refreshAgain && !this.#closed);
        const { at } = this.#wake;
        if (at !== undefined && at <= this.#now() && this.#inFlight.size === 0) this.#kickDrain();
      } catch (error) {
        if (!this.#closed) this.#options.report("Refreshing the Web Push door failed", error);
      } finally {
        this.#refreshing = false;
      }
    })();
  }

  close(): void {
    this.#closed = true;
  }

  #kickDrain(): void {
    if (this.#closed) return;
    void this.drain().catch((error) => this.#options.report("Web Push drain failed", error));
  }

  /** Sends what may go out now, up to `SENDS_PER_DRAIN`. With Web Push off, ends what waits instead. */
  drain(): Promise<void> {
    return this.#queue.run("drain", async () => {
      const enabled = await this.#ready;
      if (!enabled) {
        await this.#commit(async (tx) => {
          dropWaiting(await tx.doc(WebPushOutbox), "Web Push is off on this lane");
        });
        return;
      }
      for (let sent = 0; sent < SENDS_PER_DRAIN && !this.#closed; sent++) {
        const picked = await this.#commit(async (tx) => {
          const subscriptions = (await tx.doc(WebPushSubscriptions)).subscriptions;
          const send = pickSend(
            await tx.doc(WebPushOutbox),
            new Set(subscriptions.map(({ id }) => id)),
            this.#inFlight,
            this.#now(),
          );
          if (send === undefined) return undefined;
          const subscription = subscriptions.find(({ id }) => id === send.subscriptionId);
          const ownHosts = [...((await tx.doc(AgentSettings)).ownHosts ?? [])];
          return subscription === undefined
            ? undefined
            : { send, subscription: { ...subscription }, ownHosts };
        });
        if (picked === undefined) break;
        await this.#send(picked.send, picked.subscription, picked.ownHosts);
      }
    });
  }

  async #send(
    send: PickedPush,
    subscription: WebPushSubscription,
    ownHosts: readonly string[],
  ): Promise<void> {
    const { config } = this.#options;
    if (config.kind !== "on") return;
    this.#inFlight.add(send.itemId);
    const started = this.#now();
    try {
      let result: PushResult;
      const refused = endpointRefusal(subscription.endpoint, ownHosts);
      if (refused !== undefined) {
        result = { kind: "failed", reason: refused };
      } else {
        result = await this.#request(subscription, send, config.keys);
      }
      const pruned = await this.#commit(async (tx) => {
        const { gone } = recordSend(await tx.doc(WebPushOutbox), send, result, this.#now());
        const state = await tx.doc(WebPushSubscriptions);
        if (result.kind === "sent") {
          const kept = state.subscriptions.find(({ id }) => id === subscription.id);
          if (kept !== undefined) kept.lastSuccessAt = this.#now();
        }
        return gone !== undefined && removeSubscription(state, gone);
      });
      this.#diag.emit({
        level: result.kind === "sent" ? "debug" : result.kind === "retry" ? "warn" : "error",
        source: SOURCE,
        kind: result.kind === "sent" ? "web_push.sent" : "web_push.failed",
        outcome: result.kind === "sent" ? "ok" : result.kind === "retry" ? "retry" : "refused",
        summary:
          result.kind === "sent"
            ? "A push notification went out"
            : `A push notification didn't go out: ${result.reason}`,
        reqId: send.itemId,
        detail: { subscription: subscription.id, ms: this.#now() - started },
      });
      if (pruned) {
        this.#diag.emit({
          level: "info",
          source: SOURCE,
          kind: "web_push.subscription_pruned",
          outcome: "ok",
          summary: `A device's push subscription ended and was removed (${subscription.label})`,
          detail: { subscription: subscription.id },
        });
      }
    } finally {
      this.#inFlight.delete(send.itemId);
    }
  }

  /** One push request: encrypted, signed, no redirect, one deadline. */
  async #request(
    subscription: WebPushSubscription,
    send: PickedPush,
    keys: Extract<VapidConfig, { kind: "on" }>["keys"],
  ): Promise<PushResult> {
    const p256dh = fromBase64Url(subscription.p256dh);
    const auth = fromBase64Url(subscription.auth);
    if (p256dh === undefined || auth === undefined) {
      return { kind: "failed", reason: "The device's stored keys can't be read" };
    }
    try {
      const body = await encryptPushPayload(
        new TextEncoder().encode(JSON.stringify(send.notification)),
        p256dh,
        auth,
      );
      const response = await fetchNoRedirect(
        subscription.endpoint,
        {
          method: "POST",
          headers: {
            Authorization: await vapidAuthorization(keys, subscription.endpoint, this.#now()),
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            TTL: String(
              Math.max(
                0,
                PUSH_TTL_SECONDS - Math.ceil(Math.max(0, this.#now() - send.createdAt) / 1000),
              ),
            ),
            Urgency: send.notification.tag.startsWith("approval:") ? "high" : "normal",
            Topic: topicOf(send.notification.tag),
          },
          body: body as BodyInit,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        },
        this.#options.fetch,
      );
      // Nothing of the body is read: a push service's words never reach the owner.
      await response.body?.cancel();
      return pushResultOf(response.status, response.headers.get("Retry-After"), this.#now());
    } catch (error) {
      if (error instanceof RedirectRefused) {
        return { kind: "failed", reason: "The push service answered with a redirect" };
      }
      return { kind: "retry", reason: "The push service couldn't be reached in time" };
    }
  }

  /** A commit that also refreshes the wake from the outbox it leaves. */
  async #commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T> {
    let at: number | undefined;
    const result = await this.#options.harness.commit(async (tx) => {
      const value = await change(tx);
      at = nextOutboxWake(await tx.doc(WebPushOutbox), this.#now());
      return value;
    }, context);
    if (at !== this.#wake.at) {
      this.#wake = at === undefined ? { active: false } : { at, active: false };
      this.#options.onWakeChange();
    }
    return result;
  }

  // Settings (`/api/push`, through the agent).

  async status(): Promise<PushStatus> {
    const enabled = await this.#ready;
    const subscriptions = await this.#options.harness.commit(
      async (tx) => (await tx.doc(WebPushSubscriptions)).subscriptions.map(viewOf),
      context,
    );
    return {
      enabled,
      ...(enabled && this.#options.publicKey !== undefined
        ? { vapidPublicKey: this.#options.publicKey.trim() }
        : {}),
      subscriptions,
    };
  }

  async subscribe(input: unknown): Promise<PushOutcome<SubscriptionView>> {
    if (!(await this.#ready))
      return { ok: false, status: 409, reason: "Web Push is off on this MiPi" };
    return this.#options.harness.commit(async (tx) => {
      const ownHosts = [...((await tx.doc(AgentSettings)).ownHosts ?? [])];
      const read = readSubscription(input, ownHosts);
      if (!read.ok) return { ok: false as const, status: 400, reason: read.reason };
      const kept = upsertSubscription(await tx.doc(WebPushSubscriptions), read.value, this.#now());
      return kept.ok
        ? { ok: true as const, value: viewOf(kept.subscription) }
        : { ok: false as const, status: 409, reason: kept.reason };
    }, context);
  }

  async unsubscribe(id: string): Promise<PushOutcome<null>> {
    if (!SUBSCRIPTION_ID.test(id)) return { ok: false, status: 404, reason: "No such device" };
    const removed = await this.#options.harness.commit(
      async (tx) => removeSubscription(await tx.doc(WebPushSubscriptions), id),
      context,
    );
    return removed
      ? { ok: true, value: null }
      : { ok: false, status: 404, reason: "No such device" };
  }

  /** Queues the test notification for one device, or every device. */
  async test(id: string | undefined): Promise<PushOutcome<{ readonly devices: number }>> {
    if (!(await this.#ready))
      return { ok: false, status: 409, reason: "Web Push is off on this MiPi" };
    if (id !== undefined && !SUBSCRIPTION_ID.test(id)) {
      return { ok: false, status: 404, reason: "No such device" };
    }
    const devices = await this.#options.harness.commit(async (tx) => {
      const subscriptions = (await tx.doc(WebPushSubscriptions)).subscriptions.filter(
        (subscription) => id === undefined || subscription.id === id,
      );
      if (subscriptions.length === 0) return 0;
      await queueNotification(tx, `test:${this.#now()}`, { kind: "test" }, this.#now(), id);
      return subscriptions.length;
    }, context);
    if (devices === 0) return { ok: false, status: 404, reason: "No device is subscribed" };
    this.refresh();
    return { ok: true, value: { devices } };
  }
}

/** A push `Topic` (RFC 8030): at most 32 base64url characters, so a newer notification replaces one still queued. */
function topicOf(tag: string): string {
  return tag.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 32);
}
