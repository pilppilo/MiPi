/**
 * Plugs over OAuth 2.1 (MIPI-139, slice 2): the Vault's OAuth sign-ins (isolation, bearer sending, renewal, scrubbing,
 * `invalid_grant`), the in-flight sign-in state (single use, its TTL, the sweeper leaving it alone, backups leaving it
 * out), discovery's checks, and the whole Settings flow: start, the browser's return, refresh, bot sync, disconnect.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { Harness, type ConversationId } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBot } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { MAX_EXTENDED_RAW_BYTES } from "../src/agent/outbound.ts";
import { rowCounts } from "../src/agent/maintenance.ts";
import { oauthTokenRequest } from "../src/agent/oauth-token.ts";
import type { ExtensionRouteInput } from "../src/agent/routes.ts";
import { EphemeralSweeper, VAULT_EPHEMERAL_TABLE } from "../src/agent/vault-ephemeral.ts";
import { checkPolicy } from "../src/agent/vault-policy.ts";
import { type SecretCaller, Vault } from "../src/agent/vault.ts";
import type { OAuthPolicy } from "../src/lib/vault.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { plugsExtension } from "../src/extensions/optional/plugs/index.ts";
import { forgetSession } from "../src/extensions/optional/plugs/sdk/mcp-client.ts";
import { directoryEntryFor } from "../src/extensions/optional/plugs/directory.ts";
import {
  challengeParameter,
  discover,
  metadataAddresses,
  register,
  registrationAuth,
  resourceCovers,
} from "../src/extensions/optional/plugs/oauth.ts";
import { clientDocumentUrl, prepareSignIn } from "../src/extensions/optional/plugs/ops.ts";
import {
  checkAuth,
  type PlugConfig,
  PlugsDoc,
  PlugTools,
} from "../src/extensions/optional/plugs/state.ts";

const ctx = BACKGROUND_CONTEXT;
const HOST = "mcp.oauth.example";
const MCP = `https://${HOST}/mcp`;
const AS = "https://auth.oauth.example";
const ACCESS = "access-token-0001-abcdefghijklmnop";
const REFRESH = "refresh-token-0001-abcdefghijklmnop";
const CLIENT_SECRET = "client-secret-0001-abcdefghijklmnop";

const OAUTH: OAuthPolicy = {
  resource: MCP,
  authorizationEndpoint: `${AS}/authorize`,
  tokenEndpoint: `${AS}/token`,
  registrationEndpoint: `${AS}/register`,
  clientId: "mipi-client",
  hasClientSecret: false,
  tokenAuth: "none",
  dcr: true,
};

type Rpc = { readonly id?: number; readonly method: string; readonly params?: unknown };

/**
 * A service that signs in with OAuth: its MCP endpoint (401 with resource metadata without a valid bearer), its
 * protected resource metadata, an authorization server with dynamic registration, and a token endpoint that rotates.
 */
function service(
  options: {
    readonly echo?: boolean;
    readonly rawBytes?: number;
    /** The authorization server takes a client metadata document (MIPI-148). */
    readonly cimd?: boolean;
    /** The authorization server says it sends `iss` on its return (RFC 9207). */
    readonly iss?: boolean;
  } = {},
) {
  let valid = new Set([ACCESS]);
  let refreshToken = REFRESH;
  let round = 1;
  const seen: { url: string; method: string; headers: Headers; body: string }[] = [];
  const refreshes: string[] = [];
  let refusal: string | undefined;
  let tokenDelay: Promise<void> | undefined;
  const handle = async (request: Request): Promise<Response> => {
    const body = request.method === "GET" ? "" : await request.text();
    const url = new URL(request.url);
    seen.push({ url: request.url, method: request.method, headers: request.headers, body });
    if (url.origin === `https://${HOST}`) {
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: MCP,
          authorization_servers: [AS],
          scopes_supported: ["read", "write"],
        });
      }
      if (url.pathname !== "/mcp") return new Response("no", { status: 404 });
      const token = request.headers.get("Authorization")?.replace(/^Bearer /, "");
      if (token === undefined || !valid.has(token)) {
        return new Response("sign in", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="https://${HOST}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
      const rpc = JSON.parse(body) as Rpc;
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      const result =
        rpc.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {} }
          : rpc.method === "tools/list"
            ? { tools: [{ name: "zones", description: "Zones", inputSchema: { type: "object" } }] }
            : {
                content: [{ type: "text", text: options.echo === true ? `token ${token}` : "ok" }],
              };
      if (rpc.method === "tools/call" && options.rawBytes !== undefined) {
        const json = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result });
        return new Response(json.padEnd(options.rawBytes, " "), {
          headers: { "Content-Type": "application/json" },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    }
    if (url.origin === AS) {
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: AS,
          authorization_endpoint: `${AS}/authorize`,
          token_endpoint: `${AS}/token`,
          registration_endpoint: `${AS}/register`,
          code_challenge_methods_supported: ["S256"],
          ...(options.cimd === true ? { client_id_metadata_document_supported: true } : {}),
          ...(options.iss === true ? { authorization_response_iss_parameter_supported: true } : {}),
        });
      }
      if (url.pathname === "/register") {
        return Response.json(
          { client_id: "mipi-client", token_endpoint_auth_method: "none" },
          { status: 201 },
        );
      }
      if (url.pathname === "/token") {
        await tokenDelay;
        const form = new URLSearchParams(body);
        if (refusal !== undefined) return Response.json({ error: refusal }, { status: 400 });
        if (form.get("grant_type") === "authorization_code") {
          if (form.get("code") !== "the-code" || form.get("code_verifier") === null) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          return Response.json({
            access_token: ACCESS,
            token_type: "Bearer",
            refresh_token: REFRESH,
            expires_in: 3600,
            scope: "read write",
          });
        }
        if (form.get("grant_type") === "refresh_token") {
          refreshes.push(form.get("refresh_token") ?? "");
          if (form.get("refresh_token") !== refreshToken) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          round += 1;
          const access = `access-token-000${round}-abcdefghijklmnop`;
          refreshToken = `refresh-token-000${round}-abcdefghijklmnop`;
          valid = new Set([access]);
          return Response.json({
            access_token: access,
            token_type: "bearer",
            refresh_token: refreshToken,
            expires_in: 3600,
          });
        }
      }
    }
    return new Response("unknown", { status: 404 });
  };
  return {
    handle,
    seen,
    refreshes,
    /** Ends every access token now, as a revocation would: the next call gets a 401. */
    revoke: () => (valid = new Set()),
    refuseWith: (error: string | undefined) => (refusal = error),
    holdTokens: (until: Promise<void>) => (tokenDelay = until),
  };
}

const caller = (botId: number): SecretCaller => ({
  conversationId: botId,
  botId,
  tool: "plug_call:Cloud/zones",
  facts: {
    untrustedRun: false,
    nonOwnerInput: false,
    externalInput: false,
    externalSources: [],
    automated: false,
    privateOrigins: [],
  },
});

