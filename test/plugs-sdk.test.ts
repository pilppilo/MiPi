/**
 * Plugs on the official MCP client (MIPI-261): what the client does by itself that MiPi must not let through (a listening
 * stream, a wait for an answer that never comes), what it is stricter about than the services MiPi uses today, and what it
 * brings (MCP 2026-07-28). Signing in is MiPi's own: `plugs-sign-in.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import type { McpHttpReply, McpPost } from "../src/extensions/optional/plugs/mcp.ts";
import { probeAuth } from "../src/extensions/optional/plugs/ops.ts";
import {
  forgetSession,
  listTools,
  mcpRequest,
} from "../src/extensions/optional/plugs/sdk/mcp-client.ts";

const URL_ = "https://mcp.sdk.example/mcp";

type Rpc = {
  readonly id?: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
};
type Seen = { readonly rpc: Rpc; readonly headers: Readonly<Record<string, string>> };

const json = (rpc: Rpc, answer: Record<string, unknown>, headers: [string, string][] = []) =>
  ({
    kind: "response",
    status: 200,
    headers: [["content-type", "application/json"], ...headers],
    body: JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...answer }),
    cut: false,
  }) satisfies McpHttpReply;

const status = (code: number, headers: [string, string][] = []): McpHttpReply => ({
  kind: "response",
  status: code,
  headers,
  body: "",
  cut: false,
});

/** A 2025 server, with a session or without one; `answer` takes what isn't the handshake. */
function older(
  answer: (rpc: Rpc) => McpHttpReply,
  options: { readonly session?: string } = { session: "s-1" },
) {
  const seen: Seen[] = [];
  const post: McpPost = async (body, headers) => {
    const rpc = JSON.parse(body) as Rpc;
    seen.push({ rpc, headers });
    if (rpc.method === "server/discover") return status(400);
    if (rpc.method === "notifications/initialized") return status(202);
    if (rpc.method !== "initialize") return answer(rpc);
    return json(
      rpc,
      { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } },
      options.session === undefined ? [] : [["mcp-session-id", options.session]],
    );
  };
  return { post, seen, methods: () => seen.map(({ rpc }) => rpc.method) };
}

const tools = (rpc: Rpc) => json(rpc, { result: { tools: [{ name: "a" }] } });

