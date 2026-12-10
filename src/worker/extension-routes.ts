/**
 * The Worker's side of extension routes (MIPI-140): an owner's `/api/*` request that no core route takes goes to the
 * agent's one generic RPC, `handleExtensionRoute`. The Worker never names an extension (lint-enforced): which
 * extension answers is decided in the agent (`src/agent/routes.ts`).
 *
 * Before it wakes the agent, the Worker refuses a cross-site mutation and reads the body up to the largest limit any
 * route may have. Every reply, errors included, is a fresh `Response` with `Cache-Control: no-store` and
 * `Vary: Origin, Sec-Fetch-Site`, and never carries an extension's `Set-Cookie`. The owner's credentials (cookies, the
 * Access JWT) are checked here and never forwarded.
 */
import { logRefusedRequest, logWorkerDiag } from "../agent/diag.ts";
import {
  type ExtensionRouteInput,
  type ExtensionRouteReply,
  isReservedApiPrefix,
  MAX_EXTENSION_BODY_BYTES,
} from "../agent/routes.ts";
import { isSameOriginBrowserRequest } from "./auth.ts";
import { readBounded } from "./body.ts";

/**
 * The reply as it arrives over RPC: the stub's types widen each header pair to a plain array, so the pairs are
 * checked again here (`extensionResponse`).
 */
export type RpcRouteReply = Omit<ExtensionRouteReply, "headers"> & {
  readonly headers: readonly (readonly string[])[];
};

/** What this route needs of the agent: the owner's Durable Object, or a fake in tests. */
export interface ExtensionRouteAgent {
  handleExtensionRoute(input: ExtensionRouteInput): Promise<RpcRouteReply>;
}

/** Whether a path may be an extension's: under `/api/`, and not in one of core's subtrees. */
export const isExtensionPath = (path: string): boolean =>
  path.startsWith("/api/") && !isReservedApiPrefix(path);

/** The owner's credentials: checked here, never handed to an extension. */
const WITHHELD_HEADERS = new Set(["authorization", "cookie", "cf-access-jwt-assertion"]);

/** Headers an extension's reply may not set: cookies on the owner's site, and those the Worker sets itself. */
const DROPPED_HEADERS = new Set(["set-cookie", "cache-control", "vary"]);

export function withExtensionHeaders(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Vary", "Origin, Sec-Fetch-Site");
  return response;
}

const error = (message: string, status: number): Response =>
  withExtensionHeaders(Response.json({ error: message }, { status }));

/** The agent's reply as a fresh `Response`, without the headers an extension may not set. */
export function extensionResponse(reply: RpcRouteReply, method: string): Response {
  const headers = new Headers();
  for (const pair of reply.headers) {
    const [name, value] = pair;
    if (pair.length !== 2 || name === undefined || value === undefined) continue;
    if (!DROPPED_HEADERS.has(name.toLowerCase())) headers.append(name, value);
  }
  const nullBody = method === "HEAD" || [101, 204, 205, 304].includes(reply.status);
  return withExtensionHeaders(
    new Response(nullBody ? null : reply.body, { status: reply.status, headers }),
  );
}

/** An owner's request to an extension route: the caller has already checked the sign-in. */
export async function handleExtensionRoute(
  request: Request,
  agent: () => ExtensionRouteAgent,
): Promise<Response> {
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation && !isSameOriginBrowserRequest(request)) {
    logRefusedRequest("ext.csrf", request, 403, "Cross-site request refused");
    return error("Cross-site request refused", 403);
  }
  let body: Uint8Array | null = null;
  if (mutation) {
    const read = await readBounded(request, MAX_EXTENSION_BODY_BYTES);
    if (read === undefined) {
      logRefusedRequest("ext.too_large", request, 413, "Request body too large");
      return error("Request body too large", 413);
    }
    body = read;
  }
  try {
    const reply = await agent().handleExtensionRoute({
      method: request.method,
      url: request.url,
      headers: [...request.headers].filter(([name]) => !WITHHELD_HEADERS.has(name.toLowerCase())),
      body,
      sameOriginBrowser: isSameOriginBrowserRequest(request),
    });
    return extensionResponse(reply, request.method);
  } catch (failure) {
    // The agent couldn't be reached or threw: its text stays in the log, never in the reply.
    logWorkerDiag({
      level: "error",
      kind: "ext.unavailable",
      outcome: "fault",
      summary: `${request.method} ${new URL(request.url).pathname} failed: ${failure instanceof Error ? failure.message : String(failure)}`,
      detail: { method: request.method, path: new URL(request.url).pathname },
    });
    return error("Unavailable", 503);
  }
}
