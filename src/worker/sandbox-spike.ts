/**
 * MIPI-25 Spike (a), staging only and temporary: plain headful Chromium in a Cloudflare Container (`MipiSandbox`), with
 * a Live View through noVNC that works on a phone and a desktop. The owner starts it from one page
 * (`GET /api/spike/sandbox`), opens the Live View, and tries the spike's sites by hand. It answers one question before
 * the sandbox is built: is a real browser without Browser Run's bot headers enough?
 *
 * Everything is behind the same owner sign-in as the rest of `/api`. The container gets no secret. Delete this file and
 * its route once the spike's answers are in MIPI-25 and MIPI-118; the `MipiSandbox` class stays for the build.
 */
import { isSameOriginBrowserRequest } from "./auth.ts";

export const SANDBOX_SPIKE_PREFIX = "/api/spike/sandbox";
const VIEW_PREFIX = `${SANDBOX_SPIKE_PREFIX}/view`;

const fail = (error: string, status: number): Response =>
  Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

const json = (body: unknown): Response =>
  Response.json(body, { headers: { "Cache-Control": "no-store" } });

/** The noVNC page, pointed at this route's WebSocket, scaled to the viewer's screen, reconnecting on drops. */
export const LIVE_VIEW_URL = `${VIEW_PREFIX}/vnc.html?path=${VIEW_PREFIX.slice(1)}/websockify&autoconnect=1&resize=scale&reconnect=1&show_dot=1`;

/**
 * Whether a request under the spike's route must be refused as cross-site. Changes need both browser origin signals.
 * The spike page may be opened from anywhere as a top-level document (a link, the address bar, the return from
 * Access): it is static markup with no data and no side effect. The Live View page may be opened directly too (reload,
 * bookmark, a phone bringing back an evicted tab), but not from another site. A browser always sends Origin on a
 * WebSocket handshake, and it must be this site's.
 */
export function crossSiteRefusal(request: Request): boolean {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "");
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation) return !isSameOriginBrowserRequest(request);
  const site = request.headers.get("Sec-Fetch-Site");
  const navigation =
    request.headers.get("Sec-Fetch-Mode") === "navigate" &&
    request.headers.get("Sec-Fetch-Dest") === "document";
  const openedPage =
    navigation &&
    (path === SANDBOX_SPIKE_PREFIX || (path === `${VIEW_PREFIX}/vnc.html` && site === "none"));
  if (site !== null && site !== "same-origin" && !openedPage) return true;
  return (
    request.headers.get("Upgrade")?.toLowerCase() === "websocket" &&
    request.headers.get("Origin") !== url.origin
  );
}

/**
 * An owner's request under `/api/spike/sandbox` (the caller has checked the sign-in). Staging only: production and a
 * lane without the binding answer `404`.
 */
export async function handleSandboxSpike(request: Request, env: Env): Promise<Response> {
  const namespace = env.SANDBOX;
  if (env.MIPI_ENV !== "staging" || namespace === undefined) return fail("Not found", 404);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "");
  if (crossSiteRefusal(request)) return fail("Cross-site request refused", 403);

  const sandbox = namespace.getByName(env.MIPI_OWNER);
  try {
    if (path === SANDBOX_SPIKE_PREFIX) {
      if (request.method !== "GET") return fail("Method not allowed", 405);
      const nonce = crypto.randomUUID().replaceAll("-", "");
      return new Response(spikePage(nonce), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    if (path === `${SANDBOX_SPIKE_PREFIX}/status`) {
      if (request.method !== "GET") return fail("Method not allowed", 405);
      return json(await sandbox.status());
    }
    if (path === `${SANDBOX_SPIKE_PREFIX}/start`) {
      if (request.method !== "POST") return fail("Method not allowed", 405);
      const screen =
        url.searchParams.get("screen") === "phone" ? ("phone" as const) : ("desktop" as const);
      const started = Date.now();
      const status = await sandbox.start(screen);
      return json({ ...status, startMs: Date.now() - started });
    }
    if (path === `${SANDBOX_SPIKE_PREFIX}/stop`) {
      if (request.method !== "POST") return fail("Method not allowed", 405);
      return json(await sandbox.stop());
    }
    if (url.pathname.startsWith(`${VIEW_PREFIX}/`)) {
      const inner = new URL(request.url);
      inner.pathname = url.pathname.slice(VIEW_PREFIX.length);
      const response = await sandbox.fetch(new Request(inner, request));
      if (response.webSocket !== null) return response;
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      headers.set("X-Frame-Options", "DENY");
      headers.set("Referrer-Policy", "no-referrer");
      return new Response(response.body, { status: response.status, headers });
    }
    return fail("Not found", 404);
  } catch (error) {
    console.error("sandbox-spike", String(error));
    return fail(`Sandbox spike failed: ${String(error).slice(0, 300)}`, 502);
  }
}

const SITES = [
  ["plane.nuttydev.space", 'Does Cloudflare\'s "Block AI bots" rule let a plain browser in?'],
  ["reddit.com", "Is a Cloudflare datacenter IP blocked or challenged?"],
  ["github.com", "Browse, sign in; does the session hold?"],
  ["accounts.google.com", "Does Google sign-in accept this browser?"],
] as const;

function spikePage(nonce: string): string {
  const sites = SITES.map(([host, question]) => `<li><b>${host}</b>: ${question}</li>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>MiPi sandbox spike</title>
<style nonce="${nonce}">
body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:1.5rem auto;padding:0 1rem;color:#1a1a1a}
button,a.button{font:inherit;padding:.6rem 1rem;margin:.25rem .25rem .25rem 0;border:1px solid #888;border-radius:.5rem;background:#f4f4f4;color:inherit;text-decoration:none;display:inline-block}
a.button{background:#1a4dcc;color:#fff;border-color:#1a4dcc}
pre{background:#f4f4f4;padding:.75rem;border-radius:.5rem;white-space:pre-wrap}
</style></head><body>
<h1>Sandbox spike (MIPI-25)</h1>
<p>Plain headful Chromium in a Cloudflare Container on staging. Start it, open the Live View, and try each site by
typing it in Chromium's address bar. Record what you see in MIPI-25.</p>
<p><button id="desktop">Start (desktop screen)</button><button id="phone">Start (phone screen)</button><button id="stop">Stop</button></p>
<p><a class="button" href="${LIVE_VIEW_URL}" target="_blank" rel="noopener">Open Live View</a></p>
<pre id="out">Checking…</pre>
<h2>Sites</h2><ol>${sites}</ol>
<p>The screen size is fixed while the container runs: Stop, then Start the other size to switch. The container sleeps
after 10 minutes with no Live View traffic.</p>
<script nonce="${nonce}">
const out = document.getElementById("out");
const show = (v) => { out.textContent = typeof v === "string" ? v : JSON.stringify(v, null, 2); };
const call = async (method, path) => {
  const r = await fetch("${SANDBOX_SPIKE_PREFIX}" + path, { method, headers: { "Content-Type": "application/json" } });
  show(await r.json());
};
const busy = (p) => { show("Working… (a cold start can take a minute)"); p.catch((e) => show(String(e))); };
document.getElementById("desktop").onclick = () => busy(call("POST", "/start?screen=desktop"));
document.getElementById("phone").onclick = () => busy(call("POST", "/start?screen=phone"));
document.getElementById("stop").onclick = () => busy(call("POST", "/stop"));
call("GET", "/status").catch((e) => show(String(e)));
</script></body></html>`;
}
