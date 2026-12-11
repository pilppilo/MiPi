/**
 * The MIPI-118 sign-in spike, staging only and temporary. It answers the spike's questions before Slice 1b is built:
 * do cookies from a real browser sign-in still work over MiPi's plain HTTP path, what does Browser Run's handoff do when
 * the connection drops, can Live View sit inside the chat, and what do SSO popups and passkeys do.
 *
 * The owner drives it from one page (`GET /api/spike/browser`), behind the same sign-in as the rest of `/api`. It keeps
 * nothing: no table, no log of cookies. A cookie value never leaves the Worker; replies carry cookie names and a short
 * digest at most, and a read reports status, title and signals, never the page. The Live View link is returned only in
 * the reply that minted it.
 *
 * It lives in the Worker, not in core or an extension, because it is a throwaway probe of the binding: the real backend
 * is Slice 3's optional extension. Delete this file, its page and the staging `browser` binding once the spike's
 * answers are in the Plane issue.
 */
import { refusedUrl } from "../agent/outbound.ts";
import { hasPasswordForm, personNeeded } from "../agent/vault-login.ts";
import { readCapped } from "../lib/read-capped.ts";
import { MIPI_VERSION } from "../version.ts";
import { isSameOriginBrowserRequest } from "./auth.ts";
import { readBounded } from "./body.ts";
import { spikePage } from "./browser-spike-page.ts";

export const BROWSER_SPIKE_PREFIX = "/api/spike/browser";

/** How much of a read's answer is looked at (title, password form, expected text). Never returned. */
const MAX_READ_BYTES = 1024 * 1024;
const MAX_HOPS = 5;
const MAX_BODY_BYTES = 8 * 1024;
const CDP_TIMEOUT_MS = 20_000;
const LOAD_WAIT_MS = 15_000;

// ── Cookies ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** A cookie as CDP's `Storage.getCookies` reports it (the fields used here). */
export interface CdpCookie {
  readonly name: string;
  readonly value: string;
  /** A leading dot means the cookie covers subdomains; CDP marks host-only cookies without one. */
  readonly domain: string;
  readonly path: string;
  /** Seconds since the epoch; -1 for a session cookie. */
  readonly expires: number;
  readonly secure: boolean;
  readonly session?: boolean;
}

/** RFC 6265 5.1.3: whether `host` is the cookie's domain, or a subdomain of a domain cookie. */
export function domainMatches(cookie: Pick<CdpCookie, "domain">, host: string): boolean {
  const hostOnly = !cookie.domain.startsWith(".");
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  const target = host.toLowerCase();
  return hostOnly ? target === domain : target === domain || target.endsWith("." + domain);
}

/** RFC 6265 5.1.4: whether a request path is under the cookie's path. */
export function pathMatches(cookiePath: string, requestPath: string): boolean {
  const path = cookiePath === "" ? "/" : cookiePath;
  if (requestPath === path) return true;
  if (!requestPath.startsWith(path)) return false;
  return path.endsWith("/") || requestPath.charAt(path.length) === "/";
}

/** The cookies a browser would send to `url` at `nowSeconds`: domain, path, `Secure` and expiry, as RFC 6265 has it. */
export function cookiesFor(
  cookies: readonly CdpCookie[],
  url: URL,
  nowSeconds: number,
): CdpCookie[] {
  return cookies
    .filter(
      (cookie) =>
        domainMatches(cookie, url.hostname) &&
        pathMatches(cookie.path, url.pathname) &&
        (!cookie.secure || url.protocol === "https:") &&
        (cookie.expires < 0 || cookie.session === true || cookie.expires > nowSeconds),
    )
    .sort((a, b) => b.path.length - a.path.length);
}

/** RFC 6265 5.1.4: a cookie's path when `Set-Cookie` names none: the request path up to its last `/`. */
export function defaultPath(requestPath: string): string {
  if (!requestPath.startsWith("/")) return "/";
  const last = requestPath.lastIndexOf("/");
  return last <= 0 ? "/" : requestPath.slice(0, last);
}

/**
 * Applies a hop's `Set-Cookie` lines to the replay's cookies (RFC 6265 5.2–5.3): same name, domain and path replaces;
 * an empty value, a `Max-Age` of zero or less, or a past `Expires` removes. `Max-Age` wins over `Expires`.
 */
