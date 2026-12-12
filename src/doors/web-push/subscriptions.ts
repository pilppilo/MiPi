/**
 * The owner's push subscriptions (MIPI-134), as pure functions on the door's document: checking what a browser sent,
 * keeping one per endpoint, and what Settings may see of them (never a key, never the endpoint's path).
 *
 * The endpoint is an address a browser named: like any address MiPi reaches, it must be https, a public host, and
 * never MiPi's own (`refusedUrl`), checked when it is saved and again before every send.
 */
import { refusedUrl } from "../../agent/outbound.ts";
import { fromBase64Url, isUncompressedPoint } from "./crypto.ts";
import type { WebPushSubscription, WebPushSubscriptionsState } from "./state.ts";

/** Devices one owner may subscribe. */
export const MAX_SUBSCRIPTIONS = 16;
const MAX_ENDPOINT_CHARACTERS = 2048;
const MAX_LABEL_CHARACTERS = 60;
export const SUBSCRIPTION_ID = /^wps_[0-9a-f]{16}$/;

/** A subscription as Settings shows it. */
export type SubscriptionView = {
  readonly id: string;
  readonly label: string;
  /** The push service's host, such as `fcm.googleapis.com`: never the endpoint's path, which addresses the device. */
  readonly service: string;
  readonly createdAt: number;
  readonly lastSuccessAt?: number;
};

export const viewOf = (subscription: WebPushSubscription): SubscriptionView => ({
  id: subscription.id,
  label: subscription.label,
  service: URL.parse(subscription.endpoint)?.host ?? "",
  createdAt: subscription.createdAt,
  ...(subscription.lastSuccessAt === undefined
    ? {}
    : { lastSuccessAt: subscription.lastSuccessAt }),
});

/** Why an endpoint can't be reached, or undefined: https, a public host, not MiPi's own, short enough. */
export function endpointRefusal(endpoint: string, ownHosts: readonly string[]): string | undefined {
  if (endpoint.length > MAX_ENDPOINT_CHARACTERS) return "The push address is too long";
  const url = URL.parse(endpoint);
  if (url === null) return "The push address isn't an address";
  if (url.protocol !== "https:") return "The push address isn't https";
  if (url.username !== "" || url.password !== "") return "The push address holds a sign-in";
  const refused = refusedUrl(url, ownHosts);
  return refused === undefined ? undefined : `The push address is refused: ${refused}`;
}

export type NewSubscription = {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly label: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A device's name as Settings keeps it: one line, printable, short; "This device" when it gave none. */
function labelOf(value: unknown): string | undefined {
  if (value === undefined) return "This device";
  if (typeof value !== "string") return undefined;
  // Control characters become spaces, then runs of space one.
  const line = [...value]
    .map((char) => ((char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f" ? " " : char))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (line.length === 0) return "This device";
  return line.length > MAX_LABEL_CHARACTERS ? undefined : line;
}

/**
 * What a browser sent to subscribe, checked: `{ endpoint, keys: { p256dh, auth }, label? }`, the shape of
 * `PushSubscription.toJSON()` plus a label. The keys must be a P-256 point (65 bytes) and a 16-byte secret.
 */
export function readSubscription(
  input: unknown,
  ownHosts: readonly string[],
):
  | { readonly ok: true; readonly value: NewSubscription }
  | { readonly ok: false; readonly reason: string } {
  if (!isRecord(input)) return { ok: false, reason: "Send the subscription as JSON" };
  const unknown = Object.keys(input).find(
    (key) => key !== "endpoint" && key !== "keys" && key !== "label" && key !== "expirationTime",
  );
  if (unknown !== undefined)
    return { ok: false, reason: `"${unknown}" isn't a subscription field` };
  const { endpoint, keys } = input;
  if (typeof endpoint !== "string")
    return { ok: false, reason: "The subscription has no push address" };
  const refused = endpointRefusal(endpoint, ownHosts);
  if (refused !== undefined) return { ok: false, reason: refused };
  if (!isRecord(keys) || typeof keys["p256dh"] !== "string" || typeof keys["auth"] !== "string") {
    return { ok: false, reason: "The subscription has no keys" };
  }
  const p256dh = keys["p256dh"];
  const auth = keys["auth"];
  const point = fromBase64Url(p256dh);
  if (point === undefined || !isUncompressedPoint(point)) {
    return { ok: false, reason: "The subscription's key isn't a P-256 public key" };
  }
  const secret = fromBase64Url(auth);
  if (secret === undefined || secret.length !== 16) {
    return { ok: false, reason: "The subscription's auth secret isn't 16 bytes" };
  }
  const label = labelOf(input["label"]);
  if (label === undefined) {
    return {
      ok: false,
      reason: `A device's name is one line of at most ${MAX_LABEL_CHARACTERS} characters`,
    };
  }
  return { ok: true, value: { endpoint, p256dh, auth, label } };
}

const newId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `wps_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
};

/**
 * Keeps a subscription: the one with its endpoint is updated (a browser renews its keys), otherwise it is added, up to
 * `MAX_SUBSCRIPTIONS`.
 */
export function upsertSubscription(
  state: WebPushSubscriptionsState,
  subscription: NewSubscription,
  now: number,
):
  | { readonly ok: true; readonly subscription: WebPushSubscription }
  | { readonly ok: false; readonly reason: string } {
  const index = state.subscriptions.findIndex(({ endpoint }) => endpoint === subscription.endpoint);
  if (index >= 0) {
    const kept = state.subscriptions[index]!;
    const updated: WebPushSubscription = {
      ...kept,
      p256dh: subscription.p256dh,
      auth: subscription.auth,
      label: subscription.label,
    };
    state.subscriptions[index] = updated;
    return { ok: true, subscription: updated };
  }
  if (state.subscriptions.length >= MAX_SUBSCRIPTIONS) {
    return {
      ok: false,
      reason: `MiPi sends to at most ${MAX_SUBSCRIPTIONS} devices: remove one in Settings first`,
    };
  }
  const added: WebPushSubscription = {
    id: newId(),
    endpoint: subscription.endpoint,
    p256dh: subscription.p256dh,
    auth: subscription.auth,
    label: subscription.label,
    createdAt: now,
  };
  state.subscriptions.push(added);
  return { ok: true, subscription: added };
}

/** Removes a subscription by id. Returns whether there was one. */
export function removeSubscription(state: WebPushSubscriptionsState, id: string): boolean {
  const before = state.subscriptions.length;
  state.subscriptions = state.subscriptions.filter((subscription) => subscription.id !== id);
  return state.subscriptions.length !== before;
}
