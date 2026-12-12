/**
 * Web Push's routes (MIPI-134), for the signed-in owner only, kept off the WebSocket so a device's push address and
 * keys never stream to every tab:
 *
 * - `GET /api/push/config`: whether Web Push is on, the public key a browser subscribes with, and the devices (never a
 *   key or an endpoint's path).
 * - `POST /api/push/subscriptions`: a browser's `PushSubscription.toJSON()` plus a `label`; one per endpoint.
 * - `DELETE /api/push/subscriptions/:id`: removes a device.
 * - `POST /api/push/test`: `{ id? }`, a test notification to one device or all.
 *
 * A mutation must come from MiPi's own page (`isSameOriginBrowserRequest`), and every reply is `no-store`, as the
 * vault's. The agent checks what a browser sent (`src/doors/web-push/subscriptions.ts`).
 */
import { logRefusedRequest } from "../agent/diag.ts";
import { isSameOriginBrowserRequest } from "./auth.ts";
import { readBounded } from "./body.ts";

const ROOT = "/api/push";
const SUBSCRIPTION_PATH = /^\/api\/push\/subscriptions\/([^/]+)$/;
const BODY_LIMIT = 8 * 1024;

/** What a push route's answer from the agent looks like. */
export type PushReply<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly reason: string };

/** What these routes need of the agent: the owner's Durable Object, or a fake in tests. */
export interface PushAgent {
  pushStatus(): Promise<PushReply<unknown>>;
  pushSubscribe(input: unknown): Promise<PushReply<unknown>>;
  pushUnsubscribe(id: string): Promise<PushReply<null>>;
  pushTest(id: string | undefined): Promise<PushReply<unknown>>;
}

export const isPushPath = (path: string): boolean => path === ROOT || path.startsWith(ROOT + "/");

export function withPushHeaders(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  response.headers.append("Vary", "Origin, Sec-Fetch-Site");
  return response;
}

const error = (message: string, status: number, headers?: HeadersInit): Response =>
  Response.json({ error: message }, { status, headers });

const notAllowed = (allow: string): Response => error("Method not allowed", 405, { Allow: allow });

function answer<T>(reply: PushReply<T>, status = 200): Response {
  if (!reply.ok) return error(reply.reason, reply.status);
  return reply.value === null
    ? new Response(null, { status: 204 })
    : Response.json(reply.value, { status });
}

/** An owner's `/api/push` request: the caller has already checked the sign-in. */
export async function handlePush(
  request: Request,
  path: string,
  agent: () => PushAgent,
): Promise<Response> {
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  const site = request.headers.get("Sec-Fetch-Site");
  if (mutation ? !isSameOriginBrowserRequest(request) : site !== null && site !== "same-origin") {
    logRefusedRequest("push.csrf", request, 403, "Cross-site request refused");
    return error("Cross-site request refused", 403);
  }

  try {
    if (path === `${ROOT}/config`) {
      return request.method === "GET" ? answer(await agent().pushStatus()) : notAllowed("GET");
    }
    const item = SUBSCRIPTION_PATH.exec(path)?.[1];
    if (item !== undefined) {
      if (request.method !== "DELETE") return notAllowed("DELETE");
      let id: string;
      try {
        id = decodeURIComponent(item);
      } catch {
        return error("Invalid device ID", 400);
      }
      return answer(await agent().pushUnsubscribe(id));
    }
    const subscribing = path === `${ROOT}/subscriptions`;
    if (!subscribing && path !== `${ROOT}/test`) return error("Not found", 404);
    if (request.method !== "POST") return notAllowed("POST");
    const type = request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (type !== "application/json") return error("Expected application/json", 415);
    const bytes = await readBounded(request, BODY_LIMIT);
    if (bytes === undefined) return error("Notifications request is too large", 413);
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    } catch {
      return error("Expected a JSON body", 400);
    }
    if (subscribing) return answer(await agent().pushSubscribe(input), 201);
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return error("Send the test as JSON", 400);
    }
    const id = (input as Record<string, unknown>)["id"];
    if (id !== undefined && typeof id !== "string") return error("id names one device", 400);
    return answer(await agent().pushTest(id));
  } catch {
    return error("The agent's notifications are unavailable", 503);
  }
}