export function applySetCookie(
  cookies: CdpCookie[],
  lines: readonly string[],
  url: URL,
  nowSeconds: number,
): void {
  for (const line of lines) {
    const [pair = "", ...attributes] = line.split(";");
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    let domain = url.hostname.toLowerCase();
    let path = defaultPath(url.pathname);
    let maxAge: number | undefined;
    let expiresAt: number | undefined;
    let secure = false;
    for (const attribute of attributes) {
      const equals = attribute.indexOf("=");
      const key = (equals < 0 ? attribute : attribute.slice(0, equals)).trim().toLowerCase();
      const raw = equals < 0 ? "" : attribute.slice(equals + 1).trim();
      switch (key) {
        case "domain":
          if (raw !== "") domain = "." + raw.replace(/^\./, "").toLowerCase();
          break;
        case "path":
          if (raw.startsWith("/")) path = raw;
          break;
        case "max-age":
          if (/^-?\d+$/.test(raw)) maxAge = Number(raw);
          break;
        case "expires": {
          const when = Date.parse(raw);
          if (Number.isFinite(when)) expiresAt = when / 1000;
          break;
        }
        case "secure":
          secure = true;
          break;
        default:
          break;
      }
    }
    // RFC 6265 5.3 step 6: a `Domain` that doesn't cover the host that set it is ignored, cookie and all.
    if (!domainMatches({ domain }, url.hostname)) continue;
    // Tracked apart from the `-1` session marker, so a very negative `Max-Age` or a pre-1970 date still expires.
    const until = maxAge !== undefined ? nowSeconds + maxAge : expiresAt;
    const index = cookies.findIndex(
      (cookie) => cookie.name === name && cookie.domain === domain && cookie.path === path,
    );
    if (index >= 0) cookies.splice(index, 1);
    const expired = until !== undefined && until <= nowSeconds;
    if (value !== "" && !expired) {
      cookies.push({ name, value, domain, path, expires: until ?? -1, secure });
    }
  }
}

/** A cookie as the page sees it: name, where it applies and a short digest of its value. Never the value. */
export interface CookieInfo {
  readonly name: string;
  readonly domain: string;
  readonly path: string;
  readonly digest: string;
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(hash).slice(0, 6)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

const describe = (cookies: readonly CdpCookie[]): Promise<CookieInfo[]> =>
  Promise.all(
    cookies.map(async (cookie) => ({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
      digest: await digest(cookie.value),
    })),
  );

/** The design's candidate rule (revision 5): host cookies added or changed since the baseline. */
export function changedSince(
  baseline: readonly CookieInfo[],
  now: readonly CookieInfo[],
): CookieInfo[] {
  const before = new Set(
    baseline.map((c) => `${c.name}\u0000${c.domain}\u0000${c.path}\u0000${c.digest}`),
  );
  return now.filter(
    (c) => !before.has(`${c.name}\u0000${c.domain}\u0000${c.path}\u0000${c.digest}`),
  );
}

// ── CDP over the binding ─────────────────────────────────────────────────────────────────────────────────────────

type CdpMessage = {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message?: string };
  /** The attached page's session (`Target.attachToTarget` with `flatten`), on its commands, replies and events. */
  readonly sessionId?: string;
};

/** Not a CDP event: what the client tells its own waiters when the socket closes. */
const CLOSED = "mipi.closed";

/** A minimal CDP client on one WebSocket: commands by id, events by name. */
class Cdp {
  readonly #socket: WebSocket;
  #next = 0;
  readonly #waiting = new Map<
    number,
    { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  readonly #listeners = new Set<(message: CdpMessage) => void>();
  /** Why the connection ended, for the error a pending command gets: the socket's code and reason, or its error. */
  #ended: string | undefined;
  /** Set once torn down: later commands fail and later waits end at once instead of running out their timers. */
  #closed = false;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let message: CdpMessage;
      try {
        message = JSON.parse(event.data) as CdpMessage;
      } catch {
        return;
      }
      if (message.id !== undefined) {
        const waiting = this.#waiting.get(message.id);
        if (waiting === undefined) return;
        this.#waiting.delete(message.id);
        if (message.error !== undefined) {
          waiting.reject(new Error(message.error.message ?? "CDP error"));
        } else waiting.resolve(message.result ?? {});
        return;
      }
      for (const listener of this.#listeners) listener(message);
    });
    socket.addEventListener("error", (event) => {
      this.#ended ??= `socket error: ${event instanceof ErrorEvent ? event.message : "unknown"}`;
      this.close();
    });
    socket.addEventListener("close", (event) => {
      this.#ended ??= `closed by Browser Run (code ${event.code}${event.reason === "" ? "" : `, ${event.reason}`})`;
      this.#teardown();
    });
  }

  /** A browser-level connection: the one Cloudflare's examples use. Pages are reached through `attach`. */
  static async open(browser: BrowserRun, sessionId: string): Promise<Cdp> {
    const connection = await browser.connectSession(sessionId);
    const response = await connection.webSocket.fetch("https://browser-binding.invalid", {
      headers: { Upgrade: "websocket" },
    });
    const socket = response.webSocket;
    if (socket === null) {
      const said = await response.text().catch(() => "");
      throw new Error(
        `Browser Run returned no WebSocket (HTTP ${response.status}${said === "" ? "" : `: ${said.slice(0, 200)}`})`,
      );
    }
    socket.accept();
    return new Cdp(socket);
  }

  /** Attaches to a page and returns its CDP session id, for `send` and `waitFor` on that page. */
  async attach(targetId: string): Promise<string> {
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    if (typeof sessionId !== "string") throw new Error("Target.attachToTarget gave no session");
    return sessionId;
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    session?: string,
  ): Promise<Record<string, unknown>> {
    const id = ++this.#next;
    if (this.#closed) {
      return Promise.reject(
        new Error(`the browser connection ended: ${this.#ended ?? "closed by MiPi"}`),
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new Error(`${method} timed out`));
      }, CDP_TIMEOUT_MS);
      this.#waiting.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.#socket.send(
          JSON.stringify(
            session === undefined
              ? { id, method, params }
              : { id, method, params, sessionId: session },
          ),
        );
      } catch (error) {
        this.#waiting.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Resolves with the event's params, or undefined after `ms`. */
  waitFor(
    method: string,
    ms: number,
    session?: string,
  ): Promise<Record<string, unknown> | undefined> {
    if (this.#closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const listener = (message: CdpMessage) => {
        if (message.method === CLOSED) {
          clearTimeout(timer);
          this.#listeners.delete(listener);
          resolve(undefined);
          return;
        }
        if (message.method !== method || message.sessionId !== session) return;
        clearTimeout(timer);
        this.#listeners.delete(listener);
        resolve(message.method === CLOSED ? undefined : (message.params ?? {}));
      };
      const timer = setTimeout(() => {
        this.#listeners.delete(listener);
        resolve(undefined);
      }, ms);
      this.#listeners.add(listener);
    });
  }

  /** Closes the socket and ends every pending command and wait now. Safe to call twice. */
  close(): void {
    try {
      this.#socket.close();
    } catch {
      // Already closed.
    }
    this.#teardown();
  }

  /**
   * Ends every pending command (rejected) and wait (resolved undefined), clearing their timers. Called by `close()`,
   * and on the socket's `close`, whichever comes first; the second call finds nothing left.
   */
  #teardown(): void {
    this.#closed = true;
    for (const waiting of this.#waiting.values()) {
      waiting.reject(new Error(`the browser connection ended: ${this.#ended ?? "closed by MiPi"}`));
    }
    this.#waiting.clear();
    for (const listener of this.#listeners) listener({ method: CLOSED });
  }
}

