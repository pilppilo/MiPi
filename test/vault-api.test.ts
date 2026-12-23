import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { Vault } from "../src/agent/vault.ts";
import { toBase64 } from "../src/lib/vault-key.ts";
import worker from "../src/worker/index.ts";
import {
  type DiscoveredModel,
  PROVIDER_SETTINGS_CHANGED,
  type VaultItem,
  type VaultList,
} from "../src/protocol.ts";

const PERSONAL = "/api/vault/personal";
const PERSONAL_ITEMS = PERSONAL + "/items";
const ID = "sec_abcdefabcdefabcdefabcdef";
const opaqueItem = {
  id: ID,
  category: "login",
  ciphertext: toBase64(new Uint8Array(32)),
  iv: toBase64(new Uint8Array(12)),
  keyVersion: 1,
};
const ORIGIN = "https://mipi.example:8443";
const ITEMS = "/api/vault/items";
const VALUE = "test-value-only-for-the-vault";
const POLICY = {
  botAccess: "none",
  bots: [],
  hosts: ["api.example.com"],
  methods: ["GET"],
  inject: { header: "Authorization", template: "Bearer {}" },
};
const INPUT = { value: VALUE, name: "Example token", category: "token", policy: POLICY };
const MOVE_LOGIN = {
  category: "site-login",
  value: VALUE,
  name: "Forum login",
  policy: {
    botAccess: "first-use",
    bots: [1],
    hosts: ["forum.example.com"],
    methods: ["GET"],
    inject: { header: "Cookie", template: "[site login session]" },
    login: {
      page: "https://forum.example.com/login",
      action: "https://forum.example.com/login",
      username: "owner",
      usernameField: "username",
      passwordField: "password",
    },
  },
};

function api(owner: string) {
  return async (
    path: string,
    {
      method = "GET",
      token = "test-spike-token",
      origin = ORIGIN,
      site = "same-origin",
      media = "application/json",
      body,
    }: {
      method?: string;
      token?: string;
      origin?: string;
      site?: string;
      media?: string;
      body?: string;
    } = {},
  ) => {
    const response = await worker.fetch(
      new Request(ORIGIN + path, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(origin ? { Origin: origin } : {}),
          ...(site ? { "Sec-Fetch-Site": site } : {}),
          ...(body !== undefined && media ? { "Content-Type": media } : {}),
        },
        ...(body === undefined ? {} : { body }),
      }),
      { ...env, MIPI_OWNER: owner } as unknown as Env,
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Vary")).toBe("Origin, Sec-Fetch-Site");
    return response;
  };
}

async function metadata<T>(response: Response, expectedStatus: number): Promise<T> {
  expect(response.status).toBe(expectedStatus);
  const text = await response.text();
  expect(text).not.toMatch(
    /ciphertext|"iv"|keyVersion|"value"|test-value-only-for-the-vault|replacement-value-only/,
  );
  return JSON.parse(text) as T;
}

