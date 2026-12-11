/**
 * Web Push's Worker routes (MIPI-134) and the visibility signal: owner-only, same-origin mutations, no-store replies,
 * and the agent's own answers passed on.
 */
import { describe, expect, it } from "vitest";
import { parseClientCommand } from "../src/protocol.ts";
import { handlePush, isPushPath, type PushAgent, withPushHeaders } from "../src/worker/push.ts";

const BASE = "https://mipi.example";
const sameOrigin = { Origin: BASE, "Sec-Fetch-Site": "same-origin" };
const jsonHeaders = { ...sameOrigin, "Content-Type": "application/json" };

function fake() {
  const calls: unknown[][] = [];
  const agent: PushAgent = {
    pushStatus: async () => {
      calls.push(["status"]);
      return { ok: true, value: { enabled: true, subscriptions: [] } };
    },
    pushSubscribe: async (input) => {
      calls.push(["subscribe", input]);
      return { ok: false, status: 400, reason: "The push address isn't https" };
    },
    pushUnsubscribe: async (id) => {
      calls.push(["remove", id]);
      return { ok: true, value: null };
    },
    pushTest: async (id) => {
      calls.push(["test", id]);
      return { ok: true, value: { devices: 2 } };
    },
  };
  return { calls, agent: () => agent };
}

const call = (path: string, init: RequestInit = {}, agent = fake()) =>
  handlePush(new Request(`${BASE}${path}`, init), path, agent.agent).then(withPushHeaders);

describe("Web Push routes", () => {
  it("are core's own /api/push subtree", () => {
    expect(isPushPath("/api/push")).toBe(true);
    expect(isPushPath("/api/push/config")).toBe(true);
    expect(isPushPath("/api/pushes")).toBe(false);
  });

  it("answer the config, pass a subscription and its refusal on, remove and test, all no-store", async () => {
    const agent = fake();
    const config = await call("/api/push/config", {}, agent);
    expect(config.status).toBe(200);
    expect(config.headers.get("Cache-Control")).toBe("no-store");
    expect(await config.json()).toEqual({ enabled: true, subscriptions: [] });

    const subscribe = await call(
      "/api/push/subscriptions",
      { method: "POST", headers: jsonHeaders, body: JSON.stringify({ endpoint: "http://x" }) },
      agent,
    );
    expect(subscribe.status).toBe(400);
    expect(await subscribe.json()).toEqual({ error: "The push address isn't https" });

    expect(
      (
        await call(
          "/api/push/subscriptions/wps_1",
          { method: "DELETE", headers: sameOrigin },
          agent,
        )
      ).status,
    ).toBe(204);
    const test = await call(
      "/api/push/test",
      { method: "POST", headers: jsonHeaders, body: "{}" },
      agent,
    );
    expect(await test.json()).toEqual({ devices: 2 });
    expect(agent.calls).toEqual([
      ["status"],
      ["subscribe", { endpoint: "http://x" }],
      ["remove", "wps_1"],
      ["test", undefined],
    ]);
  });

  it("refuse a cross-site mutation, a wrong method, bad JSON and an unknown path without asking the agent", async () => {
    const agent = fake();
    expect(
      (
        await call(
          "/api/push/subscriptions",
          {
            method: "POST",
            headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
            body: "{}",
          },
          agent,
        )
      ).status,
    ).toBe(403);
    expect(
      (await call("/api/push/config", { method: "POST", headers: sameOrigin }, agent)).status,
    ).toBe(405);
    expect(
      (
        await call(
          "/api/push/subscriptions",
          { method: "POST", headers: jsonHeaders, body: "{" },
          agent,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          "/api/push/test",
          { method: "POST", headers: jsonHeaders, body: '{"id":5}' },
          agent,
        )
      ).status,
    ).toBe(400);
    expect((await call("/api/push/other", {}, agent)).status).toBe(404);
    expect(agent.calls).toEqual([]);
  });

  it("rejects cross-site config reads, malformed device IDs, and unsuitable POST bodies", async () => {
    const agent = fake();
    const read = await call(
      "/api/push/config",
      { headers: { "Sec-Fetch-Site": "cross-site" } },
      agent,
    );
    expect(read.status).toBe(403);
    const remove = await call(
      "/api/push/subscriptions/%E0",
      { method: "DELETE", headers: sameOrigin },
      agent,
    );
    expect(remove.status).toBe(400);
    for (const path of ["/api/push/subscriptions", "/api/push/test"]) {
      const plain = await call(path, { method: "POST", headers: sameOrigin, body: "{}" }, agent);
      expect(plain.status).toBe(415);
      const large = await call(
        path,
        { method: "POST", headers: jsonHeaders, body: " ".repeat(8193) },
        agent,
      );
      expect(large.status).toBe(413);
    }
    expect(agent.calls).toEqual([]);
  });

  it("returns a generic 503 when the agent cannot answer", async () => {
    const agent = fake().agent();
    agent.pushStatus = async () => {
      throw new Error("internal error");
    };
    const response = await call("/api/push/config", {}, { calls: [], agent: () => agent });
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "The agent's notifications are unavailable" });
  });
});

describe("the visibility signal (MIPI-134)", () => {
  it("is a request-less command with a boolean", () => {
    expect(
      parseClientCommand(JSON.stringify({ type: "presence.visible", visible: false })),
    ).toEqual({
      type: "presence.visible",
      visible: false,
    });
    expect(() =>
      parseClientCommand(JSON.stringify({ type: "presence.visible", visible: "no" })),
    ).toThrow(/boolean/);
  });
});
