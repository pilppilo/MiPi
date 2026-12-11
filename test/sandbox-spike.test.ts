import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { crossSiteRefusal, LIVE_VIEW_URL } from "../src/worker/sandbox-spike.ts";
import {
  closeReason,
  closeSockets,
} from "../src/extensions/optional/cloudflare-sandbox/sandbox-do.ts";
import { withSpikeToken } from "./spike.ts";

describe("MIPI-25 Spike (a): routes", () => {
  it("is behind the owner's sign-in", async () => {
    for (const path of ["/api/spike/sandbox", "/api/spike/sandbox/view/websockify"]) {
      const response = await exports.default.fetch(`https://example.com${path}`);
      expect(response.status, path).toBe(401);
      await response.body?.cancel();
    }
  });

  it("does not exist outside staging", async () => {
    // The test Worker is the production lane: no sandbox binding, `MIPI_ENV` production.
    for (const path of [
      "/api/spike/sandbox",
      "/api/spike/sandbox/status",
      "/api/spike/sandbox/view/vnc.html",
    ]) {
      const response = await exports.default.fetch(withSpikeToken(`https://example.com${path}`));
      expect(response.status, path).toBe(404);
      await response.body?.cancel();
    }
  });

  it("points the Live View's WebSocket back through the same route", () => {
    const url = new URL(LIVE_VIEW_URL, "https://example.com");
    expect(url.pathname).toBe("/api/spike/sandbox/view/vnc.html");
    expect(url.searchParams.get("path")).toBe("api/spike/sandbox/view/websockify");
    expect(url.searchParams.get("resize")).toBe("scale");
  });
});

describe("MIPI-25 Spike (a): cross-site rules", () => {
  const at = (path: string, headers: Record<string, string>, method = "GET") =>
    new Request(`https://mipi.example${path}`, { method, headers });
  const navigate = (site: string) => ({
    "Sec-Fetch-Site": site,
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "document",
  });
  const view = "/api/spike/sandbox/view/vnc.html";
  const socket = "/api/spike/sandbox/view/websockify";

  it("opens the spike page from anywhere", () => {
    expect(crossSiteRefusal(at("/api/spike/sandbox", navigate("cross-site")))).toBe(false);
  });

  it("lets the Live View page be reloaded or bookmarked, but not opened from another site", () => {
    expect(crossSiteRefusal(at(view, navigate("same-origin")))).toBe(false);
    expect(crossSiteRefusal(at(view, navigate("none")))).toBe(false);
    expect(crossSiteRefusal(at(view, navigate("cross-site")))).toBe(true);
    expect(crossSiteRefusal(at(view, navigate("same-site")))).toBe(true);
  });

  it("refuses a WebSocket without this site's Origin", () => {
    const upgrade = { Upgrade: "websocket", "Sec-Fetch-Site": "same-origin" };
    expect(crossSiteRefusal(at(socket, { ...upgrade, Origin: "https://mipi.example" }))).toBe(
      false,
    );
    expect(crossSiteRefusal(at(socket, { ...upgrade, Origin: "https://evil.example" }))).toBe(true);
    expect(crossSiteRefusal(at(socket, { Upgrade: "websocket" }))).toBe(true);
  });

  it("needs both origin signals to start or stop", () => {
    const same = { Origin: "https://mipi.example", "Sec-Fetch-Site": "same-origin" };
    expect(crossSiteRefusal(at("/api/spike/sandbox/start", same, "POST"))).toBe(false);
    expect(
      crossSiteRefusal(at("/api/spike/sandbox/start", { Origin: "https://mipi.example" }, "POST")),
    ).toBe(true);
  });
});

describe("MIPI-25 Spike (a): closing the Live View bridge", () => {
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
