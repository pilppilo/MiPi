import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LIVE_VIEW_URL } from "../src/worker/sandbox-spike.ts";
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