/** Runs one step of a route, naming it in the error: which call failed is the first thing a spike result needs. */
async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Runs `work` on one browser-level connection and closes it. */
async function onBrowser<T>(
  browser: BrowserRun,
  sessionId: string,
  work: (cdp: Cdp) => Promise<T>,
): Promise<T> {
  const cdp = await Cdp.open(browser, sessionId);
  try {
    return await work(cdp);
  } finally {
    cdp.close();
  }
}

/**
 * The cookies of the sign-in tab's browser context. `Target.getTargets` gives every tab a `browserContextId`, the
 * default profile's included, but `Storage.getCookies` accepts only a context `Target.getBrowserContexts` lists (one
 * made with `Target.createBrowserContext`); the default's id fails with "Failed to find browser context". So the id is
 * passed only when Chrome lists it, and the default context is read without one.
 */
async function cookiesOf(cdp: Cdp, context?: string): Promise<CdpCookie[]> {
  const created =
    context === undefined ? [] : await browserContexts(cdp).catch(() => [] as string[]);
  const { cookies } = await cdp.send(
    "Storage.getCookies",
    context !== undefined && created.includes(context) ? { browserContextId: context } : {},
  );
  return Array.isArray(cookies) ? (cookies as CdpCookie[]) : [];
}

/** The browser contexts made with `Target.createBrowserContext`: never the default one. */
async function browserContexts(cdp: Cdp): Promise<string[]> {
  const { browserContextIds } = await cdp.send("Target.getBrowserContexts");
  return Array.isArray(browserContextIds)
    ? browserContextIds.filter((id): id is string => typeof id === "string")
    : [];
}

/** A page target as Chrome lists it now. */
export interface LivePage {
  readonly id: string;
  /** Its address, without query or fragment. */
  readonly at: string;
  readonly context?: string;
}

/** Every page target: a popup (SSO `window.open`) shows as a second one. Addresses without query or fragment. */
async function pagesOf(cdp: Cdp): Promise<LivePage[]> {
  const { targetInfos } = await cdp.send("Target.getTargets");
  const infos = Array.isArray(targetInfos)
    ? (targetInfos as {
        targetId: string;
        type: string;
        url: string;
        browserContextId?: string;
      }[])
    : [];
  return infos
    .filter((info) => info.type === "page")
    .map((info) => ({
      id: info.targetId,
      at: bare(info.url),
      ...(info.browserContextId === undefined ? {} : { context: info.browserContextId }),
    }));
}

/**
 * Which live page to use: the one asked for while it still exists, else the first page. Never an id from an earlier
 * snapshot that Chrome no longer has (`acquire`'s target list went stale: "No target with given id found").
 */
export function pickPage(
  pages: readonly LivePage[],
  wanted: string | undefined,
): { readonly page: LivePage | undefined; readonly replaced: boolean } {
  const kept = wanted === undefined ? undefined : pages.find((p) => p.id === wanted);
  if (kept !== undefined) return { page: kept, replaced: false };
  return { page: pages[0], replaced: wanted !== undefined };
}