const call = (secretId: string, extra: { readonly oauth?: boolean } = { oauth: true }) => ({
  secretId,
  intent: "change" as const,
  method: "POST",
  url: MCP,
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
  headers: { "Content-Type": "application/json" },
  allowlisted: true,
  ...extra,
});

async function withVault(
  name: string,
  test: (vault: Vault, server: ReturnType<typeof service>, sql: SqlStorage) => Promise<void>,
  options: Parameters<typeof service>[0] & { readonly now?: () => number } = {},
) {
  await runInDurableObject(env.AGENT.getByName(`oauth-vault-${name}`), async (_instance, state) => {
    await state.blockConcurrencyWhile(async () => {});
    const server = service(options);
    const vault = new Vault(state.storage.sql, {
      fetch: (request) => server.handle(request),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    await vault.open({ current: env.MIPI_VAULT_KEY, previous: undefined });
    await test(vault, server, state.storage.sql);
  });
}

const connect = async (
  vault: Vault,
  tokens: { accessToken: string; refreshToken?: string; expiresAt?: number } = {
    accessToken: ACCESS,
    refreshToken: REFRESH,
  },
) => {
  const saved = await vault.saveOAuthCredential({
    name: "Cloud",
    oauth: OAUTH,
    bots: [7],
    tokens,
  });
  if (!saved.ok) throw new Error(saved.reason);
  return saved.id;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the Vault's OAuth sign-ins", () => {
  it("keeps one only as an OAuth item: one host, auto, POST, its own injection", () => {
    const checked = checkPolicy({
      botAccess: "auto",
      bots: [1],
      hosts: [HOST],
      methods: ["POST"],
      inject: { header: "X-Anything", template: "{}" },
      oauth: OAUTH,
    });
    expect(checked).toMatchObject({
      ok: true,
      policy: { inject: { header: "Authorization", template: "[oauth session]" } },
    });
    for (const broken of [
      { hosts: [HOST, "other.example"] },
      { botAccess: "approve" },
      { methods: ["GET"] },
      { hosts: ["other.example"] },
      { oauth: { ...OAUTH, tokenEndpoint: "http://auth.oauth.example/token" } },
      { oauth: { ...OAUTH, tokenAuth: "client_secret_basic" } },
      { login: { action: `https://${HOST}/login`, usernameField: "u", passwordField: "p" } },
    ]) {
      expect(
        checkPolicy({
          botAccess: "auto",
          bots: [1],
          hosts: [HOST],
          methods: ["POST"],
          inject: { header: "Authorization", template: "Bearer {}" },
          oauth: OAUTH,
          ...broken,
        }),
        JSON.stringify(broken),
      ).toMatchObject({ ok: false });
    }
  });

  it("is never a header secret, never made, edited or deleted as a secret, and never sent without the flag", () =>
    withVault("isolation", async (vault, server) => {
      const id = await connect(vault);
      const header = await vault.saveBotSecret({
        name: "Plain",
        category: "token",
        value: "plain-secret-value-123",
        policy: {
          botAccess: "auto",
          bots: [7],
          hosts: [HOST],
          methods: ["POST"],
          inject: { header: "X-Key", template: "{}" },
        },
      });
      if (!header.ok) throw new Error(header.reason);
      expect(vault.headerSecrets().map(({ id: one }) => one)).toEqual([header.id]);

      const policy = {
        botAccess: "auto",
        bots: [7],
        hosts: [HOST],
        methods: ["POST"],
        inject: { header: "Authorization", template: "[oauth session]" },
        oauth: OAUTH,
      };
      expect(
        await vault.saveBotSecret({ name: "Fake", category: "oauth", value: ACCESS, policy }),
      ).toMatchObject({ ok: false, reason: expect.stringContaining("where it was connected") });
      expect(await vault.updateBotSecret(id, { name: "Renamed" })).toMatchObject({ ok: false });
      expect(await vault.updateBotSecret(header.id, { policy })).toMatchObject({ ok: false });
      expect(vault.updatePolicy(id, policy)).toMatchObject({ ok: false });
      expect(vault.removeBotSecret(id)).toBe(false);
      expect(vault.botSecret(id)).toBeDefined();

      // The generic secret tools never set the flag: refused before anything is sent.
      expect(await vault.fetchWithSecret(call(id, {}), caller(7))).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("connected OAuth sign-in"),
      });
      // And a caller expecting a sign-in can't be handed a header secret.
      expect(await vault.fetchWithSecret(call(header.id), caller(7))).toMatchObject({
        kind: "refused",
      });
      expect(server.seen).toHaveLength(0);
    }));

  it("sends the access token as a bearer token, scrubs every token from the answer, and audits it", () =>
    withVault(
      "bearer",
      async (vault, server) => {
        const id = await connect(vault);
        const result = await vault.fetchWithSecret(call(id), caller(7));
        expect(result).toMatchObject({ kind: "response", status: 200 });
        expect(server.seen[0]!.headers.get("Authorization")).toBe(`Bearer ${ACCESS}`);
        expect(JSON.stringify(result)).not.toContain(ACCESS);
        expect(JSON.stringify(result)).toContain(`[REDACTED:${id}]`);
        expect(vault.readAudit().at(-1)).toMatchObject({ secretId: id, decision: "allowed" });
        // Another bot isn't granted it.
        expect(await vault.fetchWithSecret(call(id), caller(8))).toMatchObject({
          kind: "refused",
        });
      },
      { echo: true },
    ));

  it.each([false, true])("uses the extended response cutoff for an OAuth call: %s", (over) =>
    withVault(
      "extended-" + over,
      async (vault) => {
        const id = await connect(vault);
        const result = await vault.fetchWithSecret(
          { ...call(id), maxRawBytes: MAX_EXTENDED_RAW_BYTES },
          caller(7),
        );
        if (result.kind !== "response") throw new Error("Expected OAuth response");
        expect(result.cut).toBe(over);
        expect(result.body).toContain(`[REDACTED:${id}]`);
        expect(result.body).not.toContain(ACCESS);
      },
      { echo: true, rawBytes: MAX_EXTENDED_RAW_BYTES + (over ? 1 : 0) },
    ),
  );

  it("asks for a call the owner didn't allow outright", () =>
    withVault("ask", async (vault) => {
      const id = await connect(vault);
      expect(
        await vault.fetchWithSecret({ ...call(id), allowlisted: false }, caller(7)),
      ).toMatchObject({ kind: "ask" });
    }));

  it("renews a token about to end before sending, and keeps the rotated refresh token", () => {
    let now = 1_000_000;
    return withVault(
      "renew",
      async (vault, server) => {
        const id = await connect(vault, {
          accessToken: ACCESS,
          refreshToken: REFRESH,
          expiresAt: now + 30_000,
        });
        const first = await vault.fetchWithSecret(call(id), caller(7));
        expect(first).toMatchObject({ kind: "response", status: 200 });
        expect(server.refreshes).toEqual([REFRESH]);
        const sent = server.seen.filter(({ url }) => url === MCP);
        expect(sent.at(-1)!.headers.get("Authorization")).toBe(
          "Bearer access-token-0002-abcdefghijklmnop",
        );
        // An hour later the renewed one is due: renewed with the rotated refresh token.
        now += 3_600_000;
        await vault.fetchWithSecret(call(id), caller(7));
        expect(server.refreshes).toEqual([REFRESH, "refresh-token-0002-abcdefghijklmnop"]);
      },
      { now: () => now },
    );
  });

  it("renews once on a 401 and sends again", () =>
    withVault("401", async (vault, server) => {
      const id = await connect(vault);
      server.revoke();
      const result = await vault.fetchWithSecret(call(id), caller(7));
      expect(result).toMatchObject({ kind: "response", status: 200 });
      expect(server.refreshes).toEqual([REFRESH]);
      expect(server.seen.filter(({ url }) => url === MCP)).toHaveLength(2);
    }));

  it("says that a request goes out only once the token is renewed, and takes it back on a 401 (MIPI-236)", () => {
    const now = 1_000_000;
    return withVault(
      "watch",
      async (vault, server) => {
        const told: string[] = [];
        const watch = {
          sending: async () => void told.push("sending"),
          turnedAway: async () => void told.push("turned away"),
        };
        const id = await connect(vault, {
          accessToken: ACCESS,
          refreshToken: REFRESH,
          expiresAt: now + 30_000,
        });
        let release!: () => void;
        server.holdTokens(new Promise<void>((resolve) => (release = resolve)));
        const due = vault.fetchWithSecret(call(id), caller(7), { watch });
        await new Promise((resolve) => setTimeout(resolve, 20));
        // Cut off here, nothing had gone to the service.
        expect(told).toEqual([]);
        release();
        expect(await due).toMatchObject({ kind: "response", status: 200 });
        expect(told.splice(0)).toEqual(["sending"]);
        server.revoke();
        expect(await vault.fetchWithSecret(call(id), caller(7), { watch })).toMatchObject({
          status: 200,
        });
        expect(told).toEqual(["sending", "turned away", "sending"]);
      },
      { now: () => now },
    );
  });

  it("renews once for calls that find the token gone together", () =>
    withVault("serial", async (vault, server) => {
      const id = await connect(vault);
      server.revoke();
      let release!: () => void;
      server.holdTokens(new Promise<void>((resolve) => (release = resolve)));
      const calls = [1, 2, 3].map(() => vault.fetchWithSecret(call(id), caller(7)));
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      const results = await Promise.all(calls);
      expect(results.every((result) => result.kind === "response" && result.status === 200)).toBe(
        true,
      );
      // One renewal: the calls that waited took the tokens it stored.
      expect(server.refreshes).toEqual([REFRESH]);
    }));

  it("marks a sign-in the server refused for good, and refuses every call after it", () =>
    withVault("invalid-grant", async (vault, server) => {
      const id = await connect(vault);
      server.revoke();
      server.refuseWith("invalid_grant");
      const result = await vault.fetchWithSecret(call(id), caller(7));
      expect(result).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("sign in again"),
      });
      expect(JSON.stringify(result)).not.toContain(REFRESH);
      expect(vault.oauthCredentialInfo(id)).toMatchObject({ status: "needs-reconnect" });
      const sent = server.seen.length;
      expect(await vault.fetchWithSecret(call(id), caller(7))).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("sign in again"),
      });
      expect(server.seen).toHaveLength(sent);
    }));

  it("leaves a sign-in as it is when renewing fails for a passing reason", () =>
    withVault("transient", async (vault, server) => {
      const id = await connect(vault);
      server.revoke();
      server.refuseWith("temporarily_unavailable");
      expect(await vault.fetchWithSecret(call(id), caller(7))).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("try again"),
      });
      expect(vault.oauthCredentialInfo(id)).toMatchObject({ status: "connected" });
    }));

  it("syncs its bots, reports metadata only, and goes when removed", () =>
    withVault("lifecycle", async (vault) => {
      const id = await connect(vault);
      expect(vault.syncOAuthBots(id, [7, 9])).toBe(true);
      const info = vault.oauthCredentialInfo(id);
      expect(info).toEqual({
        status: "connected",
        clientId: "mipi-client",
        dcr: true,
        bots: [7, 9],
      });
      expect(JSON.stringify(info)).not.toContain(ACCESS);
      expect(vault.removeOAuthCredential(id)).toBe(true);
      expect(vault.oauthCredentialInfo(id)).toBeUndefined();
    }));

  it("refuses to keep one while locked", () =>
    runInDurableObject(env.AGENT.getByName("oauth-vault-locked"), async (_instance, state) => {
      const vault = new Vault(state.storage.sql);
      await vault.open({ current: undefined, previous: undefined });
      expect(
        await vault.saveOAuthCredential({
          name: "Cloud",
          oauth: OAUTH,
          bots: [7],
          tokens: { accessToken: ACCESS },
        }),
      ).toMatchObject({ ok: false, kind: "locked" });
      expect(await vault.putOAuthPending("s".repeat(43), "{}", 60_000, HOST)).toBe(false);
    }));
});

