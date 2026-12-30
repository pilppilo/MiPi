/**
 * Plugs on the official MCP client (MIPI-261): what the client does by itself that MiPi must not let through (a listening
 * stream, a wait for an answer that never comes, a redirect, weak PKCE), what it is stricter about than the services MiPi
 * signs in to today, and what it brings (scopes at registration, `prompt=consent`, MCP 2026-07-28).
 */
import { describe, expect, it, vi } from "vitest";
import type { McpHttpReply, McpPost } from "../src/extensions/optional/plugs/mcp.ts";
import { prepareSignIn, probeAuth } from "../src/extensions/optional/plugs/ops.ts";
import {
  forgetSession,
  listTools,
  mcpRequest,
} from "../src/extensions/optional/plugs/sdk/mcp-client.ts";
import {
  authorizeUrl,
  discover,
  register,
} from "../src/extensions/optional/plugs/sdk/oauth-client.ts";

const URL_ = "https://mcp.sdk.example/mcp";
const AS = "https://auth.sdk.example";
const BACK = "https://mipi.example/api/plugs/oauth/callback";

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

describe("signing in on the official client", () => {
  /** An authorization server's metadata, with fields changed or left out. */
  const signIn = (
    change: Record<string, unknown> = {},
    other?: (url: URL) => Response | undefined,
  ) =>
    discover(URL_, [], async (input) => {
      const url = new URL(input);
      const answered = other?.(url);
      if (answered !== undefined) return answered;
      if (url.pathname === "/mcp") return new Response("", { status: 401 });
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ resource: URL_, authorization_servers: [AS] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: AS,
          authorization_endpoint: `${AS}/authorize`,
          token_endpoint: `${AS}/token`,
          code_challenge_methods_supported: ["S256"],
          response_types_supported: ["code"],
          ...change,
        });
      }
      return new Response("", { status: 404 });
    });

  it("still takes a server that leaves its issuer out or ends it with a slash, and keeps it as written", async () => {
    expect(await signIn({ issuer: undefined })).toMatchObject({ discovered: { issuer: AS } });
    expect(await signIn({ issuer: `${AS}/` })).toMatchObject({ discovered: { issuer: `${AS}/` } });
    expect(await signIn({ response_types_supported: undefined })).toMatchObject({ kind: "found" });
  });

  it("takes an issuer named with a slash that the server writes without one, also under a path", async () => {
    for (const path of ["", "/tenant"]) {
      const found = await discover(URL_, [], async (input) => {
        const url = new URL(input);
        if (url.pathname === "/mcp") return new Response("", { status: 401 });
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: URL_, authorization_servers: [`${AS}${path}/`] });
        }
        return url.pathname === `/.well-known/oauth-authorization-server${path}`
          ? Response.json({
              issuer: `${AS}${path}`,
              authorization_endpoint: `${AS}/authorize`,
              token_endpoint: `${AS}/token`,
              code_challenge_methods_supported: ["S256"],
            })
          : new Response("", { status: 404 });
      });
      expect(found).toMatchObject({ kind: "found", discovered: { issuer: `${AS}${path}` } });
    }
  });

  it("reads the sign-in's address from a refusal, however long its page", async () => {
    const asked: string[] = [];
    await signIn({}, (url) => {
      asked.push(url.pathname);
      return url.pathname === "/mcp"
        ? new Response("x".repeat(70 * 1024), {
            status: 401,
            headers: { "WWW-Authenticate": `Bearer resource_metadata="${new URL("/meta", URL_)}"` },
          })
        : undefined;
    });
    expect(asked).toContain("/meta");
  });

  it("looks past a guessed address that redirects or answers with a page, to the site's own", async () => {
    const root = "https://mcp.sdk.example";
    for (const guess of [
      () => Response.redirect(`${root}/home`, 302),
      () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
    ]) {
      const found = await signIn({}, (url) =>
        url.pathname === "/.well-known/oauth-protected-resource/mcp"
          ? guess()
          : url.pathname === "/.well-known/oauth-protected-resource"
            ? Response.json({
                resource: root,
                authorization_servers: [AS],
                scopes_supported: ["x"],
              })
            : undefined,
      );
      expect(found).toMatchObject({ kind: "found", discovered: { resource: root, scope: "x" } });
    }
  });

  it("refuses another issuer, PKCE it doesn't list, broken metadata, and a redirect on the same site", async () => {
    expect(await signIn({ issuer: "https://evil.example" })).toMatchObject({
      reason: expect.stringContaining("another issuer"),
    });
    expect(await signIn({ code_challenge_methods_supported: undefined })).toMatchObject({
      reason: expect.stringContaining("S256"),
    });
    const at = (path: string, answer: () => Response) =>
      signIn({}, (url) => (url.pathname === path ? answer() : undefined));
    expect(
      await at("/.well-known/oauth-protected-resource/mcp", () => Response.json({ resource: 3 })),
    ).toMatchObject({ kind: "refused" });
    expect(
      await at("/.well-known/oauth-authorization-server", () =>
        Response.redirect(`${AS}/elsewhere`, 302),
      ),
    ).toMatchObject({ reason: expect.stringContaining("redirect") });
    expect(
      await at(
        "/.well-known/oauth-authorization-server",
        () => new Response("x".repeat(70 * 1024), { status: 200 }),
      ),
    ).toMatchObject({ kind: "refused" });
  });

  /** Registers for `scope` with a server that answers with `answers`, in turn; what MiPi asked for each time. */
  const registering = async (answers: readonly (() => Response)[], scope?: string) => {
    const asked: Record<string, unknown>[] = [];
    const outcome = await register(
      `${AS}/register`,
      BACK,
      [],
      async (_input, init) => {
        asked.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return answers[asked.length - 1]!();
      },
      undefined,
      scope,
    );
    return { outcome, scopes: asked.map((one) => one["scope"]) };
  };
  it("refuses to register at an address that isn't one, instead of failing", async () => {
    expect(await register("not an address", BACK, [], async () => made())).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("isn't an address"),
    });
  });
  const made = () => Response.json({ client_id: "c-1" }, { status: 201 });
  const answered = (code: number) => () => Response.json({ error: "no" }, { status: code });

  it("registers for the scopes the sign-in asks for, and once more without them only when refused", async () => {
    expect(await registering([made], "read write")).toMatchObject({
      outcome: { kind: "registered", client: { clientId: "c-1", tokenAuth: "none", dcr: true } },
      scopes: ["read write"],
    });
    expect(await registering([answered(400), made], "read")).toMatchObject({
      outcome: { kind: "registered" },
      scopes: ["read", undefined],
    });
    const twice = await registering([answered(400), answered(403)], "read");
    expect(twice.scopes).toHaveLength(2);
    expect(twice.outcome).toEqual({
      kind: "refused",
      reason: "the service refused to register MiPi (403)",
    });
    // Nothing to leave out, or a passing failure: one try.
    expect((await registering([answered(400)])).scopes).toHaveLength(1);
    for (const code of [408, 429, 500, 503]) {
      const passing = await registering([answered(code)], "read");
      expect(passing.scopes).toHaveLength(1);
      expect(passing.outcome).toMatchObject({ temporary: true });
    }
    // The status decides, whatever the body: a proxy answers in HTML.
    const page = (code: number) => () => new Response("<html>no</html>", { status: code });
    expect((await registering([page(503)], "read")).outcome).toMatchObject({ temporary: true });
    const walled = await registering([page(403), page(403)], "read");
    expect(walled.outcome).toMatchObject({ reason: expect.stringContaining("403") });
    expect(walled.outcome).not.toHaveProperty("temporary");
    const down = await registering(
      [
        () => {
          throw new TypeError("network");
        },
      ],
      "read",
    );
    expect(down.scopes).toHaveLength(1);
    expect(down.outcome).toMatchObject({ temporary: true });
    const redirected = await registering([() => Response.redirect(`${AS}/r2`, 307)], "read");
    expect(redirected.scopes).toHaveLength(1);
    expect(redirected.outcome).toMatchObject({ temporary: true });
  });

  it("tells the owner why, through the sign-in MiPi prepares", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { client_id: "shared", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] },
        { status: 201 },
      ),
    );
    try {
      expect(
        await prepareSignIn({
          url: URL_,
          name: "Names",
          origin: "https://mipi.example",
          ownHosts: [],
          discovered: {
            resource: URL_,
            authorizationEndpoint: `${AS}/authorize`,
            tokenEndpoint: `${AS}/token`,
            registrationEndpoint: `${AS}/register`,
          },
        }),
      ).toMatchObject({
        kind: "refused",
        noDcr: true,
        reason: expect.stringMatching(/^mcp\.sdk\.example .*apps on its own list/),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a client that a service hands out for its own list of apps, as Namecheap does", async () => {
    const shared = (redirect_uris: readonly string[]) => () =>
      Response.json({ client_id: "shared", redirect_uris }, { status: 201 });
    const listed = await registering([shared(["https://claude.ai/api/mcp/auth_callback"])], "read");
    expect(listed.outcome).toEqual({
      kind: "refused",
      reason: "the service only signs in to apps on its own list, and MiPi's address isn't on it",
    });
    expect((await registering([shared([BACK])], "read")).outcome).toMatchObject({
      kind: "registered",
    });
  });

  it("builds the link with S256 and the plug's resource, and asks for consent for a lasting sign-in", async () => {
    const link = async (scope?: string) => {
      const { url, verifier } = await authorizeUrl(
        {
          authorizationEndpoint: `${AS}/authorize?tenant=1`,
          tokenEndpoint: `${AS}/token`,
          resource: "https://mcp.sdk.example",
          ...(scope === undefined ? {} : { scope }),
        },
        { clientId: "c-1" },
        BACK,
        "state-1",
      );
      expect(verifier.length).toBeGreaterThanOrEqual(43);
      return Object.fromEntries(new URL(url).searchParams);
    };
    expect(await link("openid offline_access read")).toMatchObject({
      tenant: "1",
      client_id: "c-1",
      redirect_uri: BACK,
      state: "state-1",
      code_challenge_method: "S256",
      // As the service wrote it, with no slash added.
      resource: "https://mcp.sdk.example",
      scope: "openid offline_access read",
      prompt: "consent",
    });
    expect(await link("read")).not.toHaveProperty("prompt");
  });
});