/** How long a read or header check may wait for the site. */
const FETCH_TIMEOUT_MS = 15_000;

/** An address without its query or fragment: those can carry codes and tokens. */
export function bare(address: string): string {
  const url = URL.parse(address);
  return url === null ? "(not a URL)" : `${url.origin}${url.pathname}`;
}

// ── Requests ─────────────────────────────────────────────────────────────────────────────────────────────────────

const json = (body: unknown, status = 200): Response =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", Vary: "Origin, Sec-Fetch-Site" },
  });

const fail = (message: string, status = 400): Response => json({ error: message }, status);

async function readJson(request: Request): Promise<Record<string, unknown> | undefined> {
  const bytes = await readBounded(request, MAX_BODY_BYTES);
  if (bytes === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const minutes = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
};

/** An https address MiPi may reach, or why not. */
function publicHttps(address: string | undefined, ownHost: string): URL | string {
  const url = address === undefined ? null : URL.parse(address);
  if (url === null) return "not a URL";
  if (url.protocol !== "https:") return "only https";
  return refusedUrl(url, [ownHost]) ?? url;
}

/** A guardrail pattern: a hostname, or `*.` and a hostname. Browser Run refuses the session on a bad one. */
export const HOST_PATTERN = /^(\*\.)?([a-z0-9-]+\.)+[a-z0-9-]+$/;

/**
 * Why a guardrail host is refused, or undefined: the pattern, then the same address rules as any fetch (no IP literal,
 * no private or internal name, never MiPi's own host), applied to the host under any `*.`.
 */
export function guardrailRefusal(pattern: string, ownHost: string): string | undefined {
  if (!HOST_PATTERN.test(pattern)) return "not a host or *.host";
  const base = URL.parse(`https://${pattern.replace(/^\*\./, "")}/`);
  if (base === null) return "not a host";
  // `refusedUrl` compares exact hosts; a wildcard must not cover MiPi's own host either.
  if (pattern.startsWith("*.") && ownHost.toLowerCase().endsWith("." + base.hostname)) {
    return "it covers MiPi's own host";
  }
  return refusedUrl(base, [ownHost]);
}

// ── Routes ───────────────────────────────────────────────────────────────────────────────────────────────────────

const sessionRoute =
  /^\/api\/spike\/browser\/sessions\/([A-Za-z0-9_-]+)\/(state|read|live|headers|close)$/;

/**
 * An owner's request under `/api/spike/browser` (the caller has checked the sign-in). Staging only: production and a
 * lane without the binding answer `404`.
 */
export async function handleBrowserSpike(request: Request, env: Env): Promise<Response> {
  const browser = env.BROWSER;
  if (env.MIPI_ENV !== "staging" || browser === undefined) return fail("Not found", 404);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "");
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation && !isSameOriginBrowserRequest(request))
    return fail("Cross-site request refused", 403);
  // Reads too, as core's extension routes do. The page itself may be opened from anywhere as a top-level document (a
  // link, the address bar, the return from Access): it is static markup with no data and no side effect.
  const site = request.headers.get("Sec-Fetch-Site");
  const openedPage =
    path === BROWSER_SPIKE_PREFIX &&
    request.method === "GET" &&
    request.headers.get("Sec-Fetch-Mode") === "navigate" &&
    request.headers.get("Sec-Fetch-Dest") === "document";
  if (!mutation && site !== null && site !== "same-origin" && !openedPage)
    return fail("Cross-site request refused", 403);

  try {
    if (path === BROWSER_SPIKE_PREFIX) {
      if (request.method !== "GET") return fail("Method not allowed", 405);
      const nonce = crypto.randomUUID().replaceAll("-", "");
      return new Response(spikePage(nonce), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-src https://live.browser.run https://*.browser.run; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    if (path === `${BROWSER_SPIKE_PREFIX}/limits`) {
      if (request.method !== "GET") return fail("Method not allowed", 405);
      const limits = await step("limits", () => browser.limits());
      return json({
        maxConcurrentSessions: limits.maxConcurrentSessions,
        activeSessions: limits.activeSessions.length,
        // So a session started before a page reload can still be picked up or closed.
        activeSessionIds: limits.activeSessions.map((s) => s.id),
        allowedBrowserAcquisitions: limits.allowedBrowserAcquisitions,
        usedBrowserTimeSeconds: limits.usedBrowserTimeSeconds ?? null,
      });
    }
    if (path === `${BROWSER_SPIKE_PREFIX}/start`) {
      if (request.method !== "POST") return fail("Method not allowed", 405);
      return await start(browser, request, url.hostname);
    }
    const match = sessionRoute.exec(path);
    if (match === null) return fail("Not found", 404);
    const [, sessionId = "", action] = match;
    switch (action) {
      case "state":
        if (request.method !== "POST") return fail("Method not allowed", 405);
        return await state(browser, sessionId, request);
      case "read":
        if (request.method !== "POST") return fail("Method not allowed", 405);
        return await read(browser, sessionId, request, url.hostname);
      case "live":
        if (request.method !== "POST") return fail("Method not allowed", 405);
        return await live(browser, sessionId, request);
      case "headers":
        if (request.method !== "POST") return fail("Method not allowed", 405);
        return await headers(browser, sessionId, request);
      case "close":
        if (request.method !== "POST") return fail("Method not allowed", 405);
        return await close(browser, sessionId);
      default:
        return fail("Not found", 404);
    }
  } catch (error) {
    // Browser Run's messages name sessions and limits, never a cookie or the Live View link.
    return fail(error instanceof Error ? error.message : String(error), 502);
  }
}

