/**
 * The page for the MIPI-118 sign-in spike (`browser-spike.ts`): one form per spike step, results shown as JSON.
 * Temporary, staging only; deleted with the harness. Everything it shows comes from same-origin `fetch` calls.
 */

const STYLE = `
body{font:14px/1.45 system-ui,sans-serif;max-width:920px;margin:24px auto;padding:0 16px;color:#1d1d1f;background:#fafafa}
h1{font-size:20px}h2{font-size:15px;margin:22px 0 6px}
fieldset{border:1px solid #ddd;border-radius:8px;padding:10px 14px;margin:0 0 12px;background:#fff}
label{display:block;margin:4px 0}input[type=text],input[type=number]{width:100%;box-sizing:border-box;padding:6px;border:1px solid #ccc;border-radius:6px}
input[type=number]{width:90px}button{margin:6px 6px 0 0;padding:6px 12px;border-radius:6px;border:1px solid #888;background:#fff;cursor:pointer}
pre{background:#111;color:#eee;padding:10px;border-radius:8px;overflow:auto;max-height:420px;font-size:12px}
.note{color:#666;font-size:12px}#link a{word-break:break-all}iframe{width:100%;height:640px;border:1px solid #ccc;border-radius:8px;margin-top:8px}
`;

const SCRIPT = `
const $ = (id) => document.getElementById(id);
// What the later steps send back: never the Live View link, which lives only in the link below.
let current = null;
let liveView = null;
const show = (value) => { $("out").textContent = JSON.stringify(value, null, 2); };
const clearView = () => { liveView = null; $("link").replaceChildren(); $("frame").replaceChildren(); };
// One call at a time: a second Start while one runs would leave a browser nobody holds.
const call = async (path, body) => {
  const buttons = [...document.querySelectorAll("button")];
  buttons.forEach((b) => { b.disabled = true; });
  const started = performance.now();
  try {
    const response = await fetch("/api/spike/browser" + path, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({ error: "not JSON" }));
    data.httpStatus = response.status;
    data.roundTripMs = Math.round(performance.now() - started);
    return data;
  } catch (error) {
    return { error: "network: " + String(error), roundTripMs: Math.round(performance.now() - started) };
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
};
const sessionPath = (action) => "/sessions/" + encodeURIComponent(current.sessionId) + "/" + action;
const need = () => { if (current === null) { show({ error: "Start a browser first" }); return false; } return true; };
const setLink = (url, expiresAt) => {
  liveView = url;
  const a = document.createElement("a");
  a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = "Open Live View (take over)";
  $("link").replaceChildren(a, document.createTextNode(" — opens until " + new Date(expiresAt).toLocaleTimeString()));
};
const keepTarget = (data) => { if (current !== null && data.targetId) current.targetId = data.targetId; };
$("start").onclick = async () => {
  clearView();
  const hosts = $("hosts").value.split(/[\\s,]+/).filter(Boolean);
  const data = await call("/start", {
    url: $("url").value, hosts, commonCdns: $("cdns").checked, handoff: $("handoff").checked,
    keepAliveMinutes: Number($("keep").value), handoffMinutes: Number($("wait").value), linkMinutes: Number($("linkmin").value),
  });
  const { liveView: link, ...rest } = data;
  show(rest);
  if (data.sessionId) {
    const previousHost = current === null ? null : current.host;
    current = { sessionId: data.sessionId, targetId: data.targetId, host: data.host, loginUrl: data.loginUrl, baseline: data.baseline };
    $("session").value = data.sessionId;
    setLink(link, data.liveViewExpiresAt);
    // A new site gets a fresh read address and expected text, so one site's settings never test another.
    if (!$("readUrl").value || previousHost !== data.host) {
      $("readUrl").value = "https://" + data.host + "/";
      $("expect").value = "";
    }
  }
};
$("pick").onclick = () => {
  const id = $("session").value.trim();
  if (!id) { show({ error: "Paste a session id (Browser Run usage lists the active ones)" }); return; }
  clearView();
  // Picked up after a reload: no baseline or login URL, so "candidate" can't be judged; the rest works.
  current = { sessionId: id, targetId: undefined, host: undefined, loginUrl: undefined, baseline: [] };
  show({ ok: true, note: "Session picked up. Use New Live View link to take over again." });
};
$("state").onclick = async () => {
  if (!need()) return;
  const data = await call(sessionPath("state"), {
    targetId: current.targetId, host: current.host, loginUrl: current.loginUrl, baseline: current.baseline,
  });
  keepTarget(data);
  show(data);
};
$("relink").onclick = async () => {
  if (!need()) return;
  const data = await call(sessionPath("live"), { targetId: current.targetId, linkMinutes: Number($("linkmin").value) });
  keepTarget(data);
  if (data.liveView) { setLink(data.liveView, data.liveViewExpiresAt); show({ ok: true }); } else show(data);
};
$("inline").onclick = () => {
  if (!need() || liveView === null) return;
  const frame = document.createElement("iframe");
  frame.src = liveView;
  $("frame").replaceChildren(frame);
};
$("headers").onclick = async () => {
  if (!need()) return;
  const data = await call(sessionPath("headers"), { targetId: current.targetId });
  keepTarget(data);
  show(data);
};
$("read").onclick = async () => {
  if (!need()) return;
  const closing = $("closeFirst").checked;
  const data = await call(sessionPath("read"), {
    readUrl: $("readUrl").value, expect: $("expect").value, loginUrl: current.loginUrl, targetId: current.targetId,
    userAgent: $("asBrowser").checked ? "browser" : "mipi", close: closing,
  });
  // The browser is gone once a read closed it: so is its Live View.
  if (closing && data.closedBrowserFirst) clearView();
  show(data);
};
$("close").onclick = async () => { if (!need()) return; clearView(); show(await call(sessionPath("close"), {})); };
$("limits").onclick = async () => show(await call("/limits"));
`;