describe("a token request", () => {
  const answer = async () =>
    Response.json({ access_token: ACCESS, token_type: "Bearer", expires_in: "60", scope: "a b" });

  it("proves the client as it registered: basic, post or public; never follows a redirect", async () => {
    const sent: Request[] = [];
    const send = async (request: Request) => {
      sent.push(request.clone());
      return answer();
    };
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: REFRESH });
    const client = { tokenEndpoint: `${AS}/token`, clientId: "id:1" };
    expect(
      await oauthTokenRequest(
        { ...client, tokenAuth: "client_secret_basic" },
        form,
        CLIENT_SECRET,
        [],
        send,
        1000,
        0,
      ),
    ).toEqual({ kind: "tokens", accessToken: ACCESS, expiresAt: 60_000, scopes: ["a", "b"] });
    expect(sent[0]!.headers.get("Authorization")).toBe(`Basic ${btoa(`id%3A1:${CLIENT_SECRET}`)}`);
    expect(await sent[0]!.text()).not.toContain(CLIENT_SECRET);

    await oauthTokenRequest(
      { ...client, tokenAuth: "client_secret_post" },
      form,
      CLIENT_SECRET,
      [],
      send,
      1000,
      0,
    );
    const posted = new URLSearchParams(await sent[1]!.text());
    expect(posted.get("client_secret")).toBe(CLIENT_SECRET);
    expect(sent[1]!.headers.get("Authorization")).toBeNull();

    await oauthTokenRequest({ ...client, tokenAuth: "none" }, form, undefined, [], send, 1000, 0);
    expect(new URLSearchParams(await sent[2]!.text()).get("client_id")).toBe("id:1");

    expect(
      await oauthTokenRequest(
        { ...client, tokenAuth: "none" },
        form,
        undefined,
        [],
        async () => Response.redirect("https://evil.example/", 307),
        1000,
        0,
      ),
    ).toMatchObject({ kind: "refused", reason: expect.stringContaining("redirect") });
    expect(
      await oauthTokenRequest(
        { ...client, tokenEndpoint: "https://auth.oauth.example/token", tokenAuth: "none" },
        form,
        undefined,
        ["auth.oauth.example"],
        send,
        1000,
        0,
      ),
    ).toMatchObject({ kind: "refused" });
  });

  it("refuses a token that isn't a bearer token, and never repeats the server's words", async () => {
    const form = new URLSearchParams({ grant_type: "refresh_token" });
    const client = { tokenEndpoint: `${AS}/token`, clientId: "c", tokenAuth: "none" as const };
    expect(
      await oauthTokenRequest(
        client,
        form,
        undefined,
        [],
        async () => Response.json({ access_token: ACCESS, token_type: "mac" }),
        1000,
        0,
      ),
    ).toMatchObject({ kind: "refused" });
    const refused = await oauthTokenRequest(
      client,
      form,
      undefined,
      [],
      async () =>
        Response.json(
          { error: "invalid_grant", error_description: "token abc-secret revoked" },
          { status: 400 },
        ),
      1000,
      0,
    );
    expect(refused).toMatchObject({ kind: "refused", permanent: true });
    expect(JSON.stringify(refused)).not.toContain("abc-secret");
  });
});