/**
 * Whether a redirect stayed on the login's own site: the same host, or the same host with or without `www.`
 * (`reddit.com` and `www.reddit.com`). Any other host is not, even a subdomain (`accounts.exa.ai` from `exa.ai` is a
 * sign-in host): the baseline and the candidate rule stay on the host the owner asked for.
 */
export function sameSite(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x === "www." + y || y === "www." + x;
}

/** Opens a guarded browser at the login page, takes the cookie baseline and hands it to the owner (spike steps 1–5). */
async function start(browser: BrowserRun, request: Request, ownHost: string): Promise<Response> {
  const body = await readJson(request);
  if (body === undefined) return fail("Send a JSON object");
  const page = publicHttps(text(body["url"]), ownHost);
  if (typeof page === "string") return fail(`Login page: ${page}`);
  const extra = Array.isArray(body["hosts"]) ? body["hosts"] : [];
  const hosts = [page.hostname, ...extra.map((h) => String(h).trim().toLowerCase())].filter(
    (h, i, all) => h !== "" && all.indexOf(h) === i,
  );
  for (const host of hosts) {
    const refused = guardrailRefusal(host, ownHost);
    if (refused !== undefined) return fail(`Allowed host ${host}: ${refused}`);
  }
  if (hosts.length > 50) return fail("Browser Run allows at most 50 hosts");
  const commonCdns = body["commonCdns"] !== false;
  const keepAliveMs = minutes(body["keepAliveMinutes"], 1, 20, 10) * 60_000;
  const handoffMs = minutes(body["handoffMinutes"], 5, 30, 10) * 60_000;
  const linkMs = minutes(body["linkMinutes"], 1, 60, 5) * 60_000;
  const handoff = body["handoff"] !== false;

  const started = Date.now();
  const session = await step("acquire", () =>
    browser.acquire({
      keepAlive: keepAliveMs,
      targets: true,
      recording: false,
      guardrails: {
        allowedDomains: hosts,
        ...(commonCdns ? { allowedDomainSets: ["common-cdns"] } : {}),
      },
    }),
  );
  // From here on, any failure closes the browser: a session nobody holds an id for would run out its keep-alive.
  try {
    // One connection for the whole start: no close-then-reconnect between the page work and the cookies.
    const cdp = await step("connect", () => Cdp.open(browser, session.sessionId));
    try {
      // The tab Chrome has now, not `acquire`'s snapshot of it; a new one when there is none.
      let pages = await step("Target.getTargets", () => pagesOf(cdp));
      if (pages.length === 0) {
        await step("Target.createTarget", () =>
          cdp.send("Target.createTarget", { url: "about:blank" }),
        );
        pages = await step("Target.getTargets", () => pagesOf(cdp));
      }
      const target = pages[0];
      if (target === undefined) throw new Error("Browser Run has no page and made none");
      const tab = await step("attach", async () => {
        try {
          return await cdp.attach(target.id);
        } catch (error) {
          const snapshot = (session.targets ?? []).map((t) => `${t.type}:${t.id}`).join(", ");
          const live = pages.map((p) => p.id).join(", ");
          throw new Error(
            `${error instanceof Error ? error.message : String(error)} (acquire listed [${snapshot}], Chrome lists [${live}])`,
          );
        }
      });
      await step("Page.enable", () => cdp.send("Page.enable", {}, tab));
      const load = cdp.waitFor("Page.loadEventFired", LOAD_WAIT_MS, tab);
      const navigated = await step("Page.navigate", () =>
        cdp.send("Page.navigate", { url: page.toString() }, tab),
      );
      // A guardrail block or DNS failure comes back here, not as a throw: say why Live View shows an error page.
      const navError = typeof navigated["errorText"] === "string" ? navigated["errorText"] : null;
      // A page that failed to navigate fires no load worth waiting 15 s for; `close()` ends the wait.
      const loaded = navError === null && (await load) !== undefined;
      // Where the login page settled (apex → www, `/login` → `/signin`). A fast script redirect can destroy the
      // page's context mid-call: then Chrome's target list says where it is, and the start goes on.
      let href: string | undefined;
      try {
        const evaluated = await cdp.send(
          "Runtime.evaluate",
          { expression: "location.href", returnByValue: true },
          tab,
        );
        const value = (evaluated["result"] as { value?: unknown } | undefined)?.value;
        href = typeof value === "string" ? value : undefined;
      } catch {
        const now = (await pagesOf(cdp).catch(() => [])).find((p) => p.id === target.id);
        href = now?.at;
      }
      const settled = href === undefined ? null : URL.parse(href);
      const settledAt = settled === null ? null : bare(settled.toString());
      const landed =
        settled !== null &&
        settled.protocol === "https:" &&
        sameSite(settled.hostname, page.hostname)
          ? settled
          : page;
      let handoffId: string | null = null;
      if (handoff) {
        // Browser-level with the target named, as Cloudflare's Human in the Loop docs send it. Its Done and Failed
        // buttons are what spike step 4 watches after this connection closes.
        const handed = await step("Cloudflare.handoff", () =>
          cdp.send("Cloudflare.handoff", {
            targetId: target.id,
            instructions: "MiPi spike: sign in, then press Done.",
            timeout: handoffMs,
          }),
        );
        handoffId = typeof handed["handoffId"] === "string" ? handed["handoffId"] : null;
      }
      const baseline = await describe(
        (await step("Storage.getCookies", () => cookiesOf(cdp, target.context))).filter((c) =>
          domainMatches(c, landed.hostname),
        ),
      );
      const view = await step("getLiveView", () =>
        browser.getLiveView(session.sessionId, {
          mode: "tab",
          targetId: target.id,
          expiresInMs: linkMs,
        }),
      );
      return json({
        sessionId: session.sessionId,
        targetId: target.id,
        requested: bare(page.toString()),
        settledAt,
        navError,
        loginUrl: bare(landed.toString()),
        host: landed.hostname,
        guardrails: hosts,
        commonCdns,
        loaded,
        handoffId,
        baseline,
        liveView: view.devtoolsFrontendUrl,
        liveViewExpiresAt: Date.now() + linkMs,
        keepAliveMs,
        startMs: Date.now() - started,
      });
    } finally {
      // Closed on purpose: every later step reconnects, as the real takeover would after a wake.
      cdp.close();
    }
  } catch (error) {
    await browser.closeSession(session.sessionId).catch(() => undefined);
    throw error;
  }
}

