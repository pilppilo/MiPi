/**
 * Settings → Browser over `/api/browser` (MIPI-118 PR 3b), behind the owner's sign-in like the rest of `/api`:
 *
 * - `GET /api/browser`: the settings, the backends on this lane, the chosen browser's status and this month's hours.
 * - `PUT /api/browser/settings`: `{ backend?, hoursPerMonth?, screen? }`.
 * - `POST /api/browser/start` and `/stop`; `POST /api/browser/live-view` for a browser already running.
 * - `POST /api/browser/takeover` and `/release` (PR 3c): the owner takes the browser and hands it back (Done, Cancel).
 * - `/api/browser/view/*`: the chosen backend's view, its page and its WebSocket, shown inside MiPi's Workbench only.
 *
 * The view goes straight to the backend's own server (`BrowserLiveView`), not through the agent, so an open view
 * never holds the agent awake. The agent only says which backend may be served. The owner's cookies, `Authorization`
 * and Access token are stripped before the backend sees the request, since its browser runs untrusted pages.
 *
 * It names no backend: the composition root resolves the one the agent names (`liveViewOf`).
 */
import type { MipiAgent } from "../agent/agent-do.ts";
import { BROWSER_VIEW_ONLY_HEADER, type BrowserLiveView } from "../agent/browser.ts";
import { BROWSER_VIEW_PREFIX } from "../agent/browser-control.ts";
import { logRefusedRequest } from "../agent/diag.ts";
import type { BrowserReply } from "../lib/browser.ts";
import { isSameOriginBrowserRequest } from "./auth.ts";
import { readBounded } from "./body.ts";

export const BROWSER_ROOT = "/api/browser";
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
 * A read must come from MiPi's own page. The browser's view is shown only inside MiPi's Workbench (PR 3c), never opened
 * on its own, so its page and files must say they are same-origin: a link, a bookmark or another site's frame is
 * refused.
 *
 * A WebSocket handshake is judged by its Origin, which every browser sends on one and no page can set: it must be this
 * site's. Browsers have long left `Sec-Fetch-Site` out of handshakes (WebKit bug 237550; Chromium did too), and the
 * view's socket failed in Safari on iOS on staging, so its absence there is no refusal; a value other than
 * same-origin still is.
 */
export function crossSiteRefusal(request: Request): boolean {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return !isSameOriginBrowserRequest(request);
  }
  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null && site !== "same-origin") return true;
  if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    return request.headers.get("Origin") !== url.origin;
  }
  return url.pathname.startsWith(BROWSER_VIEW_PREFIX + "/") && site !== "same-origin";
}

/** The body of a `PUT` or `POST`, as JSON; a `Response` when it can't be read. */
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

/**
 * The browser's view: the backend the agent names serves the rest of the path, with the owner's credentials stripped.
 * While the owner only watches, every request is marked view-only, so the backend drops the viewer's input.
 */
async function handleView(
  request: Request,
  url: URL,
  agent: () => DurableObjectStub<MipiAgent>,
  liveViewOf: (id: string) => BrowserLiveView | undefined,
): Promise<Response> {
  if (request.method !== "GET") return withBrowserHeaders(methodNotAllowed("GET"));
  const served = await agent().browserViewBackend();
  const view = served === undefined ? undefined : liveViewOf(served.id);
  if (view === undefined) {
    return withBrowserHeaders(error("The browser is off. Turn it on in Settings → Browser.", 409));
  }
  const inner = new URL(request.url);
  inner.pathname = url.pathname.slice(BROWSER_VIEW_PREFIX.length);
  const headers = new Headers(request.headers);
  for (const name of OWNER_HEADERS) headers.delete(name);
  // Only the Worker says whether the viewer may send input.
  headers.delete(BROWSER_VIEW_ONLY_HEADER);
  if (served?.takenOver !== true) headers.set(BROWSER_VIEW_ONLY_HEADER, "1");
  const response = await view.fetch(new Request(inner, { method: "GET", headers }));
  if (response.webSocket !== null) {
    // The upgrade keeps only what a WebSocket needs from the backend: a cookie on a 101 would reach MiPi's origin too.
    const protocol = response.headers.get("Sec-WebSocket-Protocol");
    return new Response(null, {
      status: 101,
      webSocket: response.webSocket,
      ...(protocol === null ? {} : { headers: { "Sec-WebSocket-Protocol": protocol } }),
    });
  }
  const replyHeaders = new Headers(response.headers);
  // The container runs untrusted pages: nothing it answers may set a cookie on MiPi's origin (as `extension-routes`).
  replyHeaders.delete("Set-Cookie");
  replyHeaders.set("Cache-Control", "no-store");
  // Shown in MiPi's own Workbench, framed by no other site.
  replyHeaders.set("Content-Security-Policy", "frame-ancestors 'self'");
  replyHeaders.set("X-Frame-Options", "SAMEORIGIN");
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
      case `${BROWSER_ROOT}/profile/clear`:
        if (request.method !== "POST") return withBrowserHeaders(methodNotAllowed("POST"));
        return withBrowserHeaders(result(await agent().browserClearProfile()));
      case `${BROWSER_ROOT}/stop`:
        if (request.method !== "POST") return withBrowserHeaders(methodNotAllowed("POST"));
        return withBrowserHeaders(result(await agent().browserStop()));
      case `${BROWSER_ROOT}/live-view`:
        if (request.method !== "POST") return withBrowserHeaders(methodNotAllowed("POST"));
        return withBrowserHeaders(result(await agent().browserLiveView()));
      case `${BROWSER_ROOT}/takeover`:
        if (request.method !== "POST") return withBrowserHeaders(methodNotAllowed("POST"));
        return withBrowserHeaders(result(await agent().browserTakeOver()));
      case `${BROWSER_ROOT}/release`: {
        if (request.method !== "POST") return withBrowserHeaders(methodNotAllowed("POST"));
        const input = await jsonBody(request);
        if (input instanceof Response) return withBrowserHeaders(input);
        return withBrowserHeaders(result(await agent().browserRelease(input)));
      }
      default:
        return withBrowserHeaders(error("Not found", 404));
    }
  } catch (failure) {
    console.error("browser.route", String(failure));
    return withBrowserHeaders(error("The browser didn't answer; try again in a minute.", 503));
  }
}