describe("MCP requests on the official client", () => {
  it("lists the real tools on a kept session, and never opens the listening stream", async () => {
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    try {
      const server = older(tools);
      forgetSession("kept");
      for (let round = 0; round < 3; round++) {
        expect(await listTools("kept", URL_, server.post)).toMatchObject({
          kind: "tools",
          tools: [{ name: "a" }],
        });
      }
      expect(server.methods()).toEqual([
        "server/discover",
        "initialize",
        "notifications/initialized",
        "tools/list",
        "tools/list",
        "tools/list",
      ]);
      expect(server.seen.at(-1)!.headers).toMatchObject({
        "mcp-session-id": "s-1",
        "mcp-protocol-version": "2025-06-18",
      });
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shakes hands once with a server that gives no session", async () => {
    const server = older(tools, {});
    forgetSession("stateless");
    await listTools("stateless", URL_, server.post);
    await listTools("stateless", URL_, server.post);
    expect(server.methods().filter((method) => method === "initialize")).toHaveLength(1);
    expect(server.seen.at(-1)!.headers).not.toHaveProperty("mcp-session-id");
  });

  it("speaks MCP 2026-07-28 with a server that does, asking what it can do only once", async () => {
    const seen: Seen[] = [];
    const post: McpPost = async (body, headers) => {
      const rpc = JSON.parse(body) as Rpc;
      seen.push({ rpc, headers });
      if (rpc.method === "server/discover") {
        return json(rpc, {
          result: {
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            ttlMs: 0,
            cacheScope: "private",
          },
        });
      }
      return json(rpc, {
        result: {
          resultType: "complete",
          tools: [{ name: "new", inputSchema: { type: "object" } }],
          ttlMs: 0,
          cacheScope: "private",
        },
      });
    };
    forgetSession("modern");
    for (let round = 0; round < 2; round++) {
      expect(await listTools("modern", URL_, post)).toMatchObject({
        kind: "tools",
        protocolVersion: "2026-07-28",
        tools: [{ name: "new", inputSchema: { type: "object" } }],
      });
    }
    expect(seen.map(({ rpc }) => rpc.method)).toEqual([
      "server/discover",
      "tools/list",
      "tools/list",
    ]);
    expect(seen.at(-1)!.headers).toMatchObject({ "mcp-protocol-version": "2026-07-28" });
  });

  it("fails at once when an answer ends without one, and doesn't reconnect to a stream", async () => {
    for (const body of ["", "id: 1\nretry: 1\ndata:\n\n"]) {
      const server = older(() => ({
        kind: "response",
        status: 200,
        headers: [["content-type", "text/event-stream"]],
        body,
        cut: false,
      }));
      forgetSession("ended");
      const started = Date.now();
      expect(
        await mcpRequest("ended", URL_, server.post, "tools/call", { name: "a" }),
      ).toMatchObject({ kind: "failed", mayHaveRun: true });
      expect(Date.now() - started).toBeLessThan(2_000);
      const sent = server.seen.length;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(server.seen).toHaveLength(sent);
    }
  });

  it("passes the Vault's ask on, and says plainly when a sign-in lacks permissions", async () => {
    forgetSession("ask");
    expect(
      await mcpRequest("ask", URL_, async () => ({ kind: "ask" }), "tools/call", { name: "a" }),
    ).toEqual({ kind: "ask" });
    const server = older(() =>
      status(403, [["www-authenticate", 'Bearer error="insufficient_scope", scope="write"']]),
    );
    forgetSession("scope");
    const short = await mcpRequest("scope", URL_, server.post, "tools/call", { name: "a" });
    expect(short).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("more permissions"),
    });
    expect(short).not.toHaveProperty("mayHaveRun");
  });

  it("keeps a server's own error apart from MiPi's words, and hides a failure's body", async () => {
    const server = older((rpc) => json(rpc, { error: { code: -32602, message: "no such tool" } }));
    forgetSession("rpc");
    expect(await mcpRequest("rpc", URL_, server.post, "tools/call", { name: "a" })).toEqual({
      kind: "error",
      code: -32602,
      message: "no such tool",
    });
    const broken = older(() => ({ ...status(500), body: "SECRET server words" }) as McpHttpReply);
    forgetSession("500");
    const failed = await mcpRequest("500", URL_, broken.post, "tools/call", { name: "a" });
    expect(failed).toEqual({ kind: "failed", reason: "the server answered 500", mayHaveRun: true });
  });
});

/** A server of MCP 2026-07-28 alone: it has no `initialize`. */
function newer(result: (rpc: Rpc) => Record<string, unknown>) {
  const seen: string[] = [];
  const post: McpPost = async (body) => {
    const rpc = JSON.parse(body) as Rpc;
    seen.push(rpc.method);
    if (rpc.method === "initialize") return json(rpc, { error: { code: -32601, message: "no" } });
    return json(rpc, {
      result:
        rpc.method === "server/discover"
          ? {
              resultType: "complete",
              supportedVersions: ["2026-07-28"],
              capabilities: { tools: {} },
              ttlMs: 0,
              cacheScope: "private",
            }
          : result(rpc),
    });
  };
  return { post, seen };
}