/** Where the page is, the handoff, popups, and whether the design's candidate rule would fire (steps 2, 4, 5). */
async function state(browser: BrowserRun, sessionId: string, request: Request): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  const host = text(body["host"]);
  const loginUrl = text(body["loginUrl"]);
  const baseline = Array.isArray(body["baseline"]) ? (body["baseline"] as CookieInfo[]) : [];
  const info = await step("getSession", () => browser.getSession(sessionId));
  if (info === null) return json({ alive: false });

  // One connection for everything below.
  const cdp = await step("connect", () => Cdp.open(browser, sessionId));
  try {
    const pages = await step("Target.getTargets", () => pagesOf(cdp));
    // The tab Start used while it exists; otherwise the first page, flagged (a picked-up session, or an SSO flow that
    // swapped tabs).
    const { page: target, replaced } = pickPage(pages, text(body["targetId"]));
    const cookies = await step("Storage.getCookies", () => cookiesOf(cdp, target?.context));

    let at: string | null = target?.at ?? null;
    let title: string | null = null;
    let pageError: string | null = null;
    let handoffState: Record<string, unknown> | null = null;
    if (target !== undefined) {
      try {
        const tab = await cdp.attach(target.id);
        const evaluated = await cdp.send(
          "Runtime.evaluate",
          { expression: "JSON.stringify([location.href, document.title])", returnByValue: true },
          tab,
        );
        const value = (evaluated["result"] as { value?: unknown } | undefined)?.value;
        if (typeof value === "string") {
          const [href, pageTitle] = JSON.parse(value) as [string, string];
          at = bare(href);
          title = pageTitle.slice(0, 200);
        }
      } catch (error) {
        // Mid-redirect the page's script context can be gone: `at` stays what the target list says.
        pageError = error instanceof Error ? error.message : String(error);
      }
      // Browser-level with the target named: needs no attach, so it answers even when the page script doesn't.
      try {
        handoffState = await cdp.send("Cloudflare.getHandoffState", { targetId: target.id });
      } catch (error) {
        handoffState = { error: error instanceof Error ? error.message : String(error) };
      }
    }
    const hostCookies = host === undefined ? [] : cookies.filter((c) => domainMatches(c, host));
    const described = await describe(hostCookies);
    const changed = changedSince(baseline, described);
    const pageHost = at === null ? null : (URL.parse(at)?.hostname ?? null);
    // Same site, as Start judged it: a sign-in that ends on `www.` after starting on the apex still counts.
    const onLoginHost = host !== undefined && pageHost !== null && sameSite(pageHost, host);
    const onLoginUrl =
      loginUrl !== undefined &&
      at !== null &&
      at.replace(/\/$/, "") === loginUrl.replace(/\/$/, "");
    return json({
      alive: true,
      startedAt: info.startTime ?? null,
      at,
      title,
      pageError,
      targetId: target?.id ?? null,
      targetReplaced: replaced,
      handoff: handoffState,
      pages: pages.map(({ id, at: address }) => ({ id, at: address })),
      cookies: {
        total: cookies.length,
        forHost: described.length,
        otherHosts: [
          ...new Set(cookies.filter((c) => !hostCookies.includes(c)).map((c) => c.domain)),
        ],
        changedSinceBaseline: changed,
      },
      // Revision 5's stage 1: on the login's site, off the login URL, and a host cookie added or changed.
      candidate: onLoginHost && !onLoginUrl && changed.length > 0,
    });
  } finally {
    cdp.close();
  }
}