describe("the owner Vault API", () => {
  it("requires owner auth, same-origin JSON, and keeps provider credentials out of item listings", async () => {
    const request = api("vault-provider-http");
    const key = "/api/vault/providers/opencode-go/key";
    const probe = "/api/vault/providers/opencode-go/test";
    const body = JSON.stringify({ apiKey: VALUE });
    expect((await request(key, { method: "PUT", token: "", body })).status).toBe(401);
    expect((await request(key, { method: "PUT", site: "cross-site", body })).status).toBe(403);
    expect((await request(key, { method: "PUT", body, media: "text/plain" })).status).toBe(415);
    expect((await request(probe, { method: "POST", body: "{}", origin: "" })).status).toBe(403);
    expect((await request(probe, { method: "POST" })).status).toBe(415);
    expect((await request(key, { method: "DELETE", origin: "" })).status).toBe(403);
    const saved = await request(key, { method: "PUT", body });
    expect(saved.status).toBe(204);
    expect(await saved.text()).toBe("");
    expect(await metadata<VaultList>(await request(ITEMS), 200)).toMatchObject({ items: [] });
    expect(await metadata<{ items: unknown[] }>(await request(PERSONAL_ITEMS), 200)).toEqual({
      items: [],
    });
    const agent = env.AGENT.getByName("vault-provider-http");
    await agent.exportBegin();
    try {
      const rows = [];
      let cursor;
      do {
        const page = await agent.exportPage(cursor);
        rows.push(...page.rows);
        cursor = page.next;
      } while (cursor !== undefined);
      expect(rows.filter(({ table }) => table === "app_vault_items")).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain(VALUE);
    } finally {
      await agent.exportEnd();
    }
    expect((await request(key, { method: "DELETE" })).status).toBe(204);
  });

  it("looks up typed model facts using the shipped catalogs and requires an owner request", async () => {
    const request = api("vault-http-model-lookup");
    const path = "/api/vault/providers/model-lookup";
    const body = JSON.stringify({ provider: "anthropic", modelId: "claude-sonnet-4-6" });
    expect((await request(path, { method: "POST", token: "", body })).status).toBe(401);
    expect((await request(path, { method: "POST", site: "cross-site", body })).status).toBe(403);
    expect((await request(path, { method: "GET" })).status).toBe(405);
    const post = (provider: string, modelId: string) =>
      request(path, { method: "POST", body: JSON.stringify({ provider, modelId }) });
    expect((await post("gateway", "has spaces")).status).toBe(400);
    const own = await metadata<Record<string, unknown>>(
      await post("anthropic", "claude-sonnet-4-6"),
      200,
    );
    expect(own).toMatchObject({ inCatalog: true, reasoning: true });
    const other = await metadata<Record<string, unknown>>(
      await post("gateway", "claude-sonnet-4-6"),
      200,
    );
    expect(other).toEqual({ ...own, inCatalog: false });
    expect(other).not.toHaveProperty("api");
    expect(other).not.toHaveProperty("cost");
    const unknown = await metadata<Record<string, unknown>>(
      await post("gateway", "brand-new"),
      200,
    );
    expect(unknown).toMatchObject({
      inCatalog: false,
      contextWindow: 128_000,
      maxTokens: 16_000,
      reasoning: false,
      input: ["text"],
    });
  });

  it("discovers a saved provider's and a draft's live models, checks drafts as a save does, and leaks no key", async () => {
    const request = api("vault-http-discover");
    const discover = "/api/vault/providers/discover";
    const draftKey = "draft-key-only-for-this-request";
    const post = (body: unknown, options: { site?: string; origin?: string } = {}) =>
      request(discover, { method: "POST", body: JSON.stringify(body), ...options });
    // Owner auth, same origin, JSON, POST only.
    expect((await request(discover, { method: "POST", token: "", body: "{}" })).status).toBe(401);
    expect(
      (await post({ kind: "saved", provider: "opencode-go" }, { site: "cross-site" })).status,
    ).toBe(403);
    expect((await request(discover, { method: "GET" })).status).toBe(405);
    // The shape is checked first; a bad field is named, the key never.
    const bad = await post({
      kind: "custom",
      baseUrl: "https://llm.example.com/v1",
      api: "openai-completions",
      apiKey: draftKey,
      extra: 1,
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain(draftKey);
    // A draft endpoint gets a save's checks: https, no own or local host, no secret headers.
    for (const draft of [
      { kind: "custom", baseUrl: "http://llm.example.com/v1", api: "openai-completions" },
      { kind: "custom", baseUrl: "https://localhost/v1", api: "openai-completions" },
      {
        kind: "custom",
        baseUrl: "https://llm.example.com/v1",
        api: "openai-completions",
        headers: { "X-Api-Key": "x" },
      },
      { kind: "builtin", provider: "anthropic", baseUrl: "https://10.0.0.1/v1" },
      { kind: "builtin", provider: "not-a-provider" },
    ]) {
      expect((await post(draft)).status, JSON.stringify(draft)).toBe(400);
    }

    const before = globalThis.fetch;
    const seen: { url: string; auth: string | null; key: string | null }[] = [];
    let answer: () => Response = () =>
      Response.json({
        data: [{ id: "claude-sonnet-4-5" }, { id: "brand-new-model", display_name: "Brand new" }],
      });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        !url.startsWith("https://api.anthropic.com/") &&
        !url.startsWith("https://llm.example.com/") &&
        !url.startsWith("https://opencode.ai/")
      )
        return before(input, init);
      const headers = new Headers(init?.headers);
      seen.push({ url, auth: headers.get("Authorization"), key: headers.get("x-api-key") });
      expect(init?.redirect).toBe("manual");
      return answer();
    });
    try {
      // A built-in draft: its own endpoint, its API's key header, catalog facts for a known model.
      const builtin = await metadata<{
        status: string;
        models: { id: string; inCatalog: boolean; contextWindow?: number }[];
      }>(await post({ kind: "builtin", provider: "anthropic", apiKey: draftKey }), 200);
      expect(seen.at(-1)).toMatchObject({
        url: "https://api.anthropic.com/v1/models",
        key: draftKey,
      });
      expect(builtin.status).toBe("ok");
      const brandNew = builtin.models.find(({ id }) => id === "brand-new-model");
      expect(brandNew).toMatchObject({ name: "Brand new", inCatalog: false });
      // A custom draft, OpenAI-shaped.
      answer = () =>
        Response.json({
          data: [
            {
              id: "big-model",
              capabilities: { reasoning: { supported: true, effort: ["none", "high"] } },
            },
            { id: "id-only" },
          ],
        });
      const customDraft = await metadata<{ models: DiscoveredModel[] }>(
        await post({
          kind: "custom",
          baseUrl: "https://llm.example.com/v1",
          api: "openai-completions",
          apiKey: draftKey,
        }),
        200,
      );
      expect(customDraft).toMatchObject({
        models: [
          {
            id: "big-model",
            name: "big-model",
            inCatalog: false,
            publishedEfforts: {
              off: "none",
              minimal: null,
              low: null,
              medium: null,
              high: "high",
              xhigh: null,
              max: null,
            },
          },
          { id: "id-only" },
        ],
      });
      expect(customDraft.models[1]).not.toHaveProperty("publishedEfforts");
      expect(seen.at(-1)).toMatchObject({
        url: "https://llm.example.com/v1/models",
        auth: `Bearer ${draftKey}`,
      });
      // Failures are MiPi's words: the key and the answer stay out.
      answer = () => new Response(draftKey, { status: 401, headers: { "x-echo": draftKey } });
      const refused = await post({
        kind: "custom",
        baseUrl: "https://llm.example.com/v1",
        api: "openai-completions",
        apiKey: draftKey,
      });
      expect(refused.status).toBe(503);
      const refusedText = await refused.text();
      expect(refusedText).not.toContain(draftKey);
      expect(JSON.parse(refusedText)).toEqual({ error: "The provider refused the key (HTTP 401)" });
      answer = () =>
        new Response(null, { status: 302, headers: { Location: "https://evil.example/" } });
      expect(
        await (
          await post({
            kind: "custom",
            baseUrl: "https://llm.example.com/v1",
            api: "openai-completions",
          })
        ).json(),
      ).toEqual({
        error: "The provider answered with a redirect",
      });

      // A saved provider is read with its own key, and the result shows as its connection status.
      const key = "/api/vault/providers/opencode-go/key";
      expect(
        (await request(key, { method: "PUT", body: JSON.stringify({ apiKey: VALUE }) })).status,
      ).toBe(204);
      answer = () => Response.json({ data: [{ id: "deepseek-v4.1-flash" }] });
      const saved = await metadata<{ models: { id: string; inCatalog: boolean }[] }>(
        await post({ kind: "saved", provider: "opencode-go" }),
        200,
      );
      expect(seen.at(-1)).toMatchObject({
        url: "https://opencode.ai/inference/go/v1/models",
        auth: `Bearer ${VALUE}`,
      });
      expect(saved.models).toEqual([
        expect.objectContaining({ id: "deepseek-v4.1-flash", inCatalog: true }),
      ]);
      expect((await post({ kind: "saved", provider: "openai" })).status).toBe(404);
      expect(JSON.stringify(seen)).not.toContain("evil.example");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("probes enabled providers without exposing an upstream credential echo", async () => {
    const request = api("vault-http-probe");
    const key = "/api/vault/providers/opencode-go/key";
    const probe = "/api/vault/providers/opencode-go/test";
    expect(
      (await request(key, { method: "PUT", body: JSON.stringify({ apiKey: VALUE }) })).status,
    ).toBe(204);
    expect(
      (
        await request(key, {
          method: "PUT",
          body: JSON.stringify({
            apiKey: "stale-draft",
            expectedBaseUrl: "https://previous.example",
          }),
        })
      ).status,
    ).toBe(400);
    const before = globalThis.fetch;
    let status = 200;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== "https://opencode.ai/inference/go/v1/models")
        return before(input, init);
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${VALUE}`);
      return new Response(VALUE, { status, headers: { "x-provider-detail": VALUE } });
    });
    try {
      expect(await metadata(await request(probe, { method: "POST", body: "{}" }), 200)).toEqual({
        status: 200,
      });
      status = 401;
      expect(await metadata(await request(probe, { method: "POST", body: "{}" }), 503)).toEqual({
        error: "The provider answered HTTP 401",
      });
      for (const id of ["openai", "missing"]) {
        expect(
          (await request(`/api/vault/providers/${id}/test`, { method: "POST", body: "{}" })).status,
        ).toBe(404);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("checks expectedProvider before writing a provider key", async () => {
    const request = api("vault-http-expected-provider");
    const key = "/api/vault/providers/opencode-go/key";
    const probe = "/api/vault/providers/opencode-go/test";
    const put = (body: unknown) => request(key, { method: "PUT", body: JSON.stringify(body) });
    // No saved setting yet: `null` matches.
    expect((await put({ apiKey: VALUE, expectedProvider: null })).status).toBe(204);
    // A stale editor's setting is refused before the key changes.
    expect(
      await metadata(
        await put({
          apiKey: "stale-draft",
          expectedProvider: {
            kind: "builtin",
            id: "opencode-go",
            enabled: true,
            baseUrl: "https://previous.example/v1",
          },
        }),
        400,
      ),
    ).toEqual({ error: PROVIDER_SETTINGS_CHANGED });
    // A malformed setting is refused at the HTTP boundary.
    expect((await put({ apiKey: "stale-draft", expectedProvider: { kind: "other" } })).status).toBe(
      400,
    );
    const before = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== "https://opencode.ai/inference/go/v1/models")
        return before(input, init);
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${VALUE}`);
      return new Response("{}", { status: 200 });
    });
    try {
      expect(await metadata(await request(probe, { method: "POST", body: "{}" }), 200)).toEqual({
        status: 200,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("allows deleting a provider key while the Vault is locked", async () => {
    const owner = "vault-http-provider-locked";
    const request = api(owner);
    const key = "/api/vault/providers/opencode-go/key";
    const body = JSON.stringify({ apiKey: VALUE });
    expect((await request(key, { method: "PUT", body })).status).toBe(204);
    const agent = env.AGENT.getByName(owner);
    await runInDurableObject(agent, async (_instance, state) => {
      const vault = new Vault(state.storage.sql);
      await vault.open({
        current: toBase64(new Uint8Array(32).fill(9)),
        previous: env.MIPI_VAULT_KEY,
      });
    });
    await evictDurableObject(agent);
    expect(await metadata(await request(key, { method: "PUT", body }), 409)).toEqual({
      error: expect.stringMatching(/^locked:/),
    });
    expect((await request(key, { method: "DELETE" })).status).toBe(204);
    await evictDurableObject(agent);
    expect((await request(key, { method: "PUT", body })).status).toBe(204);
  });
  it("requires owner auth and both exact origin signals for all mutations", async () => {
    const request = api("vault-http-auth");
    expect((await request(ITEMS, { token: "" })).status).toBe(401);
    expect((await request(ITEMS, { token: "test-admin-token" })).status).toBe(401);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect((await request(ITEMS, { method, origin: "" })).status).toBe(403);
      expect((await request(ITEMS, { method, origin: "http://mipi.example:8443" })).status).toBe(
        403,
      );
      expect((await request(ITEMS, { method, origin: "https://mipi.example" })).status).toBe(403);
      for (const site of ["", "same-site", "cross-site", "none"]) {
        expect((await request(ITEMS, { method, site })).status).toBe(403);
      }
    }
    expect((await request("/api/vault/missing")).status).toBe(404);
  });

  it("limits bodies, requires JSON, and validates ids and audit queries", async () => {
    const request = api("vault-http-validation");
    for (const method of ["POST", "PUT", "PATCH"]) {
      expect((await request(ITEMS, { method })).status).toBe(415);
      expect((await request(ITEMS, { method, media: "text/plain", body: "{}" })).status).toBe(415);
      expect(
        (await request(ITEMS, { method, body: '"' + "x".repeat(32 * 1024) + '"' })).status,
      ).toBe(413);
      expect((await request(ITEMS, { method, body: "{" })).status).toBe(400);
    }
    expect(
      (await request(ITEMS, { method: "POST", body: JSON.stringify({ ...INPUT, value: 1 }) }))
        .status,
    ).toBe(400);
    expect(
      (await request(ITEMS, { method: "POST", body: JSON.stringify({ ...INPUT, value: "short" }) }))
        .status,
    ).toBe(400);
    expect((await request(ITEMS + "/not-an-id", { method: "DELETE" })).status).toBe(400);
    const unknown = ITEMS + "/sec_000000000000000000000000";
    for (const query of [
      "?limit=0",
      "?limit=201",
      "?limit=2&limit=3",
      "?before=-1",
      "?before=1e4",
      "?other=1",
    ]) {
      expect((await request(unknown + "/audit" + query)).status).toBe(400);
    }
    expect((await request(unknown + "/audit")).status).toBe(404);
  });

  it("creates, lists, edits, and deletes on the real DO, and retains the audit", async () => {
    const owner = "vault-http-crud";
    const request = api(owner);
    const { item } = await metadata<VaultItem>(
      await request(ITEMS, {
        method: "POST",
        media: "application/json; charset=utf-8",
        body: JSON.stringify(INPUT),
      }),
      201,
    );
    expect(item.id).toMatch(/^sec_[a-f0-9]{24}$/);
    expect(item.name).toBe(INPUT.name);
    expect(item.policy.bots).toEqual([]);
    const path = ITEMS + "/" + item.id;

    const personal = await runInDurableObject(
      env.AGENT.getByName(owner),
      async (_instance, state) => {
        const vault = new Vault(state.storage.sql);
        await vault.recordDenied(
          {
            secretId: item.id,
            intent: "read",
            method: "GET",
            url: "https://api.example.com/data?private=yes",
          },
          { conversationId: 1, tool: "secret_get" },
          "Owner denied",
        );
        return vault.putPersonal({
          category: "login",
          ciphertext: new Uint8Array([1]),
          iv: new Uint8Array(12),
          keyVersion: 1,
        });
      },
    );

    const list = await metadata<VaultList>(await request(ITEMS), 200);
    expect(list.status).toEqual({ state: "open" });
    expect(list.providers).toEqual([
      { id: "mipi", label: "MiPi", secrets: true, logins: false },
      {
        id: "bitwarden",
        label: "Bitwarden",
        secrets: true,
        logins: true,
        enabled: false,
        setup: expect.objectContaining({ connected: false, choices: true }),
      },
    ]);
    expect(list.items).toEqual([{ ...item, lastUsedAt: expect.any(Number) }]);
    for (const method of ["PATCH", "DELETE"]) {
      expect(
        (
          await request(ITEMS + "/" + personal, {
            method,
            ...(method === "PATCH" ? { body: '{"name":"Renamed"}' } : {}),
          })
        ).status,
      ).toBe(404);
    }
    expect((await request(ITEMS + "/" + personal + "/audit")).status).toBe(404);

    const updated = await metadata<VaultItem>(
      await request(path, {
        method: "PATCH",
        body: JSON.stringify({ name: "Rotated token", value: "replacement-value-only" }),
      }),
      200,
    );
    expect(updated.item).toMatchObject({
      id: item.id,
      name: "Rotated token",
      createdAt: item.createdAt,
      lastUsedAt: expect.any(Number),
    });
    expect((await request(path, { method: "DELETE" })).status).toBe(204);
    expect((await request(path, { method: "DELETE" })).status).toBe(404);
    expect((await metadata<VaultList>(await request(ITEMS), 200)).items).toEqual([]);
    const audit = await metadata<{ rows: unknown[] }>(await request(path + "/audit?limit=1"), 200);
    expect(audit.rows).toEqual([
      expect.objectContaining({ tool: "secret_get", decision: "denied", path: "/data" }),
    ]);
    expect(await metadata(await request(path + "/audit?before=1"), 200)).toEqual({ rows: [] });
  });

  it("returns 409 for creation and replacement while locked and still allows metadata edits", async () => {
    const owner = "vault-http-locked";
    const request = api(owner);
    const { item } = await metadata<VaultItem>(
      await request(ITEMS, { method: "POST", body: JSON.stringify(INPUT) }),
      201,
    );
    const path = ITEMS + "/" + item.id;
    const agent = env.AGENT.getByName(owner);

    // Rewrap the test vault under a different key, then reopen the DO with its original binding.
    await runInDurableObject(agent, async (_instance, state) => {
      const vault = new Vault(state.storage.sql);
      await vault.open({
        current: toBase64(new Uint8Array(32).fill(7)),
        previous: env.MIPI_VAULT_KEY,
      });
      expect(vault.lock.state).toBe("open");
    });
    await evictDurableObject(agent);

    const list = await metadata<VaultList>(await request(ITEMS), 200);
    expect(list.status.state).toBe("locked");
    expect(
      await metadata(await request(ITEMS, { method: "POST", body: JSON.stringify(INPUT) }), 409),
    ).toEqual({ error: expect.stringMatching(/^locked:/) });
    expect(
      await metadata(
        await request(path, {
          method: "PATCH",
          body: JSON.stringify({ value: "replacement-value-only" }),
        }),
        409,
      ),
    ).toEqual({ error: expect.stringMatching(/^locked:/) });
    expect(
      await metadata<VaultItem>(
        await request(path, {
          method: "PATCH",
          body: JSON.stringify({ name: "Renamed while locked" }),
        }),
        200,
      ),
    ).toEqual({ item: { ...item, name: "Renamed while locked", updatedAt: expect.any(Number) } });
  });

  it("retires personal writes and keeps migration behind owner auth and same-origin checks", async () => {
    const request = api("personal-vault-validation");
    const keys = PERSONAL + "/keys";
    const item = PERSONAL_ITEMS + "/" + ID;
    const body = "{}";
    expect((await request(PERSONAL + "/status", { token: "" })).status).toBe(401);
    expect((await request(PERSONAL_ITEMS, { token: "test-admin-token" })).status).toBe(401);
    expect((await request(keys, { method: "DELETE", token: "" })).status).toBe(401);
    expect((await request(keys, { method: "DELETE", site: "cross-site" })).status).toBe(403);
    expect((await request(item, { method: "DELETE", site: "same-site" })).status).toBe(403);
    expect((await request(item + "/move", { method: "POST", body, origin: "" })).status).toBe(403);
    expect((await request(item + "/move", { method: "POST", body })).status).toBe(400);
    expect((await request(PERSONAL + "/setup", { method: "POST", body })).status).toBe(404);
    expect((await request(keys, { method: "PUT", body })).status).toBe(405);
    expect((await request(PERSONAL_ITEMS, { method: "POST", body })).status).toBe(405);
    expect((await request(item, { method: "PATCH", body })).status).toBe(405);
  });

  it("keeps old encrypted rows accessible while locked and wipes only the personal keys when empty", async () => {
    const owner = "personal-vault-cleanup";
    const request = api(owner);
    const status = PERSONAL + "/status";
    const keyPath = PERSONAL + "/keys";
    const agent = env.AGENT.getByName(owner);
    const { item: bot } = await metadata<VaultItem>(
      await request(ITEMS, { method: "POST", body: JSON.stringify(INPUT) }),
      201,
    );
    await runInDurableObject(agent, async (_instance, state) => {
      const sql = state.storage.sql;
      const vault = new Vault(sql);
      await vault.open({
        current: toBase64(new Uint8Array(32).fill(7)),
        previous: env.MIPI_VAULT_KEY,
      });
      const wrapped = new Uint8Array(48);
      const iv = new Uint8Array(12);
      sql.exec(
        "INSERT INTO app_vault_keys (id, wrapped, iv, params, key_version, created_at, updated_at) " +
          "VALUES ('personal:passphrase', ?, ?, ?, 1, 0, 0), ('personal:recovery', ?, ?, NULL, 1, 0, 0)",
        wrapped,
        iv,
        JSON.stringify({ kdf: "pbkdf2", salt: toBase64(new Uint8Array(16)), iterations: 600_000 }),
        wrapped,
        iv,
      );
      vault.putPersonal(
        {
          category: "login",
          ciphertext: new Uint8Array(32),
          iv,
          keyVersion: 1,
        },
        ID,
      );
    });
    await evictDurableObject(agent);
    expect((await metadata<VaultList>(await request(ITEMS), 200)).status.state).toBe("locked");
    expect(await (await request(status)).json()).toMatchObject({
      configured: true,
      counts: { login: 1 },
    });
    expect(await (await request(PERSONAL_ITEMS)).json()).toEqual({
      items: [expect.objectContaining(opaqueItem)],
    });
    const itemPath = PERSONAL_ITEMS + "/" + ID;
    expect(
      (await request(itemPath + "/move", { method: "POST", body: JSON.stringify(MOVE_LOGIN) }))
        .status,
    ).toBe(409);
    expect((await request(ITEMS + "/" + ID, { method: "DELETE" })).status).toBe(404);
    expect((await request(PERSONAL_ITEMS + "/" + bot.id, { method: "DELETE" })).status).toBe(404);
    expect((await request(keyPath, { method: "DELETE" })).status).toBe(409);
    expect((await request(itemPath, { method: "DELETE" })).status).toBe(204);
    expect(await (await request(status)).json()).toMatchObject({
      configured: true,
      counts: { login: 0 },
    });
    for (let attempt = 0; attempt < 2; attempt += 1)
      expect((await request(keyPath, { method: "DELETE" })).status).toBe(204);
    expect(await (await request(status)).json()).toEqual({
      configured: false,
      counts: { login: 0, payment: 0, contact: 0, note: 0 },
    });
    expect((await metadata<VaultList>(await request(ITEMS), 200)).items).toMatchObject([
      { id: bot.id },
    ]);
  });

  it("moves a login atomically and recognizes a retry after the object restarts", async () => {
    const owner = "personal-vault-move";
    const request = api(owner);
    await request(PERSONAL_ITEMS);
    const agent = env.AGENT.getByName(owner);
    const noteId = await runInDurableObject(agent, (_instance, state) => {
      const vault = new Vault(state.storage.sql);
      const content = { ciphertext: new Uint8Array(32), iv: new Uint8Array(12), keyVersion: 1 };
      vault.putPersonal({ ...content, category: "login" }, ID);
      return vault.putPersonal({ ...content, category: "note" });
    });
    const move = (id: string, input: unknown) =>
      request(PERSONAL_ITEMS + "/" + id + "/move", { method: "POST", body: JSON.stringify(input) });
    expect((await move(noteId, MOVE_LOGIN)).status).toBe(404);
    expect((await move(ID, { ...MOVE_LOGIN, value: "" })).status).toBe(400);
    expect(await (await request(PERSONAL_ITEMS)).json()).toEqual({
      items: expect.arrayContaining([
        expect.objectContaining({ id: ID }),
        expect.objectContaining({ id: noteId }),
      ]),
    });
    const first = await metadata<VaultItem>(await move(ID, MOVE_LOGIN), 201);
    expect(first.item).toMatchObject({ id: ID, name: MOVE_LOGIN.name, policy: MOVE_LOGIN.policy });
    await evictDurableObject(agent);
    expect(
      await metadata<VaultItem>(await move(ID, { ...MOVE_LOGIN, name: "Retry name" }), 201),
    ).toEqual(first);
    expect((await metadata<VaultList>(await request(ITEMS), 200)).items).toEqual([first.item]);
    expect(await (await request(PERSONAL_ITEMS)).json()).toEqual({
      items: [expect.objectContaining({ id: noteId })],
    });
    expect((await request(PERSONAL_ITEMS + "/" + ID, { method: "DELETE" })).status).toBe(404);
    expect((await request(PERSONAL_ITEMS + "/" + noteId, { method: "DELETE" })).status).toBe(204);
  });

  it("refuses unsafe personal login moves without changing the source row", async () => {
    const owner = "personal-vault-move-guards";
    const request = api(owner);
    const agent = env.AGENT.getByName(owner);
    const connection = await agent.fetch(
      new Request(ORIGIN, { headers: { Upgrade: "websocket" } }),
    );
    expect(connection.status).toBe(101);
    connection.webSocket?.accept();
    connection.webSocket?.close(1000);
    await runInDurableObject(agent, (_instance, state) => {
      new Vault(state.storage.sql).putPersonal(
        {
          category: "login",
          ciphertext: new Uint8Array(32),
          iv: new Uint8Array(12),
          keyVersion: 1,
        },
        ID,
      );
    });
    const post = (path: string, body: unknown) =>
      request(path, { method: "POST", body: JSON.stringify(body) });
    const route = PERSONAL_ITEMS + "/" + ID + "/move";
    const siteLogin = MOVE_LOGIN.policy.login;
    const ownSite = ORIGIN + "/login";
    const own = {
      ...MOVE_LOGIN,
      policy: {
        ...MOVE_LOGIN.policy,
        hosts: [new URL(ORIGIN).hostname],
        port: 8443,
        login: { ...siteLogin, page: ownSite, action: ownSite },
      },
    };
    expect(await metadata(await post(route, own), 400)).toMatchObject({
      error: expect.stringMatching(/own address/),
    });
    for (const invalid of [
      { ...MOVE_LOGIN, category: "token" },
      { ...MOVE_LOGIN, policy: { ...MOVE_LOGIN.policy, bots: [] } },
      { ...MOVE_LOGIN, provider: "bitwarden" },
      {
        ...MOVE_LOGIN,
        value: "",
        policy: { ...MOVE_LOGIN.policy, login: { mode: "browser", username: "owner" } },
      },
    ]) {
      expect(await metadata(await post(route, invalid), 400)).toMatchObject({
        error: "A move requires a login for MiPi.",
      });
    }

    const siteVariant = "https://www.forum.example.com/login";
    const existing = {
      ...MOVE_LOGIN,
      name: MOVE_LOGIN.name.toUpperCase(),
      policy: {
        ...MOVE_LOGIN.policy,
        hosts: ["www.forum.example.com"],
        login: { ...siteLogin, page: siteVariant, action: siteVariant },
      },
    };
    expect((await post(ITEMS, existing)).status).toBe(201);
    expect(await metadata(await post(route, MOVE_LOGIN), 400)).toMatchObject({
      error: expect.stringMatching(/another login .* already named/i),
    });
    expect(await (await request(PERSONAL_ITEMS)).json()).toEqual({
      items: [expect.objectContaining(opaqueItem)],
    });
  });

  it("returns the saved login to two overlapping core moves of the same row", async () => {
    const agent = env.AGENT.getByName("overlapping-personal-moves");
    const results = await runInDurableObject(agent, async (_instance, state) => {
      const vault = new Vault(state.storage.sql);
      await vault.open({ current: env.MIPI_VAULT_KEY, previous: undefined });
      vault.putPersonal(
        {
          category: "login",
          ciphertext: new Uint8Array(32),
          iv: new Uint8Array(12),
          keyVersion: 1,
        },
        ID,
      );
      const calls = await Promise.all([
        vault.movePersonalLogin(ID, MOVE_LOGIN),
        vault.movePersonalLogin(ID, { ...MOVE_LOGIN, name: "Retry name" }),
      ]);
      return { calls, personal: vault.listPersonalItems(), logins: vault.listBotSecrets() };
    });
    const [first, second] = results.calls;
    expect(first).toMatchObject({ ok: true, data: { item: { id: ID } } });
    expect(second).toEqual(first);
    expect(results.personal).toEqual([]);
    expect(results.logins).toEqual([expect.objectContaining({ id: ID })]);
  });

  it("validates the store Connect route and passes only a provider's own safe reason", async () => {
    const request = api("vault-http-store-setup");
    const setup = "/api/vault/stores/bitwarden/setup";
    const fields = {
      email: "owner@example.com",
      clientId: "user.6f1c2a8e-0b4d-4c55-9a3e-2f7b1d9c8e01",
      clientSecret: "client-secret-not-echoed",
    };
    const post = (body: unknown) => request(setup, { method: "POST", body: JSON.stringify(body) });
    expect((await request(setup)).status).toBe(405);
    expect((await request("/api/vault/stores/Bad%20Id/setup", { method: "DELETE" })).status).toBe(
      400,
    );
    for (const body of [
      [],
      { step: "begin" },
      { step: "begin", fields, extra: 1 },
      { step: "begin", fields: { "1bad": "x" } },
      { step: "begin", fields: { email: 7 } },
      { step: "begin", fields, key: "AAAA" },
      { step: "finish", fields },
      { step: "other", fields },
    ]) {
      expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    }
    const short = await post({ step: "finish", fields, key: toBase64(new Uint8Array(16)) });
    expect(await short.json()).toEqual({ error: "The derived key must be 32 bytes, base64" });
    // Off until turned on in Settings (MIPI-114).
    const off = await post({ step: "begin", fields });
    expect(off.status).toBe(400);
    expect(await off.json()).toEqual({
      error: "Turn Bitwarden on in Settings → Vault first",
    });
    const enabled = "/api/vault/stores/bitwarden/enabled";
    const choices = "/api/vault/stores/bitwarden/choices?kind=secret";
    for (const query of [
      "",
      "?kind=",
      "?kind=card",
      "?kind=secret&kind=login",
      "?kind=secret&kind=secret",
      "?kind=secret&extra=1",
      "?Kind=secret",
    ]) {
      const refused = await request(`/api/vault/stores/bitwarden/choices${query}`);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ error: "Expected ?kind=login or ?kind=secret only" });
    }
    expect((await request(choices)).status).toBe(400);
    expect((await request(choices, { method: "POST", body: "{}" })).status).toBe(405);
    expect((await request(enabled, { method: "POST", body: "{}" })).status).toBe(405);
    for (const body of [{}, { enabled: "yes" }, { enabled: true, extra: 1 }, []]) {
      expect(
        (await request(enabled, { method: "PUT", body: JSON.stringify(body) })).status,
        JSON.stringify(body),
      ).toBe(400);
    }
    expect(
      (
        await request("/api/vault/stores/opencode-go/enabled", {
          method: "PUT",
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(404);
    expect(
      (await request(enabled, { method: "PUT", body: JSON.stringify({ enabled: true }) })).status,
    ).toBe(204);
    const listed = await metadata<VaultList>(await request(ITEMS), 200);
    const listedLogin = listed.providers.find(({ id }) => id === "bitwarden");
    expect(listedLogin?.enabled).toBe(true);
    expect(listedLogin?.setup).toMatchObject({ connected: false });
    // On but not connected: nothing to list yet.
    expect(await (await request(choices)).json()).toEqual({
      error: "Connect Bitwarden in Vault first",
    });
    // The provider refuses before any request to Bitwarden, and the reason quotes no field.
    const begun = await post({ step: "begin", fields: { ...fields, email: "not-an-email" } });
    expect(begun.status).toBe(400);
    expect(await begun.json()).toEqual({ error: "that isn't an email address" });
    const finished = await post({
      step: "finish",
      fields: { ...fields, clientId: "organization.x" },
      key: toBase64(new Uint8Array(32).fill(3)),
    });
    expect(finished.status).toBe(400);
    const said = await finished.text();
    expect(said).toMatch(/the client_id is user/);
    expect(said).not.toContain("client-secret-not-echoed");
    expect((await post({ step: "begin", fields: {} })).status).toBe(400);
    expect(
      (await request("/api/vault/stores/opencode-go/setup", { method: "DELETE" })).status,
    ).toBe(404);
    expect((await request(setup, { method: "DELETE" })).status).toBe(204);
  });

  it("returns a clear unavailable response during maintenance", async () => {
    const owner = "vault-http-maintenance";
    const agent = env.AGENT.getByName(owner);
    await agent.exportBegin();
    try {
      const response = await api(owner)(ITEMS);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "The agent's vault is unavailable" });
    } finally {
      await agent.exportEnd();
    }
  });
});
