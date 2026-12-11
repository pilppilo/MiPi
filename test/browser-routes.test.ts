/**
 * Settings → Browser's routes (MIPI-118 PR 3b): `/api/browser` behind the owner's sign-in, its cross-site rules, and
 * the Live View's address and its bridge. The test Worker is the production lane: no `SANDBOX` binding, so no backend.
 */
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BROWSER_VIEW_ONLY_HEADER } from "../src/agent/browser.ts";
import { crossSiteRefusal, handleBrowser } from "../src/worker/browser.ts";
import { sandboxLiveView } from "../src/extensions/optional/cloudflare-sandbox/backend.ts";
import {
  closeReason,
  closeSockets,
  isViewerInput,
} from "../src/extensions/optional/cloudflare-sandbox/sandbox-do.ts";
import type { SandboxBrowser } from "../src/extensions/optional/cloudflare-sandbox/browser-rpc.ts";
import type { BrowserView } from "../src/lib/browser.ts";
import { withSpikeToken } from "./spike.ts";

const ORIGIN = "https://example.com";
const same = { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" };

describe("/api/browser", () => {
  it("is behind the owner's sign-in", async () => {
    for (const path of ["/api/browser", "/api/browser/settings", "/api/browser/view/websockify"]) {
      const response = await exports.default.fetch(`${ORIGIN}${path}`);
      expect(response.status, path).toBe(401);
      await response.body?.cancel();
    }
  });

  it("retired both spike pages", async () => {
    for (const path of [
      "/api/spike/sandbox",
      "/api/spike/browser",
      "/api/spike/sandbox/view/vnc.html",
    ]) {
      const response = await exports.default.fetch(withSpikeToken(`${ORIGIN}${path}`));
      expect(response.status, path).toBe(404);
      await response.body?.cancel();
    }
  });

  it("shows the browser off, with no backend on a lane without one, and is never cached", async () => {
    const response = await exports.default.fetch(withSpikeToken(`${ORIGIN}/api/browser`));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const view = (await response.json()) as BrowserView;
    expect(view.settings).toEqual({ backend: "off", hoursPerMonth: 50, screen: "desktop" });
    expect(view.backends).toEqual([]);
    expect(view.status).toEqual({ kind: "off" });
    expect(view.meter).toMatchObject({
      usedSeconds: 0,
      limitHours: 50,
      percent: 0,
      overCap: false,
    });
  });

  it("checks the settings it is sent", async () => {
    const put = (body: unknown) =>
      exports.default.fetch(
        withSpikeToken(`${ORIGIN}/api/browser/settings`, {
          method: "PUT",
          headers: { ...same, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    for (const body of [
      {},
      { hoursPerMonth: 0 },
      { hoursPerMonth: 745 },
      { hoursPerMonth: 1.5 },
      { screen: "tablet" },
      { backend: "Bad Id" },
      { other: true },
    ]) {
      const response = await put(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      await response.body?.cancel();
    }
    // A backend that doesn't run on this lane.
    const missing = await put({ backend: "sandbox" });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toContain(
      "doesn't run on this MiPi",
    );
    // Hours and screen save, and the browser stays off.
    const saved = await put({ hoursPerMonth: 20, screen: "phone" });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as BrowserView).settings).toEqual({
      backend: "off",
      hoursPerMonth: 20,
      screen: "phone",
    });
  });

  it("refuses to start or show a Live View while the browser is off", async () => {
    for (const path of ["/api/browser/start", "/api/browser/live-view"]) {
      const response = await exports.default.fetch(
        withSpikeToken(`${ORIGIN}${path}`, { method: "POST", headers: same }),
      );
      expect(response.status, path).toBe(409);
      await response.body?.cancel();
    }
    const view = await exports.default.fetch(
      withSpikeToken(`${ORIGIN}/api/browser/view/vnc.html`, {
        headers: { "Sec-Fetch-Site": "same-origin" },
      }),
    );
    expect(view.status).toBe(409);
    await view.body?.cancel();
  });

  it("refuses a change from another site", async () => {
    const response = await exports.default.fetch(
      withSpikeToken(`${ORIGIN}/api/browser/stop`, {
        method: "POST",
        headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      }),
    );
    expect(response.status).toBe(403);
    await response.body?.cancel();
  });
});

describe("/api/browser: cross-site rules", () => {
  const at = (path: string, headers: Record<string, string>, method = "GET") =>
    new Request(`https://mipi.example${path}`, { method, headers });
  const navigate = (site: string) => ({
    "Sec-Fetch-Site": site,
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "document",
  });
  const view = "/api/browser/view/vnc.html";
  const socket = "/api/browser/view/websockify";

  it("reads the settings only from MiPi's own page", () => {
    expect(crossSiteRefusal(at("/api/browser", { "Sec-Fetch-Site": "same-origin" }))).toBe(false);
    expect(crossSiteRefusal(at("/api/browser", { "Sec-Fetch-Site": "cross-site" }))).toBe(true);
    expect(crossSiteRefusal(at("/api/browser", navigate("none")))).toBe(true);
  });

  it("serves the browser's view only inside MiPi's own page: not opened on its own, or from another site (PR 3c)", () => {
    expect(crossSiteRefusal(at(view, navigate("same-origin")))).toBe(false);
    expect(
      crossSiteRefusal(at(view, { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "iframe" })),
    ).toBe(false);
    // A reload, a bookmark or a typed address: the Workbench is the only way in now.
    expect(crossSiteRefusal(at(view, navigate("none")))).toBe(true);
    expect(crossSiteRefusal(at(view, navigate("cross-site")))).toBe(true);
    expect(crossSiteRefusal(at(view, navigate("same-site")))).toBe(true);
    // A request with no fetch metadata at all isn't from MiPi's page either.
    expect(crossSiteRefusal(at(view, {}))).toBe(true);
  });

  it("refuses a WebSocket without this site's Origin", () => {
    const upgrade = { Upgrade: "websocket", "Sec-Fetch-Site": "same-origin" };
    expect(crossSiteRefusal(at(socket, { ...upgrade, Origin: "https://mipi.example" }))).toBe(
      false,
    );
    expect(crossSiteRefusal(at(socket, { ...upgrade, Origin: "https://evil.example" }))).toBe(true);
    expect(crossSiteRefusal(at(socket, { Upgrade: "websocket" }))).toBe(true);
  });

  it("needs both origin signals to change anything", () => {
    const both = { Origin: "https://mipi.example", "Sec-Fetch-Site": "same-origin" };
    expect(crossSiteRefusal(at("/api/browser/start", both, "POST"))).toBe(false);
    expect(
      crossSiteRefusal(at("/api/browser/start", { Origin: "https://mipi.example" }, "POST")),
    ).toBe(true);
    expect(
      crossSiteRefusal(at("/api/browser/settings", { "Sec-Fetch-Site": "same-origin" }, "PUT")),
    ).toBe(true);
  });
});

describe("the Live View", () => {
  /** Serves one request for the view through `handleBrowser`, with the owner watching or in control. */
  async function serveView(takenOver: boolean, headers: Record<string, string> = {}) {
    let forwarded: Headers | undefined;
    const view = {
      entry: (prefix: string) => `${prefix}/vnc.html`,
      fetch: async (request: Request) => {
        forwarded = request.headers;
        return new Response("<html></html>", {
          headers: {
            "Content-Type": "text/html",
            "Set-Cookie": "planted=1; Path=/",
            "X-Frame-Options": "ALLOWALL",
          },
        });
      },
      viewOnly: async () => {},
    };
    const agent = (() => ({
      browserViewBackend: async () => ({ id: "box", takenOver }),
    })) as unknown as Parameters<typeof handleBrowser>[2];
    const url = `${ORIGIN}/api/browser/view/vnc.html`;
    const response = await handleBrowser(
      new Request(url, { headers: { ...same, Cookie: "owner=secret", ...headers } }),
      new URL(url),
      agent,
      (id) => (id === "box" ? view : undefined),
    );
    await response.body?.cancel();
    return { response, forwarded: forwarded! };
  }

  it("never lets the backend set a cookie on MiPi's origin, and strips the owner's credentials", async () => {
    const { response, forwarded } = await serveView(false);
    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(forwarded.get("Cookie")).toBeNull();
  });

  it("may be framed by MiPi's own page only (PR 3c)", async () => {
    const { response } = await serveView(false);
    expect(response.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'self'");
    expect(response.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
  });

  it("marks the view view-only while the owner watches, and only the Worker can say otherwise (PR 3c)", async () => {
    // Watching: marked, whatever the request claimed.
    let served = await serveView(false, { [BROWSER_VIEW_ONLY_HEADER]: "0" });
    expect(served.forwarded.get(BROWSER_VIEW_ONLY_HEADER)).toBe("1");
    // In control: not marked, and a copy the request carried is dropped.
    served = await serveView(true, { [BROWSER_VIEW_ONLY_HEADER]: "1" });
    expect(served.forwarded.get(BROWSER_VIEW_ONLY_HEADER)).toBeNull();
  });

  it("gives the viewer input only once the owner takes over", () => {
    const view = sandboxLiveView(() => ({}) as SandboxBrowser);
    expect(view.entry("/api/browser/view", { viewOnly: true })).toContain("&view_only=1");
    expect(view.entry("/api/browser/view")).not.toContain("view_only");
  });

  it("points its WebSocket back through the same route", () => {
    const entry = sandboxLiveView(() => ({}) as SandboxBrowser).entry("/api/browser/view");
    const url = new URL(entry, "https://example.com");
    expect(url.pathname).toBe("/api/browser/view/vnc.html");
    expect(url.searchParams.get("path")).toBe("api/browser/view/websockify");
    expect(url.searchParams.get("resize")).toBe("scale");
  });

  it("counts only the owner's keys, pointer and clipboard as activity, not screen update requests", () => {
    const frame = (...bytes: number[]) => new Uint8Array(bytes).buffer;
    expect(isViewerInput(frame(4, 1, 0, 0))).toBe(true);
    expect(isViewerInput(frame(5, 0, 0, 10, 0, 20))).toBe(true);
    expect(isViewerInput(frame(6, 0, 0, 0))).toBe(true);
    // QEMU's extended key event (255, sub-type 0): a key too, so a watching viewer can't type through it.
    expect(isViewerInput(frame(255, 0, 0, 1, 0, 0, 0, 0x61, 0, 0, 0, 0x1e))).toBe(true);
    expect(isViewerInput(frame(3, 1, 0, 0, 0, 0, 5, 0, 4, 0))).toBe(false);
    expect(isViewerInput(frame(2, 0))).toBe(false);
    expect(isViewerInput(frame())).toBe(false);
    expect(isViewerInput("text")).toBe(false);
  });

  it("finds input behind an update request in one frame, and reads past encodings and the clipboard", () => {
    const frame = (...bytes: number[]) => new Uint8Array(bytes).buffer;
    const update = [3, 1, 0, 0, 0, 0, 5, 0, 4, 0];
    const key = [4, 1, 0, 0, 0, 0, 0, 0x61];
    const pointer = [5, 0, 0, 10, 0, 20];
    // SetEncodings with two encodings: 4 + 2 × 4 bytes.
    const encodings = [2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 1];
    expect(isViewerInput(frame(...update, ...key))).toBe(true);
    expect(isViewerInput(frame(...update, ...update, ...pointer))).toBe(true);
    expect(isViewerInput(frame(...encodings, ...update, ...pointer))).toBe(true);
    expect(isViewerInput(frame(...update, ...update))).toBe(false);
    expect(isViewerInput(frame(...encodings, ...update))).toBe(false);
    // The handshake ("RFB 003.008\n", a security type, ClientInit) is no input.
    expect(isViewerInput(new TextEncoder().encode("RFB 003.008\n").buffer)).toBe(false);
    expect(isViewerInput(frame(1))).toBe(false);
  });
});

describe("the Live View bridge, closing", () => {
  /** A socket that refuses what the runtime refuses: a code that can't be sent or a reason over 123 bytes. */
  const socket = () => {
    const closes: { code?: number; reason?: string }[] = [];
    return {
      closes,
      close(code?: number, reason?: string) {
        const sendable = code === undefined || code === 1000 || (code >= 3000 && code <= 4999);
        if (!sendable) throw new TypeError(`Invalid close code ${String(code)}`);
        if (new TextEncoder().encode(reason ?? "").length > 123) throw new SyntaxError("Too long");
        closes.push({ code, reason });
      },
    };
  };

  it("passes on a code and reason that can be sent", () => {
    const [a, b] = [socket(), socket()];
    closeSockets([a, b], 4000, "bye");
    expect(a.closes).toEqual([{ code: 4000, reason: "bye" }]);
    expect(b.closes).toEqual([{ code: 4000, reason: "bye" }]);
  });

  it("still closes both ends when the code can't be sent", () => {
    for (const code of [1005, 1006, 1015, 1004, 2999]) {
      const [a, b] = [socket(), socket()];
      closeSockets([a, b], code, "gone");
      expect(a.closes, String(code)).toHaveLength(1);
      expect(b.closes, String(code)).toHaveLength(1);
      expect(a.closes[0]?.code, String(code)).toBe(1000);
    }
  });

  it("cuts a long reason at a character boundary", () => {
    const long = "é".repeat(100);
    const cut = closeReason(long);
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(123);
    expect(cut).toBe("é".repeat(61));
    const [a, b] = [socket(), socket()];
    closeSockets([a, b], 4000, long);
    expect(a.closes).toEqual([{ code: 4000, reason: cut }]);
    expect(b.closes).toEqual([{ code: 4000, reason: cut }]);
  });

  it("closes the other end when one is already closed", () => {
    const closed = {
      close() {
        throw new TypeError("WebSocket already closed");
      },
    };
    const open = socket();
    closeSockets([closed, open], 1000, "done");
    expect(open.closes).toEqual([{ code: 1000, reason: "done" }]);
  });
});