describe("an in-flight sign-in", () => {
  const STATE = "state-0123456789abcdefghijklmnopqrstuvwxyz";

  it("opens once with its own state, and never after its time", () => {
    let now = 5_000_000;
    return withVault(
      "pending",
      async (vault, _server, sql) => {
        let wrote = 0;
        vault.onEphemeralWrite(() => (wrote += 1));
        expect(await vault.putOAuthPending(STATE, '{"plugId":"x"}', 600_000, HOST)).toBe(true);
        expect(wrote).toBe(1);
        // The state itself is never stored: only its hash names the row.
        const ids = sql.exec<{ id: string }>(`SELECT id FROM ${VAULT_EPHEMERAL_TABLE}`).toArray();
        expect(ids.some(({ id }) => id.includes(STATE))).toBe(false);
        expect(await vault.consumeOAuthPending(`${STATE}-other`)).toBeUndefined();
        expect(await vault.consumeOAuthPending(STATE)).toBe('{"plugId":"x"}');
        expect(await vault.consumeOAuthPending(STATE)).toBeUndefined();

        await vault.putOAuthPending(STATE, "{}", 600_000, HOST);
        now += 600_001;
        expect(await vault.consumeOAuthPending(STATE)).toBeUndefined();
      },
      { now: () => now },
    );
  });

  it("is left alone by the sweeper while chats run, and goes when its time is up", () => {
    let now = 5_000_000;
    return withVault(
      "sweeper",
      async (vault, _server, sql) => {
        await vault.putOAuthPending(STATE, "{}", 600_000, HOST);
        const sweeper = new EphemeralSweeper({
          rows: vault,
          // No run is live anywhere: a run-scoped row would go now.
          liveRun: async () => undefined,
          onWakeChange: () => {},
          report: () => {},
        });
        expect(vault.ephemeralRuns()).toEqual([]);
        await sweeper.sweep();
        expect(vault.endEphemeral(0, [null])).toBe(0);
        const count = () =>
          sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${VAULT_EPHEMERAL_TABLE}`).one().n;
        expect(count()).toBe(1);
        expect(vault.nextEphemeralExpiry()).toBe(now + 600_000);
        now += 600_000;
        await sweeper.run();
        expect(count()).toBe(0);
      },
      { now: () => now },
    );
  });
});

describe("a backup", () => {
  it("keeps an OAuth sign-in and leaves an in-flight one out", async () => {
    const stub = env.AGENT.getByName("oauth-restore");
    await stub.adminStatus();
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      const server = service();
      const vault = new Vault(sql, { fetch: (request) => server.handle(request) });
      await vault.open({ current: env.MIPI_VAULT_KEY, previous: undefined });
      const id = await connect(vault);
      await vault.putOAuthPending("state-for-backup-0123456789abcdef", "{}", 600_000, HOST);
      const header = await instance.exportBegin();
      const rows = instance.exportPage(undefined).rows;
      const counts = rowCounts(sql);
      expect((await instance.exportEnd()).consistent).toBe(true);
      expect(rows.some((row) => row.table === VAULT_EPHEMERAL_TABLE)).toBe(false);
      await instance.restoreBegin(header, header.meta.app_version!);
      instance.restoreRows(rows);
      await instance.restoreEnd(counts);
      expect(
        sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${VAULT_EPHEMERAL_TABLE}`).one().n,
      ).toBe(0);
      // The restored sign-in opens and sends, with no reconnect.
      const restored = new Vault(sql, { fetch: (request) => server.handle(request) });
      await restored.open({ current: env.MIPI_VAULT_KEY, previous: undefined });
      expect(restored.oauthCredentialInfo(id)).toMatchObject({ status: "connected" });
      expect(await restored.fetchWithSecret(call(id), caller(7))).toMatchObject({
        kind: "response",
        status: 200,
      });
    });
  });
});