const escapeAttribute = (value: string): string => value.replace(/[^A-Za-z0-9]/g, "");

export function spikePage(nonce: string): string {
  const n = escapeAttribute(nonce);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MiPi browser sign-in spike (MIPI-118)</title><style nonce="${n}">${STYLE}</style></head>
<body>
<h1>Browser sign-in spike (MIPI-118, staging only)</h1>
<p class="note">Nothing here is saved. Cookie values never leave the Worker: you see names and short digests. The Live View link appears only below, once per mint.</p>

<h2>1. Start a browser at the login page</h2>
<fieldset>
<label>Login page<input type="text" id="url" placeholder="https://www.reddit.com/login"></label>
<label>Extra allowed hosts (sign-in providers, the site's own subdomains), space or comma separated<input type="text" id="hosts" placeholder="reddit.com *.reddit.com *.redditstatic.com accounts.google.com"></label>
<p class="note"><code>*.reddit.com</code> does not cover <code>reddit.com</code> itself: list both.</p>
<label><input type="checkbox" id="cdns" checked> Allow common CDNs</label>
<label><input type="checkbox" id="handoff" checked> Send Cloudflare.handoff (shows Done / Failed in Live View)</label>
<label>Keep alive (min, 1–20) <input type="number" id="keep" value="10"> Handoff wait (min, 5–30) <input type="number" id="wait" value="10"> Link opens for (min, 1–60) <input type="number" id="linkmin" value="5"></label>
<button id="start">Start</button>
</fieldset>
<fieldset>
<label>Session id (filled by Start; paste one from Browser Run usage to pick it up after a reload)<input type="text" id="session"></label>
<button id="pick">Use this session</button>
</fieldset>
<p id="link"></p>

<h2>2. While signing in</h2>
<fieldset>
<button id="state">Check state</button>
<button id="relink">New Live View link</button>
<button id="inline">Try Live View inside this page</button>
<button id="headers">Frame headers (step 3)</button>
<p class="note">Check state shows where the page is, the handoff state, any popup pages, the host cookies changed since the start, and whether the design's "candidate" rule would fire. Use it at a provider screen and after Cancel (step 2).</p>
<div id="frame"></div>
</fieldset>

<h2>3. Replay the cookies over plain HTTP (step 1)</h2>
<fieldset>
<label>Signed-in page to read<input type="text" id="readUrl" placeholder="https://www.reddit.com/api/v1/me.json"></label>
<p class="note">Best is an address that answers with your account data, like Reddit's <code>/api/v1/me.json</code>: apps that build their pages in the browser (Plane, Kaneo, Exa, OpenRouter) send an empty shell to a plain request, signed in or not.</p>
<label>Text that only appears when signed in (your username, say)<input type="text" id="expect"></label>
<label><input type="checkbox" id="closeFirst" checked> Close the browser first</label>
<label><input type="checkbox" id="asBrowser"> Send the browser's User-Agent instead of mipi/&lt;version&gt;</label>
<button id="read">Read</button>
<p class="note">Untick "Close the browser first" to compare several reads (MiPi's User-Agent vs the browser's) before closing.</p>
</fieldset>

<h2>4. Finish</h2>
<fieldset><button id="close">Close browser</button> <button id="limits">Browser Run usage</button></fieldset>

<h2>Result</h2>
<pre id="out">(nothing yet)</pre>
<script nonce="${n}">${SCRIPT}</script>
</body></html>`;
}