/**
 * Spike step 1: the cookies the browser holds for the login's host, replayed as MiPi would send them (Worker fetch,
 * `User-Agent: mipi/<version>`, redirects followed on the same host only), optionally after closing the browser.
 */
async function read(
  browser: BrowserRun,
  sessionId: string,
  request: Request,
  ownHost: string,
): Promise<Response> {
  const body = await readJson(request);
  if (body === undefined) return fail("Send a JSON object");
  const first = publicHttps(text(body["readUrl"]), ownHost);
  if (typeof first === "string") return fail(`Read address: ${first}`);
  const expect = text(body["expect"]);
  const loginUrl = text(body["loginUrl"]);
  const asBrowser = body["userAgent"] === "browser";
  const closeFirst = body["close"] === true;

  const wanted = text(body["targetId"]);
  const { captured, browserAgent } = await step("cookies", () =>
    onBrowser(browser, sessionId, async (cdp) => {
      // The sign-in tab's own cookie context.
      const { page: target } = pickPage(await pagesOf(cdp), wanted);
      const cookies = await cookiesOf(cdp, target?.context);
      if (!asBrowser) return { captured: cookies, browserAgent: undefined };
      const version = await cdp.send("Browser.getVersion");
      const agent = version["userAgent"];
      return { captured: cookies, browserAgent: typeof agent === "string" ? agent : undefined };
    }),
  );
  let closed: string | null = null;
  if (closeFirst) {
    closed = (await step("closeSession", () => browser.closeSession(sessionId))).status;
  }

  const now = () => Date.now() / 1000;
  // Only cookies that cover the read's host, as the design's jar keeps: a provider's (Google, GitHub) never goes out.
  const jar: CdpCookie[] = captured.filter((c) => domainMatches(c, first.hostname));
  const hops: { at: string; status: number; sent: string[]; location: string | null }[] = [];
  let url = first;
  let response: Response | undefined;
  let stopped: string | null = null;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const sending = cookiesFor(jar, url, now());
    const headers = new Headers({
      "User-Agent": browserAgent ?? `mipi/${MIPI_VERSION}`,
      Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
    });
    if (sending.length > 0) {
      headers.set("Cookie", sending.map((c) => `${c.name}=${c.value}`).join("; "));
    }
    const asking = url;
    response = await step(`fetch ${bare(asking.toString())}`, () =>
      fetch(asking, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }),
    );
    applySetCookie(jar, response.headers.getSetCookie(), url, now());
    const location = response.headers.get("Location");
    const next =
      response.status >= 300 && response.status < 400 && location !== null
        ? URL.parse(location, url)
        : null;
    hops.push({
      at: bare(url.toString()),
      status: response.status,
      sent: sending.map((c) => c.name),
      location: next === null ? null : bare(next.toString()),
    });
    if (next === null) break;
    await response.body?.cancel().catch(() => undefined);
    // `host`, not `hostname`: a same-name redirect to another port is another origin too.
    if (next.host !== url.host) {
      stopped = `redirects to another host (${next.host}); MiPi stops there`;
      break;
    }
    // Same host is not enough: no step down to http, and the same address rules as the first request.
    const refused =
      next.protocol === "https:" ? refusedUrl(next, [ownHost]) : "it redirects to plain http";
    if (refused !== undefined) {
      stopped = `refused redirect: ${refused}`;
      break;
    }
    if (hop === MAX_HOPS) {
      stopped = `more than ${MAX_HOPS} redirects`;
      break;
    }
    url = next;
  }
  const last = hops.at(-1);
  let page: Record<string, unknown> | null = null;
  if (response !== undefined && stopped === null) {
    const { bytes, cut } = await readCapped(response, MAX_READ_BYTES);
    const html = new TextDecoder().decode(bytes);
    page = {
      contentType: response.headers.get("Content-Type"),
      bytes: bytes.byteLength,
      cut,
      title: /<title[^>]*>([\s\S]{0,200}?)<\/title>/i.exec(html)?.[1]?.trim() ?? null,
      passwordForm: hasPasswordForm(html, "password"),
      personNeeded: personNeeded(html, response.status, response.headers) ?? null,
      expectFound: expect === undefined ? null : html.includes(expect),
    };
  }
  const toLogin =
    loginUrl !== undefined &&
    hops.some(
      (h) => h.location !== null && h.location.replace(/\/$/, "") === loginUrl.replace(/\/$/, ""),
    );
  const verdict = verdictOf({
    stopped,
    toLogin,
    status: last?.status ?? 0,
    page:
      page === null
        ? null
        : {
            personNeeded: page["personNeeded"] !== null,
            passwordForm: page["passwordForm"] === true,
            expectFound: page["expectFound"] as boolean | null,
          },
  });
  return json({
    verdict,
    userAgent: asBrowser ? "browser" : `mipi/${MIPI_VERSION}`,
    closedBrowserFirst: closed,
    captured: {
      total: captured.length,
      forHost: captured.filter((c) => domainMatches(c, first.hostname)).length,
      names: captured.filter((c) => domainMatches(c, first.hostname)).map((c) => c.name),
    },
    hops,
    stopped,
    page,
  });
}

