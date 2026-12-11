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

/** The request's JSON body, bounded; undefined when it is too large or isn't JSON. */
async function jsonBody(request: Request): Promise<{ readonly value: unknown } | undefined> {
  const bytes = await readBounded(request, BODY_LIMIT);
  if (bytes === undefined) return undefined;
  if (bytes.byteLength === 0) return { value: {} };
  try {
    return { value: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return undefined;
  }
}

/** An owner's `/api/push` request: the caller has already checked the sign-in. */
export async function handlePush(
  request: Request,
  path: string,
  agent: () => PushAgent,
): Promise<Response> {
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation && !isSameOriginBrowserRequest(request)) {
    logRefusedRequest("push.csrf", request, 403, "Cross-site request refused");
    return error("Cross-site request refused", 403);
  }

  if (path === `${ROOT}/config`) {
    return request.method === "GET" ? answer(await agent().pushStatus()) : notAllowed("GET");
  }

  if (path === `${ROOT}/subscriptions`) {
    if (request.method !== "POST") return notAllowed("POST");
    const body = await jsonBody(request);
    if (body === undefined) return error("Send the subscription as JSON", 400);
    return answer(await agent().pushSubscribe(body.value), 201);
  }

  const item = SUBSCRIPTION_PATH.exec(path)?.[1];
  if (item !== undefined) {
    return request.method === "DELETE"
      ? answer(await agent().pushUnsubscribe(decodeURIComponent(item)))
      : notAllowed("DELETE");
  }

  if (path === `${ROOT}/test`) {
    if (request.method !== "POST") return notAllowed("POST");
    const body = await jsonBody(request);
    const input = body?.value;
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return error("Send the test as JSON", 400);
    }
    const id = (input as Record<string, unknown>)["id"];
    if (id !== undefined && typeof id !== "string") return error("id names one device", 400);
    return answer(await agent().pushTest(id));
  }

  return error("Not found", 404);
}