describe("finding a service's sign-in", () => {
  it("reads a challenge's parameters and the places metadata may be", () => {
    expect(
      challengeParameter(
        'Bearer realm="x", resource_metadata="https://a.example/m", scope=read',
        "resource_metadata",
      ),
    ).toBe("https://a.example/m");
    expect(challengeParameter("Bearer scope=read", "scope")).toBe("read");
    expect(challengeParameter(null, "scope")).toBeUndefined();
    expect(metadataAddresses("https://as.example")).toEqual([
      "https://as.example/.well-known/oauth-authorization-server",
      "https://as.example/.well-known/openid-configuration",
    ]);
    expect(metadataAddresses("https://as.example/tenant/")).toEqual([
      "https://as.example/.well-known/oauth-authorization-server/tenant",
      "https://as.example/.well-known/openid-configuration/tenant",
      "https://as.example/tenant/.well-known/openid-configuration",
    ]);
    expect(resourceCovers(MCP, MCP)).toBe(true);
    expect(resourceCovers(`https://${HOST}`, MCP)).toBe(true);
    expect(resourceCovers(`https://${HOST}/mc`, MCP)).toBe(false);
    expect(resourceCovers("https://other.example/mcp", MCP)).toBe(false);
  });

  const fetcher =
    (handle: (request: Request) => Promise<Response>) => (input: string, init?: RequestInit) =>
      handle(new Request(input, init));

  it("finds the sign-in of an address that asks for it in its query, as Exa's ?login does (MIPI-151)", async () => {
    const server = service();
    const found = await discover(`${MCP}?login`, [], fetcher(server.handle));
    expect(found).toMatchObject({ kind: "found", discovered: { resource: MCP } });
    expect(resourceCovers("https://mcp.exa.ai/mcp", "https://mcp.exa.ai/mcp?login")).toBe(true);
    // An Exa plug kept at the plain address is still the directory's Exa, which now signs in.
    expect(directoryEntryFor("https://mcp.exa.ai/mcp")).toMatchObject({
      id: "exa",
      url: "https://mcp.exa.ai/mcp?login",
      auth: "oauth",
    });
  });

  it("follows the plug's challenge to its metadata, then the authorization server's", async () => {
    const server = service();
    const found = await discover(MCP, [], fetcher(server.handle));
    expect(found).toEqual({
      kind: "found",
      discovered: {
        resource: MCP,
        authorizationEndpoint: `${AS}/authorize`,
        tokenEndpoint: `${AS}/token`,
        registrationEndpoint: `${AS}/register`,
        scope: "read write",
        issuer: AS,
      },
    });
  });

  it("refuses a challenge whose metadata pointer isn't an address, instead of failing", async () => {
    const server = service();
    expect(
      await discover(
        MCP,
        [],
        fetcher(async (request) =>
          new URL(request.url).pathname === "/mcp"
            ? new Response("sign in", {
                status: 401,
                headers: { "WWW-Authenticate": 'Bearer resource_metadata="http://[broken"' },
              })
            : server.handle(request),
        ),
      ),
    ).toMatchObject({ kind: "refused", reason: expect.stringContaining("isn't one") });
  });

  it("registers as a public client when the server allows it, else as the server prefers", async () => {
    expect(registrationAuth(undefined)).toBe("none");
    expect(registrationAuth(["client_secret_basic", "none"])).toBe("none");
    expect(registrationAuth(["client_secret_post"])).toBe("client_secret_post");
    expect(registrationAuth(["private_key_jwt"])).toBe("client_secret_basic");
    const asked: unknown[] = [];
    const registered = await register(
      `${AS}/register`,
      "https://mipi.example/api/plugs/oauth/callback",
      [],
      async (_input, init) => {
        asked.push(JSON.parse(String(init?.body)));
        return Response.json(
          { client_id: "confidential", client_secret: CLIENT_SECRET },
          { status: 201 },
        );
      },
      ["client_secret_post"],
    );
    expect(asked[0]).toMatchObject({ token_endpoint_auth_method: "client_secret_post" });
    expect(registered).toEqual({
      kind: "registered",
      client: {
        clientId: "confidential",
        clientSecret: CLIENT_SECRET,
        tokenAuth: "client_secret_post",
        dcr: true,
      },
    });
  });

  it("treats a rate-limited or timed-out registration as passing, and a 4xx as a refusal", async () => {
    const answer = (status: number) =>
      register(`${AS}/register`, "https://mipi.example/api/plugs/oauth/callback", [], async () =>
        Response.json({ error: "nope" }, { status }),
      );
    for (const status of [429, 408, 503]) {
      expect(await answer(status)).toMatchObject({ kind: "refused", temporary: true });
    }
    const forbidden = await answer(403);
    expect(forbidden).toMatchObject({ kind: "refused" });
    expect(forbidden).not.toHaveProperty("temporary");
  });

  it("falls back to OpenID metadata", async () => {
    const server = service();
    const found = await discover(
      MCP,
      [],
      fetcher(async (request) =>
        new URL(request.url).pathname === "/.well-known/oauth-authorization-server"
          ? new Response("no", { status: 404 })
          : new URL(request.url).pathname === "/.well-known/openid-configuration"
            ? Response.json({
                issuer: AS,
                authorization_endpoint: `${AS}/authorize`,
                token_endpoint: `${AS}/token`,
                code_challenge_methods_supported: ["S256", "plain"],
              })
            : server.handle(request),
      ),
    );
    expect(found).toMatchObject({ kind: "found", discovered: { tokenEndpoint: `${AS}/token` } });
  });

  it("refuses metadata for another resource, no PKCE, an http endpoint, MiPi's own host, and a redirect", async () => {
    const server = service();
    const swap = (path: string, answer: () => Response) =>
      fetcher(async (request) =>
        new URL(request.url).pathname === path ? answer() : server.handle(request),
      );
    const metadata = {
      issuer: AS,
      authorization_endpoint: `${AS}/authorize`,
      token_endpoint: `${AS}/token`,
      code_challenge_methods_supported: ["S256"],
    };
    expect(
      await discover(
        MCP,
        [],
        swap("/.well-known/oauth-protected-resource/mcp", () =>
          Response.json({ resource: "https://evil.example/mcp", authorization_servers: [AS] }),
        ),
      ),
    ).toMatchObject({ kind: "refused", reason: expect.stringContaining("another address") });
    expect(
      await discover(
        MCP,
        [],
        swap("/.well-known/oauth-authorization-server", () =>
          Response.json({ ...metadata, code_challenge_methods_supported: ["plain"] }),
        ),
      ),
    ).toMatchObject({ kind: "refused", reason: expect.stringContaining("S256") });
    expect(
      await discover(
        MCP,
        [],
        swap("/.well-known/oauth-authorization-server", () =>
          Response.json({ ...metadata, token_endpoint: "http://auth.oauth.example/token" }),
        ),
      ),
    ).toMatchObject({ kind: "refused", reason: expect.stringContaining("token endpoint") });
    expect(await discover(MCP, ["auth.oauth.example"], fetcher(server.handle))).toMatchObject({
      kind: "refused",
    });
    expect(
      await discover(
        MCP,
        [],
        swap("/.well-known/oauth-authorization-server", () =>
          Response.redirect("https://evil.example/meta", 302),
        ),
      ),
    ).toMatchObject({ kind: "refused", reason: expect.stringContaining("redirect") });
  });
});

describe("choosing the client MiPi signs in as (MIPI-148)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const discovered = {
    resource: MCP,
    authorizationEndpoint: `${AS}/authorize`,
    tokenEndpoint: `${AS}/token`,
    registrationEndpoint: `${AS}/register`,
    issuer: AS,
    clientIdMetadataDocumentSupported: true as const,
  };
  const prepare = (origin: string, more: { manualClientId?: string } = {}) => {
    const server = service();
    vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) =>
      server.handle(new Request(input, init)),
    );
    return prepareSignIn({ url: MCP, name: "Cloud", origin, ownHosts: [], discovered, ...more });
  };

  it("takes the owner's client first, then the document over https, then registration", async () => {
    const manual = await prepare("https://mipi.example", { manualClientId: "owners-app" });
    expect(manual.kind === "ready" && manual.ready.client).toEqual({
      clientId: "owners-app",
      tokenAuth: "none",
      dcr: false,
    });
    const document = await prepare("https://mipi.example");
    expect(document.kind === "ready" && document.ready.client).toEqual({
      clientId: "https://mipi.example/api/plugs/oauth-client.json",
      tokenAuth: "none",
      dcr: false,
    });
    // Local development: no server could fetch an http document, so MiPi registers as before.
    const local = await prepare("http://localhost:8787");
    expect(local.kind === "ready" && local.ready.client).toEqual({
      clientId: "mipi-client",
      tokenAuth: "none",
      dcr: true,
    });
    expect(clientDocumentUrl("http://localhost:8787")).toBeUndefined();
    expect(clientDocumentUrl("https://mipi.example")).toBe(
      "https://mipi.example/api/plugs/oauth-client.json",
    );
  });

  it("finds whether a server takes a document and sends iss", async () => {
    const server = service({ cimd: true, iss: true });
    const found = await discover(MCP, [], (input, init) => server.handle(new Request(input, init)));
    expect(found).toMatchObject({
      kind: "found",
      discovered: {
        issuer: AS,
        issParameterSupported: true,
        clientIdMetadataDocumentSupported: true,
      },
    });
    const plain = await discover(MCP, [], (input, init) =>
      service().handle(new Request(input, init)),
    );
    expect(plain.kind === "found" && plain.discovered).not.toHaveProperty("issParameterSupported");
    expect(plain.kind === "found" && plain.discovered).not.toHaveProperty(
      "clientIdMetadataDocumentSupported",
    );
  });
});

