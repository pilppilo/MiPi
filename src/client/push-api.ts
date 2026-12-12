/**
 * Web Push from the page (MIPI-134): `/api/push` (same-origin JSON, never a key back) and the browser's own Push API.
 * The pure parts (support, the key, a device's name) are functions here, so Settings only draws.
 */

/** A subscribed device as Settings shows it. */
export interface PushDevice {
  readonly id: string;
  readonly label: string;
  /** The push service's host, such as `fcm.googleapis.com`. */
  readonly service: string;
  readonly createdAt: number;
  readonly lastSuccessAt?: number;
}

export interface PushConfig {
  readonly enabled: boolean;
  readonly vapidPublicKey?: string;
  readonly subscriptions: readonly PushDevice[];
}

const ROOT = "/api/push";

async function request<T>(
  path: string,
  { method = "GET", body }: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const failure: unknown = await response.json().catch(() => null);
    throw new Error(
      failure !== null &&
        typeof failure === "object" &&
        "error" in failure &&
        typeof failure.error === "string"
        ? failure.error
        : `Notifications request failed (${response.status}).`,
    );
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export const pushApi = {
  config: () => request<PushConfig>(`${ROOT}/config`),
  subscribe: (subscription: PushSubscriptionJSON, label: string) =>
    request<PushDevice>(`${ROOT}/subscriptions`, {
      method: "POST",
      body: { ...subscription, label },
    }),
  remove: (id: string) =>
    request<void>(`${ROOT}/subscriptions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  test: (id?: string) =>
    request<{ readonly devices: number }>(`${ROOT}/test`, {
      method: "POST",
      body: id === undefined ? {} : { id },
    }),
};

/** Where this browser stands with push: able, an iPhone or iPad that needs MiPi on its Home Screen first, or unable. */
export type PushSupport = "supported" | "install-first" | "unsupported";

export function pushSupport(env: {
  readonly serviceWorker: boolean;
  readonly pushManager: boolean;
  readonly notification: boolean;
  readonly userAgent: string;
  readonly standalone: boolean;
}): PushSupport {
  if (env.serviceWorker && env.pushManager && env.notification) return "supported";
  // iOS and iPadOS offer Web Push only to a web app added to the Home Screen (16.4 and later).
  const apple =
    /iPhone|iPad|iPod/.test(env.userAgent) ||
    (/Macintosh/.test(env.userAgent) && /Mobile/.test(env.userAgent));
  return apple && !env.standalone ? "install-first" : "unsupported";
}

/** A VAPID public key (base64url) as the bytes `pushManager.subscribe` takes. */
export function applicationServerKey(base64url: string): Uint8Array<ArrayBuffer> {
  const plain = base64url.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(plain + "=".repeat((4 - (plain.length % 4)) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Reuse a browser subscription only if the push service has bound it to the current lane key. */
export async function subscriptionForKey(
  manager: Pick<PushManager, "getSubscription" | "subscribe">,
  key: string,
): Promise<PushSubscription> {
  const currentKey = applicationServerKey(key);
  const existing = await manager.getSubscription();
  if (existing !== null) {
    const previousKey = existing.options.applicationServerKey;
    if (
      previousKey?.byteLength === currentKey.byteLength &&
      new Uint8Array(previousKey).every((byte, index) => byte === currentKey[index])
    ) {
      return existing;
    }
    await existing.unsubscribe();
  }
  return manager.subscribe({ userVisibleOnly: true, applicationServerKey: currentKey });
}

/** What Settings calls this device, from its browser: "Chrome on Mac", "Safari on iPhone". */
export function deviceLabel(userAgent: string): string {
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "Browser";
  const system = /iPhone/.test(userAgent)
    ? "iPhone"
    : /iPad/.test(userAgent)
      ? "iPad"
      : /Android/.test(userAgent)
        ? "Android"
        : /Mac OS X|Macintosh/.test(userAgent)
          ? "Mac"
          : /Windows/.test(userAgent)
            ? "Windows"
            : /Linux/.test(userAgent)
              ? "Linux"
              : undefined;
  return system === undefined ? browser : `${browser} on ${system}`;
}

/** Where this device's subscription id is kept, so Settings knows which listed device it is. */
export const THIS_DEVICE_KEY = "mipi.push.device";
