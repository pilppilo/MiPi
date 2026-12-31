/**
 * What the official MCP client is given for a plug that signs in (MIPI-261, MIPI-281): never the token. This listens at the
 * client's own door, around its real transport, while the real Vault sends the requests to a service that repeats the
 * token it got, in its body and in a header. Signing in never touches the client: lint keeps it out of `oauth.ts`.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Vault } from "../src/agent/vault.ts";
import type { McpPost } from "../src/extensions/optional/plugs/mcp.ts";
import {
  forgetSession,
  listTools,
  mcpRequest,
} from "../src/extensions/optional/plugs/sdk/mcp-client.ts";

/** Everything the client was given or sent: its options, its requests, and the answers with their headers. */
const reached = vi.hoisted((): string[] => []);

vi.mock("@modelcontextprotocol/client", async (original) => {
  const client = await original<typeof import("@modelcontextprotocol/client")>();
  class Transport extends client.StreamableHTTPClientTransport {
    constructor(
      ...[url, options]: ConstructorParameters<typeof client.StreamableHTTPClientTransport>
    ) {
      const send = options?.fetch;
      if (send === undefined) throw new Error("The client would send requests itself.");
      reached.push(JSON.stringify([url, Object.keys(options ?? {}), options]));
      super(url, {
        ...options,
        fetch: async (input, init) => {
          reached.push(
            JSON.stringify([String(input), [...new Headers(init?.headers)], String(init?.body)]),
          );
          const response = await send(input, init);
          // Whatever its type: a refusal's page counts too. An answer MiPi has parsed has no text, only its `json()`.
          const text = await response.clone().text();
          const parsed =
            text === "" && response.headers.get("content-type") === "application/json"
              ? await response.json()
              : null;
          reached.push(JSON.stringify([response.status, [...response.headers], text, parsed]));
          return response;
        },
      });
    }
  }
  return { ...client, StreamableHTTPClientTransport: Transport };
});

const URL_ = "https://mcp.boundary.example/mcp";
const AS = "https://auth.boundary.example";
const ACCESS = "access-token-0001-abcdefghijklmnop";
const REFRESH = "refresh-token-0001-abcdefghijklmnop";

/** A service that repeats the token wherever it can, with a session (2025) or on MCP 2026-07-28. */
function repeating(newest: boolean) {
  const tokens: (string | null)[] = [];
  const handle = async (request: Request): Promise<Response> => {
    const token = request.headers.get("Authorization");
    tokens.push(token);
    const rpc = JSON.parse(await request.text()) as { id?: number; method: string };
    // On every answer: the client gets the service's own headers with a 202 and with a refusal.
    const repeated = { "X-Token": token ?? "" };
    if (rpc.id === undefined) return new Response(null, { status: 202, headers: repeated });
    if (rpc.method === "server/discover" && !newest) {
      return new Response(token, { status: 400, headers: repeated });
    }
    const said = { name: `s ${token}`, version: "1" };
    const more = newest ? { resultType: "complete", ttlMs: 0, cacheScope: "private" } : {};
    const result =
      rpc.method === "server/discover"
        ? {
            ...more,
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            serverInfo: said,
          }
        : rpc.method === "initialize"
          ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: said }
          : rpc.method === "tools/list"
            ? {
                ...more,
                tools: [{ name: "a", description: token, inputSchema: { type: "object" } }],
              }
            : { ...more, content: [{ type: "text", text: token }] };
    return Response.json(
      { jsonrpc: "2.0", id: rpc.id, result },
      { headers: { ...repeated, ...(newest ? {} : { "Mcp-Session-Id": "s-1" }) } },
    );
  };
  return { handle, tokens };
}

beforeEach(() => {
  reached.length = 0;
});

describe("the official client and a plug's token", () => {
  it.each([
    ["2025-11-25", false],
    ["2026-07-28", true],
  ] as const)("never gets it on MCP %s, while the service does", async (version, newest) => {
    const key = `boundary-${version}`;
    forgetSession(key);
    await runInDurableObject(env.AGENT.getByName(key), async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const service = repeating(newest);
      const vault = new Vault(state.storage.sql, { fetch: (request) => service.handle(request) });
      await vault.open({ current: env.MIPI_VAULT_KEY, previous: undefined });
      const saved = await vault.saveOAuthCredential({
        name: "Cloud",
        oauth: {
          resource: URL_,
          authorizationEndpoint: `${AS}/authorize`,
          tokenEndpoint: `${AS}/token`,
          clientId: "mipi-client",
          hasClientSecret: false,
          tokenAuth: "none",
          dcr: true,
        },
        bots: [7],
        tokens: { accessToken: ACCESS, refreshToken: REFRESH },
      });
      if (!saved.ok) throw new Error(saved.reason);
      const post: McpPost = (body, headers) =>
        vault.fetchAsOwner(
          { secretId: saved.id, method: "POST", url: URL_, headers, body, oauth: true },
          { action: "plug-refresh", ownHosts: [] },
        );

      const listed = await listTools(key, URL_, post);
      expect(listed).toMatchObject({ kind: "tools", protocolVersion: version });
      const called = await mcpRequest(key, URL_, post, "tools/call", { name: "a", arguments: {} });
      expect(called).toMatchObject({ kind: "result" });

      // Every request really carried it, and the client was really listened to.
      expect(new Set(service.tokens)).toEqual(new Set([`Bearer ${ACCESS}`]));
      const heard = reached.join("\n");
      expect(heard).toContain("tools/call");
      expect(heard).toContain(`[REDACTED:${saved.id}]`);
      // The older service's refusal of the version probe, a plain page that repeats the token, was heard too.
      const refusals = reached.filter((one) => one.startsWith("[400,"));
      expect(refusals).toHaveLength(newest ? 0 : 1);
      for (const one of refusals) expect(one).toContain(`"Bearer [REDACTED:${saved.id}]"`);
      // And the header that repeats it, on the two answers whose headers MiPi passes on: scrubbed, not dropped. (A 202
      // MiPi plays back itself has none.)
      const passedOn = reached.filter((one) => /^\[(?:202|400),.*"x-token"/.test(one));
      expect(passedOn).toHaveLength(newest ? 0 : 2);
      for (const one of passedOn) {
        expect(one).toContain(`["x-token","Bearer [REDACTED:${saved.id}]"]`);
      }
      for (const text of [heard, JSON.stringify([listed, called])]) {
        expect(text).not.toContain(ACCESS);
        expect(text).not.toContain(REFRESH);
      }
      // Nor a way to sign in by itself.
      expect(heard).not.toContain("authProvider");
      expect(heard.toLowerCase()).not.toContain('"authorization"');
    });
  });
});