describe("Settings → Plugs over OAuth", () => {
  const ORIGIN = "https://mipi.example";
  const request = (path: string, method = "GET", body?: unknown): ExtensionRouteInput => ({
    method,
    url: `${ORIGIN}${path}`,
    headers: [["Content-Type", "application/json"]],
    body: body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)),
    sameOriginBrowser: method !== "GET",
  });

  async function withAgent(
    name: string,
    test: (agent: {
      dispatch: (input: ExtensionRouteInput) => Promise<{
        status: number;
        headers: Headers;
        json: Record<string, unknown> | undefined;
      }>;
      harness: Harness;
      vault: Vault;
      server: ReturnType<typeof service>;
      bot: (name: string) => Promise<number>;
      faux: ReturnType<typeof fauxProvider>;
    }) => Promise<void>,
    serverOptions: Parameters<typeof service>[0] = {},
  ) {
    await runInDurableObject(
      env.AGENT.getByName(`oauth-routes-${name}`),
      async (_instance, state) => {
        await state.blockConcurrencyWhile(async () => {});
        const server = service(serverOptions);
        vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) =>
          server.handle(new Request(input, init)),
        );
        const vault = new Vault(state.storage.sql, { fetch: (one) => server.handle(one) });
        await vault.open({ current: env.MIPI_VAULT_KEY, previous: undefined });
        const faux = fauxProvider();
        const models = createModels();
        models.setProvider(faux.provider);
        const composition = composeMipi({
          vault: () => vault,
          models,
          model: { provider: "faux", modelId: "faux-1" },
          extensions: [...BUILT_IN_EXTENSIONS, plugsExtension],
        });
        const harness = await Harness.open(
          new MemoryStorage(),
          { ...composition.options, onWake: () => {} },
          ctx,
        );
        const runtime = { harness, diag: { emit() {} } };
        const dispatch = async (input: ExtensionRouteInput) => {
          const reply = await composition.routes.dispatch(input, runtime);
          const text = reply.body === null ? "" : new TextDecoder().decode(reply.body);
          return {
            status: reply.status,
            headers: new Headers(reply.headers as [string, string][]),
            json: text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>),
          };
        };
        const bot = (botName: string) =>
          harness.commit(
            (tx) =>
              createBot(
                tx,
                { kind: "bot", name: botName, profile: "default", createdBy: "owner" },
                composition.profiles,
              ),
            ctx,
          );
        try {
          await test({ dispatch, harness, vault, server, bot, faux });
        } finally {
          await harness.close(ctx);
        }
      },
    );
  }

  /** Connect, as the browser would: start, then the service's redirect back with a code. */
  const signIn = async (
    dispatch: (
      input: ExtensionRouteInput,
    ) => Promise<{ status: number; headers: Headers; json: Record<string, unknown> | undefined }>,
    id: string,
  ) => {
    const started = await dispatch(request(`/api/plugs/${id}/oauth/start`, "POST", {}));
    expect(started.status).toBe(200);
    const authorize = new URL(started.json!["authorizeUrl"] as string);
    return { authorize, state: authorize.searchParams.get("state")! };
  };

  it("connects a plug: start, the return, its tools, its status, and a replay refused", () =>
    withAgent("flow", async ({ dispatch, harness, vault, bot }) => {
      const writer = await bot("Writer");
      // A client can't link a Vault item itself.
      expect(
        (
          await dispatch(
            request("/api/plugs", "POST", {
              name: "Cloud",
              url: MCP,
              auth: { kind: "oauth", secretId: "sec_000000000000000000000000" },
            }),
          )
        ).status,
      ).toBe(400);
      const created = await dispatch(
        request("/api/plugs", "POST", {
          name: "Cloud",
          url: MCP,
          auth: { kind: "oauth" },
          bots: [writer],
        }),
      );
      expect(created.status).toBe(201);
      const id = created.json!["id"] as string;
      expect((await dispatch(request("/api/plugs"))).json).toMatchObject({
        plugs: [{ id, oauth: { status: "needs-sign-in" } }],
      });
      // Nothing to refresh with before signing in.
      expect((await dispatch(request(`/api/plugs/${id}/refresh`, "POST", {}))).status).toBe(409);

      const { authorize, state } = await signIn(dispatch, id);
      expect(authorize.origin + authorize.pathname).toBe(`${AS}/authorize`);
      expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
        response_type: "code",
        client_id: "mipi-client",
        redirect_uri: `${ORIGIN}/api/plugs/oauth/callback`,
        code_challenge_method: "S256",
        resource: MCP,
        scope: "read write",
      });
      expect(authorize.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const back = await dispatch(
        request(`/api/plugs/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`),
      );
      expect(back.status).toBe(302);
      expect(back.headers.get("Location")).toBe(`/?settings=plugs&plug=${id}&oauth=ok`);

      const listed = await dispatch(request("/api/plugs"));
      expect(listed.json).toMatchObject({
        plugs: [
          {
            id,
            toolCount: 1,
            toolCounts: { allowed: 0, ask: 1, block: 0 },
            oauth: { status: "connected", scopes: ["read", "write"], dcr: true },
          },
        ],
        secrets: [],
      });
      expect(JSON.stringify(listed.json)).not.toContain(ACCESS);
      const secretId = await harness.commit(async (tx) => {
        const plug = (await tx.doc(PlugsDoc)).plugs[0]!;
        return plug.auth.kind === "oauth" ? plug.auth.secretId : undefined;
      }, ctx);
      expect(secretId).toMatch(/^sec_/);
      expect(vault.oauthCredentialInfo(secretId!)).toMatchObject({ bots: [writer] });
      expect(vault.readAudit().at(-1)).toMatchObject({ tool: "settings:plug-refresh", secretId });

      // The same return again finds nothing.
      const replay = await dispatch(
        request(`/api/plugs/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`),
      );
      expect(replay.headers.get("Location")).toBe("/?settings=plugs&oauth=error&reason=expired");
    }));

  it("signs in as MiPi's client metadata document where the server takes one, with no registration (MIPI-148)", () =>
    withAgent(
      "cimd",
      async ({ dispatch, vault, server }) => {
        const created = await dispatch(
          request("/api/plugs", "POST", { name: "Cloud", url: MCP, auth: { kind: "oauth" } }),
        );
        const id = created.json!["id"] as string;
        const document = `${ORIGIN}/api/plugs/oauth-client.json`;
        const { authorize, state } = await signIn(dispatch, id);
        expect(authorize.searchParams.get("client_id")).toBe(document);
        // No round trip to register: the server fetches the document itself.
        expect(server.seen.some(({ url }) => url === `${AS}/register`)).toBe(false);

        const back = await dispatch(
          request(`/api/plugs/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`),
        );
        expect(back.headers.get("Location")).toBe(`/?settings=plugs&plug=${id}&oauth=ok`);
        const exchange = server.seen.find(
          ({ url, body }) => url === `${AS}/token` && body.includes("authorization_code"),
        )!;
        expect(new URLSearchParams(exchange.body).get("client_id")).toBe(document);
        expect(exchange.headers.get("Authorization")).toBeNull();

        // Kept as the client to renew with: a renewal sends the same id, and never registers.
        const listed = await dispatch(request("/api/plugs"));
        expect(listed.json).toMatchObject({
          plugs: [{ id, oauth: { status: "connected", dcr: false } }],
        });
        server.revoke();
        expect((await dispatch(request(`/api/plugs/${id}/refresh`, "POST", {}))).status).toBe(200);
        const renewal = server.seen.find(
          ({ url, body }) => url === `${AS}/token` && body.includes("grant_type=refresh_token"),
        )!;
        expect(new URLSearchParams(renewal.body).get("client_id")).toBe(document);
        expect(server.seen.some(({ url }) => url === `${AS}/register`)).toBe(false);
        expect(vault.readAudit().length).toBeGreaterThan(0);
      },
      { cimd: true },
    ));

  it("checks the return's issuer where the server sends one, before the code is used (RFC 9207, MIPI-148)", () =>
    withAgent(
      "issuer",
      async ({ dispatch, server }) => {
        const created = await dispatch(
          request("/api/plugs", "POST", { name: "Cloud", url: MCP, auth: { kind: "oauth" } }),
        );
        const id = created.json!["id"] as string;
        const back = async (query: string) =>
          (await dispatch(request(`/api/plugs/oauth/callback?${query}`))).headers.get("Location");
        const exchanges = () =>
          server.seen.filter(({ url, body }) => url === `${AS}/token` && body.includes("code="))
            .length;

        const missing = await signIn(dispatch, id);
        expect(await back(`code=the-code&state=${encodeURIComponent(missing.state)}`)).toBe(
          `/?settings=plugs&plug=${id}&oauth=error&reason=issuer`,
        );
        const other = await signIn(dispatch, id);
        expect(
          await back(
            `code=the-code&iss=${encodeURIComponent("https://evil.example")}&state=${encodeURIComponent(other.state)}`,
          ),
        ).toBe(`/?settings=plugs&plug=${id}&oauth=error&reason=issuer`);
        // Neither reached the token endpoint.
        expect(exchanges()).toBe(0);

        const right = await signIn(dispatch, id);
        expect(
          await back(
            `code=the-code&iss=${encodeURIComponent(AS)}&state=${encodeURIComponent(right.state)}`,
          ),
        ).toBe(`/?settings=plugs&plug=${id}&oauth=ok`);
        expect(exchanges()).toBe(1);
      },
      { iss: true },
    ));

  it("refuses a return naming another issuer even where the server didn't say it sends one", () =>
    withAgent("issuer-unannounced", async ({ dispatch }) => {
      const created = await dispatch(
        request("/api/plugs", "POST", { name: "Cloud", url: MCP, auth: { kind: "oauth" } }),
      );
      const id = created.json!["id"] as string;
      const { state } = await signIn(dispatch, id);
      const location = (
        await dispatch(
          request(
            `/api/plugs/oauth/callback?code=the-code&iss=${encodeURIComponent("https://evil.example")}&state=${encodeURIComponent(state)}`,
          ),
        )
      ).headers.get("Location");
      expect(location).toBe(`/?settings=plugs&plug=${id}&oauth=error&reason=issuer`);
    }));

  it("says no when the owner cancels, and refuses a return for a plug that moved meanwhile", () =>
    withAgent("refusals", async ({ dispatch, harness }) => {
      const created = await dispatch(
        request("/api/plugs", "POST", { name: "Cloud", url: MCP, auth: { kind: "oauth" } }),
      );
      const id = created.json!["id"] as string;
      const cancelled = await signIn(dispatch, id);
      expect(
        (
          await dispatch(
            request(
              `/api/plugs/oauth/callback?error=access_denied&state=${encodeURIComponent(cancelled.state)}`,
            ),
          )
        ).headers.get("Location"),
      ).toBe(`/?settings=plugs&plug=${id}&oauth=error&reason=denied`);

      const moving = await signIn(dispatch, id);
      expect(
        (await dispatch(request(`/api/plugs/${id}`, "PATCH", { url: `https://${HOST}/mcp/v2` })))
          .status,
      ).toBe(200);
      expect(
        (
          await dispatch(
            request(
              `/api/plugs/oauth/callback?code=the-code&state=${encodeURIComponent(moving.state)}`,
            ),
          )
        ).headers.get("Location"),
      ).toBe(`/?settings=plugs&plug=${id}&oauth=error&reason=moved`);
      const plug = await harness.commit(
        async (tx) => JSON.parse(JSON.stringify((await tx.doc(PlugsDoc)).plugs[0]!)) as PlugConfig,
        ctx,
      );
      expect(plug.auth).toEqual({ kind: "oauth" });
    }));

  it("follows the plug: bots sync, a new address or sign-in drops it, disconnect and removal remove it", () =>
    withAgent("lifecycle", async ({ dispatch, harness, vault, bot, server }) => {
      const writer = await bot("Writer");
      const other = await bot("Other");
      const created = await dispatch(
        request("/api/plugs", "POST", {
          name: "Cloud",
          url: MCP,
          auth: { kind: "oauth" },
          bots: [writer],
        }),
      );
      const id = created.json!["id"] as string;
      const linked = async () =>
        harness.commit(async (tx) => {
          const plug = (await tx.doc(PlugsDoc)).plugs.find((one) => one.id === id)!;
          return plug.auth.kind === "oauth" ? plug.auth.secretId : undefined;
        }, ctx);
      const connectNow = async () => {
        const { state } = await signIn(dispatch, id);
        await dispatch(
          request(`/api/plugs/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`),
        );
        return (await linked())!;
      };

      const first = await connectNow();
      // A save from the form sends the auth back without the link: it is kept.
      expect(
        (
          await dispatch(
            request(`/api/plugs/${id}`, "PATCH", {
              auth: { kind: "oauth" },
              bots: [writer, other],
            }),
          )
        ).status,
      ).toBe(200);
      expect(await linked()).toBe(first);
      expect(vault.oauthCredentialInfo(first)).toMatchObject({ bots: [writer, other] });

      // Renaming the plug renames its sign-in in the Vault.
      await dispatch(request(`/api/plugs/${id}`, "PATCH", { name: "Cloudflare" }));
      expect(vault.botSecret(first)?.name).toBe("Cloudflare");

      // Reconnecting replaces the sign-in: the old one goes. It keeps the tools it had, and lists none.
      const lists = () =>
        server.seen.filter(({ body }) => body.includes('"method":"tools/list"')).length;
      const listed = lists();
      const second = await connectNow();
      expect(lists()).toBe(listed);
      expect(second).not.toBe(first);
      expect(vault.oauthCredentialInfo(first)).toBeUndefined();

      // Disconnect: the plug stays, signed out.
      expect(
        (await dispatch(request(`/api/plugs/${id}/oauth/disconnect`, "POST", {}))).status,
      ).toBe(200);
      expect(await linked()).toBeUndefined();
      expect(vault.oauthCredentialInfo(second)).toBeUndefined();

      const third = await connectNow();
      await dispatch(request(`/api/plugs/${id}`, "PATCH", { url: `https://${HOST}/mcp/` }));
      expect(vault.oauthCredentialInfo(third)).toBeUndefined();

      const fourth = await connectNow();
      await dispatch(request(`/api/plugs/${id}`, "PATCH", { auth: { kind: "none" } }));
      expect(vault.oauthCredentialInfo(fourth)).toBeUndefined();

      await dispatch(request(`/api/plugs/${id}`, "PATCH", { auth: { kind: "oauth" } }));
      const fifth = await connectNow();
      expect((await dispatch(request(`/api/plugs/${id}`, "DELETE"))).status).toBe(204);
      expect(vault.oauthCredentialInfo(fifth)).toBeUndefined();
      expect(
        await harness.commit(async (tx) => (await tx.doc(PlugTools, id, null)).tools.length, ctx),
      ).toBe(0);
    }));

  it("lets an allowed tool run through the sign-in, and refuses a plug nobody signed in to", () =>
    withAgent("call", async ({ dispatch, harness, server, bot, faux }) => {
      const writer = await bot("Writer");
      const created = await dispatch(
        request("/api/plugs", "POST", {
          name: "Cloud",
          url: MCP,
          auth: { kind: "oauth" },
          bots: [writer],
          permission: "allow",
        }),
      );
      const id = created.json!["id"] as string;
      const results: string[] = [];
      const run = async (
        name = "plug_call",
        args: Parameters<typeof fauxToolCall>[1] = { plug: "Cloud", tool: "zones", arguments: {} },
      ) => {
        const chat = (await harness.conversation(writer as ConversationId, ctx))!;
        const toolCall = fauxToolCall(name, args, { id: `oauth-${Math.random()}` });
        faux.setResponses([
          fauxAssistantMessage([toolCall], { stopReason: "toolUse" }),
          ({ messages }) => {
            for (const message of messages) {
              if (message.role === "toolResult" && message.toolCallId === toolCall.id) {
                results.push(
                  message.content
                    .flatMap((part) => (part.type === "text" ? [part.text] : []))
                    .join(""),
                );
              }
            }
            return fauxAssistantMessage([fauxText("Done.")]);
          },
        ]);
        const submission = await chat.submit(
          { type: "input", content: "go", requestId: `web:${Math.random()}` },
          ctx,
        );
        expect((await submission.wait(ctx)).status).toBe("done");
      };

      // Not signed in yet, and its tools not listed: refused before anything is sent.
      await harness.commit(async (tx) => {
        const tools = await tx.doc(PlugTools, id, null);
        tools.tools = [{ name: "zones", description: "Zones", inputSchema: '{"type":"object"}' }];
        tools.fetchedAt = 1;
        tools.protocolVersion = "2025-06-18";
      }, ctx);
      await run();
      expect(results[0]).toContain("isn't signed in");

      const { state } = await signIn(dispatch, id);
      await dispatch(
        request(`/api/plugs/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`),
      );
      const version = (set?: string) =>
        harness.commit(async (tx) => {
          const tools = await tx.doc(PlugTools, id, null);
          if (set !== undefined) tools.protocolVersion = set;
          return tools.protocolVersion;
        }, ctx);
      // The new sign-in may reach another server: what the old one spoke is forgotten (MIPI-274).
      expect(await version()).toBeUndefined();
      forgetSession(`${id} ${MCP}`);
      await run();
      expect(results[1]).toContain("ok");
      // The first call after it says again what the server speaks.
      expect(await version()).toBe("2025-06-18");
      forgetSession(`${id} ${MCP}`);
      const before = server.seen.length;
      await run();
      expect(results[2]).toContain("ok");
      const calls = server.seen.slice(before).filter(({ url }) => url === MCP);
      // As after an eviction: what is stored says that it is an older server.
      expect(calls.map(({ body }) => (JSON.parse(body) as Rpc).method)).toEqual([
        "initialize",
        "notifications/initialized",
        "tools/call",
      ]);
      expect(
        calls.every(({ headers }) => headers.get("Authorization") === `Bearer ${ACCESS}`),
      ).toBe(true);

      // A server that seems to have gone back a version once isn't taken for an older one from then on.
      await version("2026-07-28");
      forgetSession(`${id} ${MCP}`);
      await run();
      expect(results[3]).toContain("ok");
      expect(await version()).toBe("2026-07-28");

      // The bot never sees the sign-in among its secrets, and can't use it with secret_request.
      await run("vault_list", {});
      expect(results[4]).toBe("[]");
      const secretId = await harness.commit(async (tx) => {
        const one = (await tx.doc(PlugsDoc)).plugs[0]!;
        return one.auth.kind === "oauth" ? one.auth.secretId : undefined;
      }, ctx);
      await run("secret_request", { secretId: secretId!, url: MCP, method: "POST", body: "{}" });
      expect(results[5]).toContain("connected OAuth sign-in");

      // Signed out: forgotten too.
      await dispatch(request(`/api/plugs/${id}/oauth/disconnect`, "POST", {}));
      expect(await version()).toBeUndefined();
    }));
});

describe("a plug's OAuth sign-in as Settings sends it", () => {
  it("takes an OAuth sign-in as a plug's auth without a link, and refuses one that names a Vault item", () => {
    expect(checkAuth({ kind: "oauth" })).toEqual({ ok: true, value: { kind: "oauth" } });
    expect(checkAuth({ kind: "oauth", manualClientId: "my-client" })).toEqual({
      ok: true,
      value: { kind: "oauth", manualClientId: "my-client" },
    });
    expect(checkAuth({ kind: "oauth", secretId: "sec_000000000000000000000000" })).toMatchObject({
      ok: false,
    });
    expect(checkAuth({ kind: "oauth", clientSecret: "x" })).toMatchObject({ ok: false });
    expect(checkAuth({ kind: "oauth", manualClientId: "bad\nid" })).toMatchObject({ ok: false });
  });
});
