/**
 * Settings → Browser over `/api/browser` (MIPI-118 PR 3b), behind the owner's sign-in like the rest of `/api`:
 *
 * - `GET /api/browser`: the settings, the backends on this lane, the chosen browser's status and this month's hours.
 * - `PUT /api/browser/settings`: `{ backend?, hoursPerMonth?, screen? }`.
 * - `POST /api/browser/start` and `/stop`; `POST /api/browser/live-view` for a browser already running.
 * - `/api/browser/view/*`: the chosen backend's Live View, its page and its WebSocket.
 *
 * The Live View goes straight to the backend's own server (`BrowserLiveView`), not through the agent, so an open view
 * never holds the agent awake. The agent only says which backend may be served. The owner's cookies, `Authorization`
 * and Access token are stripped before the backend sees the request, since its browser runs untrusted pages.
 *
 * It names no backend: the composition root resolves the one the agent names (`liveViewOf`).
 */
import type { MipiAgent } from "../agent/agent-do.ts";
import type { BrowserLiveView } from "../agent/browser.ts";
import { BROWSER_VIEW_PREFIX } from "../agent/browser-control.ts";
import { logRefusedRequest } from "../agent/diag.ts";
import type { BrowserReply } from "../lib/browser.ts";
import { isSameOriginBrowserRequest } from "./auth.ts";
import { readBounded } from "./body.ts";

export const BROWSER_ROOT = "/api/browser";
const VIEWER_PAGE = `${BROWSER_VIEW_PREFIX}/vnc.html`;
const BODY_LIMIT = 4 * 1024;
/** Headers of the owner's that never reach a backend's Live View. */
const OWNER_HEADERS = ["Cookie", "Authorization", "Cf-Access-Jwt-Assertion"] as const;

export const isBrowserPath = (path: string): boolean =>
  path === BROWSER_ROOT || path.startsWith(BROWSER_ROOT + "/");

const error = (message: string, status: number, headers?: HeadersInit): Response =>
  Response.json({ error: message }, { status, headers });

const methodNotAllowed = (allow: string): Response =>
  error("Method not allowed", 405, { Allow: allow });

/** The settings' replies: never cached, and different for each origin signal. */
function withBrowserHeaders(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  response.headers.append("Vary", "Origin, Sec-Fetch-Site");
  return response;
}

function result<T>(reply: BrowserReply<T>): Response {
  return reply.ok ? Response.json(reply.data) : error(reply.reason, reply.status);
}

/**
 * Whether a request under `/api/browser` must be refused as cross-site. A change needs both browser origin signals.
 * A read must come from MiPi's own page, except the Live View page itself, which may be opened directly (a reload, a
 * bookmark, a phone bringing back an evicted tab) but not from another site. A browser always sends Origin on a
 * WebSocket handshake, and it must be this site's.
 */
export function crossSiteRefusal(request: Request): boolean {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return !isSameOriginBrowserRequest(request);
  }
  const site = request.headers.get("Sec-Fetch-Site");
  const openedViewer =
    url.pathname === VIEWER_PAGE &&
    site === "none" &&
    request.headers.get("Sec-Fetch-Mode") === "navigate" &&
    request.headers.get("Sec-Fetch-Dest") === "document";
  if (site !== null && site !== "same-origin" && !openedViewer) return true;
  return (
    request.headers.get("Upgrade")?.toLowerCase() === "websocket" &&
    request.headers.get("Origin") !== url.origin
  );
}

/** The body of a `PUT`, as JSON; a `Response` when it can't be read. */
async function jsonBody(request: Request): Promise<unknown> {
  const type = request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type !== "application/json") return error("Expected application/json", 415);
  const bytes = await readBounded(request, BODY_LIMIT);
  if (bytes === undefined) return error("Browser request is too large", 413);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return error("Expected a JSON body", 400);
  }
}

/** The Live View: the backend the agent names serves the rest of the path, with the owner's credentials stripped. */
async function handleView(
  request: Request,
  url: URL,
  agent: () => DurableObjectStub<MipiAgent>,
  liveViewOf: (id: string) => BrowserLiveView | undefined,
): Promise<Response> {
  if (request.method !== "GET") return withBrowserHeaders(methodNotAllowed("GET"));
  const id = await agent().browserViewBackend();
  const view = id === undefined ? undefined : liveViewOf(id);
  if (view === undefined) {
    return withBrowserHeaders(error("The browser is off. Turn it on in Settings → Browser.", 409));
  }
  const inner = new URL(request.url);
  inner.pathname = url.pathname.slice(BROWSER_VIEW_PREFIX.length);
  const headers = new Headers(request.headers);
  for (const name of OWNER_HEADERS) headers.delete(name);
  const response = await view.fetch(new Request(inner, { method: "GET", headers }));
  if (response.webSocket !== null) return response;
  const replyHeaders = new Headers(response.headers);
  // The container runs untrusted pages: nothing it answers may set a cookie on MiPi's origin (as `extension-routes`).
  replyHeaders.delete("Set-Cookie");
  replyHeaders.set("Cache-Control", "no-store");
  replyHeaders.set("X-Frame-Options", "DENY");
  replyHeaders.set("Referrer-Policy", "no-referrer");
  replyHeaders.append("Vary", "Origin, Sec-Fetch-Site");
  return new Response(response.body, { status: response.status, headers: replyHeaders });
}

/** An owner's request under `/api/browser` (the caller checked the sign-in). */
export async function handleBrowser(
  request: Request,
  url: URL,
  agent: () => DurableObjectStub<MipiAgent>,
  liveViewOf: (id: string) => BrowserLiveView | undefined,
): Promise<Response> {
  if (crossSiteRefusal(request)) {
    logRefusedRequest("browser.cross_site", request, 403, "Cross-site browser request refused");
    return withBrowserHeaders(error("Cross-site request refused", 403));
  }
  try {
    if (url.pathname.startsWith(BROWSER_VIEW_PREFIX + "/")) {
      return await handleView(request, url, agent, liveViewOf);
    }
    const path = url.pathname.replace(/\/$/, "");
    switch (path) {
      case BROWSER_ROOT:
        if (request.method !== "GET") return withBrowserHeaders(methodNotAllowed("GET"));
        return withBrowserHeaders(result(await agent().browserView()));
      case `${BROWSER_ROOT}/settings`: {
        if (request.method !== "PUT") return withBrowserHeaders(methodNotAllowed("PUT"));
        const input = await jsonBody(request);
        if (input instanceof Response) return withBrowserHeaders(input);
        return withBrowserHeaders(result(await agent().browserUpdate(input)));
      }
      case `${BROWSER_ROOT}/start`:
        if (request.method !== "POST") return withBrowserHeaders(methodNotAllowed("POST"));
        return withBrowserHeaders(result(await agent().browserStart()));
      case `${BROWSER_ROOT}/stop`:
        if (request.method !== "POST") return withBrowserHeaders(methodNotAllowed("POST"));
        return withBrowserHeaders(result(await agent().browserStop()));
      case `${BROWSER_ROOT}/live-view`:
        if (request.method !== "POST") return withBrowserHeaders(methodNotAllowed("POST"));
        return withBrowserHeaders(result(await agent().browserLiveView()));
      default:
        return withBrowserHeaders(error("Not found", 404));
    }
  } catch (failure) {
    console.error("browser.route", String(failure));
    return withBrowserHeaders(error("The browser didn't answer; try again in a minute.", 503));
  }
}