/** What a read's answer says about the session. A challenge is checked first: Cloudflare's comes as a `403`. */
export function verdictOf(read: {
  /** Why the redirects were not followed to the end, or null. */
  readonly stopped: string | null;
  readonly toLogin: boolean;
  readonly status: number;
  readonly page: {
    readonly personNeeded: boolean;
    readonly passwordForm: boolean;
    readonly expectFound: boolean | null;
  } | null;
}): string {
  const { stopped, toLogin, status, page } = read;
  if (page?.personNeeded === true) return "challenged (CAPTCHA, bot check or 2FA)";
  // MiPi stops where the vault would (another host, a refused address): that says nothing yet about the session.
  if (stopped !== null && !toLogin) return `stopped: ${stopped}`;
  if (toLogin || status === 401 || status === 403 || page?.passwordForm === true) {
    return "signed out";
  }
  // A 3xx that wasn't followed (no or bad `Location`) or a 1xx isn't an answer either.
  if (status < 200 || status >= 300) return "error";
  if (page?.expectFound === false) return "unclear: expected text missing";
  if (page?.expectFound === true) return "signed in";
  return "probably signed in (no expected text given)";
}

/** A fresh Live View link (a reconnect after the first one expired). Returned only here. */
/** The page to show: the one given, or the session's first page for a session picked up by id after a reload. */
async function targetOf(
  browser: BrowserRun,
  sessionId: string,
  given: string | undefined,
): Promise<string | undefined> {
  // Checked against Chrome's list every time: a tab the site closed or swapped falls back to the first page.
  const pages = await step("Target.getTargets", () => onBrowser(browser, sessionId, pagesOf));
  return pickPage(pages, given).page?.id;
}

async function live(browser: BrowserRun, sessionId: string, request: Request): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  const targetId = await targetOf(browser, sessionId, text(body["targetId"]));
  const linkMs = minutes(body["linkMinutes"], 1, 60, 5) * 60_000;
  const view = await step("getLiveView", () =>
    browser.getLiveView(sessionId, {
      mode: "tab",
      ...(targetId === undefined ? {} : { targetId }),
      expiresInMs: linkMs,
    }),
  );
  return json({
    liveView: view.devtoolsFrontendUrl,
    liveViewExpiresAt: Date.now() + linkMs,
    targetId: targetId ?? null,
  });
}

/**
 * Spike step 3: whether a Live View page may sit in an iframe. Mints its own one-minute link, so the owner's stays
 * unopened, and reports the frame headers only.
 */
async function headers(
  browser: BrowserRun,
  sessionId: string,
  request: Request,
): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  const targetId = await targetOf(browser, sessionId, text(body["targetId"]));
  const view = await step("getLiveView", () =>
    browser.getLiveView(sessionId, {
      mode: "tab",
      ...(targetId === undefined ? {} : { targetId }),
      expiresInMs: 60_000,
    }),
  );
  const response = await step("fetch Live View", () =>
    fetch(view.devtoolsFrontendUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }),
  );
  await response.body?.cancel().catch(() => undefined);
  const csp = response.headers.get("Content-Security-Policy");
  return json({
    targetId: targetId ?? null,
    status: response.status,
    host: new URL(view.devtoolsFrontendUrl).host,
    xFrameOptions: response.headers.get("X-Frame-Options"),
    frameAncestors:
      csp
        ?.split(";")
        .map((part) => part.trim())
        .find((part) => part.toLowerCase().startsWith("frame-ancestors")) ?? null,
    location: locationOf(response, view.devtoolsFrontendUrl),
  });
}

/** A response's `Location`, resolved against where it was asked, without query or fragment. */
export function locationOf(response: Response, base: string): string | null {
  const location = response.headers.get("Location");
  if (location === null) return null;
  const url = URL.parse(location, base);
  return url === null ? "(not a URL)" : bare(url.toString());
}

/** Closes the browser and reports how long it ran (spike step 7). */
async function close(browser: BrowserRun, sessionId: string): Promise<Response> {
  const before = await step("getSession", () => browser.getSession(sessionId));
  const result = await step("closeSession", () => browser.closeSession(sessionId));
  return json({
    status: result.status,
    ranSeconds:
      before?.startTime === undefined ? null : Math.round((Date.now() - before.startTime) / 1000),
  });
}