describe("what the client gets wrong for MiPi", () => {
  it("keeps the good tools of a list with a malformed one, on the newest protocol too", async () => {
    const server = newer(() => ({
      resultType: "complete",
      tools: [{ name: "bad" }, { name: "good", inputSchema: { type: "object" } }],
      ttlMs: 0,
      cacheScope: "private",
    }));
    forgetSession("mixed");
    expect(await listTools("mixed", URL_, server.post)).toMatchObject({
      kind: "tools",
      tools: [{ name: "bad" }, { name: "good" }],
    });
  });

  it("asks a newest-protocol server what it can do once, unless it stops answering", async () => {
    let next: "bad list" | "ask" | "rpc error" | "down" | "fine" = "bad list";
    const server = newer(() => ({
      resultType: "complete",
      tools: [
        next === "bad list" ? { name: "bad" } : { name: "a", inputSchema: { type: "object" } },
      ],
      ttlMs: 0,
      cacheScope: "private",
    }));
    const post: McpPost = async (body, headers) => {
      const rpc = JSON.parse(body) as Rpc;
      if (rpc.method === "server/discover") return server.post(body, headers);
      if (next === "ask") return { kind: "ask" };
      if (next === "rpc error") return json(rpc, { error: { code: -32602, message: "no" } });
      if (next === "down") return status(400);
      return server.post(body, headers);
    };
    const probes = () => server.seen.filter((method) => method === "server/discover").length;
    forgetSession("once");
    for (next of ["bad list", "ask", "rpc error", "fine"] as const) {
      await mcpRequest("once", URL_, post, "tools/list", undefined);
      expect([next, probes()]).toEqual([next, 1]);
    }
    next = "down";
    await mcpRequest("once", URL_, post, "tools/list", undefined);
    next = "fine";
    await mcpRequest("once", URL_, post, "tools/list", undefined);
    expect(probes()).toBe(2);
  });

  it("sends nothing more once the version probe ended the matter", async () => {
    const page = (body: string, cut: boolean): McpHttpReply => ({
      kind: "response",
      status: 200,
      headers: [["content-type", "text/event-stream"]],
      body,
      cut,
    });
    const endings: Record<string, McpHttpReply> = {
      ask: { kind: "ask" },
      "no answer in time": { kind: "failed", reason: "no answer within 10 seconds" },
      "a refused redirect": { kind: "refused", reason: "a redirect", sent: true },
      "a redirect handed back": status(302),
      "the older transport": page("event: endpoint\ndata: /messages\n\n", false),
      "too large": page("data: x", true),
    };
    for (const [name, ending] of Object.entries(endings)) {
      const asked: string[] = [];
      forgetSession(name);
      const outcome = await mcpRequest(
        name,
        URL_,
        async (body) => {
          asked.push((JSON.parse(body) as Rpc).method);
          return ending;
        },
        "tools/call",
        { name: "a" },
      );
      expect([name, asked]).toEqual([name, ["server/discover"]]);
      expect(["ask", "failed", "refused"]).toContain(outcome.kind);
    }
  });

  it("shares one new handshake among calls whose first one was stopped to ask", async () => {
    const server = older((rpc) => json(rpc, { result: { content: [] } }));
    const gate = Promise.withResolvers<void>();
    let first = true;
    const post: McpPost = async (body, headers) => {
      if (first) {
        first = false;
        await gate.promise;
        return { kind: "ask" };
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      return server.post(body, headers);
    };
    forgetSession("waiting");
    const calls = [1, 2, 3, 4].map(() =>
      mcpRequest("waiting", URL_, post, "tools/call", { name: "a" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    gate.resolve();
    expect((await Promise.all(calls)).map(({ kind }) => kind)).toEqual([
      "ask",
      "result",
      "result",
      "result",
    ]);
    expect(server.methods().filter((method) => method === "initialize")).toHaveLength(1);
  });

  it("doesn't take an empty error beside a result for the server's own error", async () => {
    const server = older((rpc) => json(rpc, { result: { content: [] }, error: null }));
    forgetSession("null error");
    const outcome = await mcpRequest("null error", URL_, server.post, "tools/call", { name: "a" });
    expect(outcome.kind).not.toBe("error");
  });

  it("never takes an answer the client refuses for a tool that didn't run", async () => {
    const server = newer(() => ({ resultType: "surprise", words: "SECRET server words" }));
    forgetSession("odd");
    const odd = await mcpRequest("odd", URL_, server.post, "tools/call", { name: "a" });
    expect(odd).toMatchObject({ kind: "failed", mayHaveRun: true });
    expect(JSON.stringify(odd)).not.toContain("SECRET");
  });

  it("doesn't drop the new session when a slower call hears that the old one is gone", async () => {
    let live = "s-1";
    let opened = 0;
    const slow = Promise.withResolvers<void>();
    const post: McpPost = async (body, headers) => {
      const rpc = JSON.parse(body) as Rpc;
      if (rpc.method === "server/discover") return status(400);
      if (rpc.method === "notifications/initialized") return status(202);
      if (rpc.method === "initialize") {
        opened += 1;
        live = `s-${opened}`;
        return json(rpc, { result: { protocolVersion: "2025-06-18" } }, [["mcp-session-id", live]]);
      }
      const sent = headers["mcp-session-id"];
      if (rpc.params?.["name"] === "slow" && sent === "s-1") await slow.promise;
      return sent === live ? json(rpc, { result: { content: [] } }) : status(404);
    };
    forgetSession("race");
    await mcpRequest("race", URL_, post, "tools/call", { name: "first" });
    live = "gone";
    const late = mcpRequest("race", URL_, post, "tools/call", { name: "slow" });
    await mcpRequest("race", URL_, post, "tools/call", { name: "fast" });
    slow.resolve();
    expect(await late).toMatchObject({ kind: "result" });
    expect(opened).toBe(2);
  });

  it("takes a handshake that names its server only in part", async () => {
    const post: McpPost = async (body) => {
      const rpc = JSON.parse(body) as Rpc;
      if (rpc.method === "server/discover") return status(405);
      if (rpc.id === undefined) return status(202);
      return rpc.method === "initialize"
        ? json(rpc, { result: { protocolVersion: "2025-11-25", serverInfo: { name: "acme" } } })
        : tools(rpc);
    };
    forgetSession("partial");
    expect(await listTools("partial", URL_, post)).toMatchObject({ kind: "tools" });
  });

  it("finds a public server that speaks only the newest protocol", async () => {
    const server = newer(() => ({}));
    vi.stubGlobal("fetch", async (_input: string, init?: RequestInit) => {
      const reply = await server.post(String(init?.body), {});
      if (reply.kind !== "response") throw new Error("no response");
      return new Response(reply.body, {
        status: reply.status,
        headers: reply.headers.map(([name, value]): [string, string] => [name, value]),
      });
    });
    try {
      expect(await probeAuth(URL_, [])).toEqual({ kind: "public" });
      // Asked the newer way only: it had already turned `initialize` away.
      expect(server.seen).toEqual(["initialize", "server/discover"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a server whose protocol MiPi knows (MIPI-274)", () => {
  const OLD = "2025-11-25";
  /** One tool call with no kept handshake, as after an eviction; `spoke` is what the last refresh stored. */
  const call = (key: string, post: McpPost, spoke?: string) =>
    mcpRequest(key, URL_, post, "tools/call", { name: "a" }, {}, undefined, undefined, spoke);
  const COMPLETE = { resultType: "complete", content: [], ttlMs: 0, cacheScope: "private" };

  it("isn't asked for the newest protocol when it spoke an older one last", async () => {
    for (const [spoke, first] of [
      [OLD, "initialize"],
      ["2025-03-26", "initialize"],
      // Nothing known, or the newest: asked as ever.
      [undefined, "server/discover"],
      ["", "server/discover"],
      ["2026-07-28", "server/discover"],
    ] as const) {
      const server = older((rpc) => json(rpc, { result: { content: [] } }));
      forgetSession("known");
      expect(await call("known", server.post, spoke)).toMatchObject({ kind: "result" });
      expect([spoke, server.methods()[0]]).toEqual([spoke, first]);
      expect(server.methods()).toHaveLength(first === "initialize" ? 3 : 4);
    }
  });

  it("is found on the newest protocol at once when it turns initialize away", async () => {
    const refusals: Record<string, (rpc: Rpc) => McpHttpReply> = {
      "an error": (rpc) => json(rpc, { error: { code: -32601, message: "no" } }),
      "a version MiPi doesn't speak": (rpc) =>
        json(rpc, { result: { protocolVersion: "2031-01-01", capabilities: {} } }),
      "400": () => status(400),
      "404": () => status(404),
      "405": () => status(405),
    };
    for (const [name, refusal] of Object.entries(refusals)) {
      const server = newer(() => COMPLETE);
      const seen: string[] = [];
      const post: McpPost = async (body, headers) => {
        const rpc = JSON.parse(body) as Rpc;
        seen.push(rpc.method);
        return rpc.method === "initialize" ? refusal(rpc) : server.post(body, headers);
      };
      forgetSession(name);
      expect([name, await call(name, post, OLD)]).toMatchObject([
        name,
        { kind: "result", protocolVersion: "2026-07-28" },
      ]);
      // `initialize` once only.
      expect([name, seen]).toEqual([name, ["initialize", "server/discover", "tools/call"]]);
    }
  });

  it("is asked nothing more when the refusal says nothing of the protocol", async () => {
    const page: McpHttpReply = {
      kind: "response",
      status: 200,
      headers: [["content-type", "text/html"]],
      body: "<html></html>",
      cut: false,
    };
    const endings: Record<string, McpHttpReply> = {
      "the Vault asks": { kind: "ask" },
      "the Vault refuses": { kind: "refused", reason: "not this bot" },
      "no answer in time": { kind: "failed", reason: "no answer within 10 seconds" },
      "a redirect": status(302),
      "a page": page,
      ...Object.fromEntries([401, 403, 408, 429, 500, 503].map((code) => [code, status(code)])),
    };
    for (const [name, ending] of Object.entries(endings)) {
      const seen: string[] = [];
      forgetSession(name);
      const outcome = await call(
        name,
        async (body) => {
          seen.push((JSON.parse(body) as Rpc).method);
          return ending;
        },
        OLD,
      );
      expect([name, seen]).toEqual([name, ["initialize"]]);
      expect(["ask", "failed", "refused"]).toContain(outcome.kind);
      // The call itself never went out.
      expect(outcome).not.toHaveProperty("mayHaveRun");
    }
  });

  it("says what initialize came to when it speaks neither, and passes the Vault's ask on", async () => {
    let seen: string[] = [];
    const answering = (probe: McpHttpReply) => async (body: string) => {
      const { method } = JSON.parse(body) as Rpc;
      seen.push(method);
      return method === "initialize" ? status(400) : probe;
    };
    // A redirect says nothing of the sign-in, handed back as it is or refused by the sender.
    const redirected: McpHttpReply = { kind: "refused", reason: "a redirect", sent: true };
    for (const probe of [status(400), status(404), status(503), status(302), redirected]) {
      seen = [];
      forgetSession("neither");
      expect(await call("neither", answering(probe), OLD)).toEqual({
        kind: "failed",
        reason: "the server answered 400",
      });
      // Never `initialize` a second time.
      expect(seen).toEqual(["initialize", "server/discover"]);
    }
    forgetSession("asks");
    expect(await call("asks", answering({ kind: "ask" }), OLD)).toEqual({ kind: "ask" });
    // A refused sign-in is what to fix, so it isn't hidden behind the 400.
    const scope: [string, string][] = [["www-authenticate", 'Bearer error="insufficient_scope"']];
    for (const [probe, reason] of [
      [status(401), "refused MiPi's sign-in (401)"],
      [status(403, scope), "needs more permissions"],
      [{ kind: "refused", reason: "not this bot" }, "not this bot"],
    ] as const) {
      forgetSession("refused");
      expect(await call("refused", answering(probe), OLD)).toEqual({
        kind: "refused",
        reason: expect.stringContaining(reason),
      });
    }
  });

  it("shares one handshake among calls that start together, both steps of it", async () => {
    const server = newer(() => COMPLETE);
    forgetSession("together");
    const outcomes = await Promise.all([1, 2, 3].map(() => call("together", server.post, OLD)));
    expect(outcomes.map(({ kind }) => kind)).toEqual(["result", "result", "result"]);
    expect(server.seen).toEqual([
      "initialize",
      "server/discover",
      "tools/call",
      "tools/call",
      "tools/call",
    ]);
  });
});

describe("a site that isn't an MCP server", () => {
  it("is refused after one request each way", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (_input: string, init?: RequestInit) => {
      asked.push((JSON.parse(String(init?.body)) as Rpc).method);
      return new Response("", { status: 404 });
    });
    try {
      expect(await probeAuth(URL_, [])).toMatchObject({ kind: "refused" });
      expect(asked).toEqual(["initialize", "server/discover"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
