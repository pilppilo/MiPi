import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { Vault } from "../src/agent/vault.ts";
import { toBase64 } from "../src/lib/vault-key.ts";
import { MAX_PERSONAL_CIPHERTEXT_BYTES } from "../src/lib/vault-personal.ts";
import worker from "../src/worker/index.ts";
import { PROVIDER_SETTINGS_CHANGED, type VaultItem, type VaultList } from "../src/protocol.ts";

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
const keyWrap = {
  wrapped: toBase64(new Uint8Array(48)),
  iv: toBase64(new Uint8Array(12)),
  keyVersion: 1,
};
const keyPair = {
  passphrase: {
    ...keyWrap,
    params: { kdf: "pbkdf2", salt: toBase64(new Uint8Array(16)), iterations: 600_000 },
  },
  recovery: keyWrap,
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
      answer = () => Response.json({ data: [{ id: "big-model" }] });
      expect(
        await metadata(
          await post({
            kind: "custom",
            baseUrl: "https://llm.example.com/v1",
            api: "openai-completions",
            apiKey: draftKey,
          }),
          200,
        ),
      ).toMatchObject({ models: [{ id: "big-model", name: "big-model", inCatalog: false }] });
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
      { id: "mipi", label: "MiPi", kind: "secret" },
      {
        id: "bitwarden-login",
        label: "Bitwarden logins",
        kind: "login",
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

  it("authenticates personal reads and validates mutations before the DO", async () => {
    const request = api("personal-vault-validation");
    expect((await request(PERSONAL + "/status", { token: "" })).status).toBe(401);
    expect((await request(PERSONAL_ITEMS, { token: "test-admin-token" })).status).toBe(401);
    expect(
      (await request(PERSONAL + "/setup", { method: "POST", site: "cross-site" })).status,
    ).toBe(403);
    expect((await request(PERSONAL + "/keys", { method: "PUT", origin: "" })).status).toBe(403);
    expect(
      (await request(PERSONAL_ITEMS + "/" + ID, { method: "DELETE", site: "same-site" })).status,
    ).toBe(403);
    expect(
      (await request(PERSONAL_ITEMS, { method: "POST", body: "{}", media: "text/plain" })).status,
    ).toBe(415);
    expect(
      (
        await request(PERSONAL_ITEMS, {
          method: "POST",
          body: JSON.stringify("x".repeat(64 * 1024)),
        })
      ).status,
    ).toBe(413);
    for (const extra of [
      { name: "plaintext" },
      { hint: "plaintext" },
      { policy: null },
      { category: "token" },
      { iv: "AAAA" },
      { ciphertext: "!!!!" },
      { keyVersion: 0 },
      { id: "invalid" },
    ]) {
      expect(
        (
          await request(PERSONAL_ITEMS, {
            method: "POST",
            body: JSON.stringify({ ...opaqueItem, ...extra }),
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await request(PERSONAL + "/setup", {
          method: "POST",
          body: JSON.stringify({
            ...keyPair,
            passphrase: {
              ...keyPair.passphrase,
              params: { ...keyPair.passphrase.params, iterations: 1 },
            },
          }),
        })
      ).status,
    ).toBe(400);
  });

  it("stores only opaque personal items, including when the bot vault is locked", async () => {
    const owner = "personal-vault-crud";
    const request = api(owner);
    const send = (path: string, method: string, input: unknown) =>
      request(path, { method, body: JSON.stringify(input) });
    const { item: bot } = await metadata<VaultItem>(await send(ITEMS, "POST", INPUT), 201);
    const agent = env.AGENT.getByName(owner);
    await runInDurableObject(agent, async (_instance, state) => {
      const vault = new Vault(state.storage.sql);
      await vault.open({
        current: toBase64(new Uint8Array(32).fill(7)),
        previous: env.MIPI_VAULT_KEY,
      });
    });
    await evictDurableObject(agent);
    expect((await metadata<VaultList>(await request(ITEMS), 200)).status.state).toBe("locked");
    const status = PERSONAL + "/status";
    const setup = PERSONAL + "/setup";
    const itemPath = PERSONAL_ITEMS + "/" + ID;
    const { id, ...changes } = opaqueItem;
    expect(await (await request(status)).json()).toEqual({
      configured: false,
      counts: { login: 0, payment: 0, contact: 0, note: 0 },
    });
    expect((await send(PERSONAL_ITEMS, "POST", opaqueItem)).status).toBe(409);
    expect((await send(setup, "POST", keyPair)).status).toBe(201);
    expect((await send(setup, "POST", keyPair)).status).toBe(409);
    const created = await send(PERSONAL_ITEMS, "POST", opaqueItem);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      item: { ...opaqueItem, createdAt: expect.any(Number) },
    });
    expect((await send(PERSONAL_ITEMS, "POST", opaqueItem)).status).toBe(409);
    expect(await (await request(status)).json()).toMatchObject({
      counts: { login: 1 },
      keys: keyPair,
    });
    expect(await (await request(PERSONAL_ITEMS)).json()).toEqual({
      items: [expect.objectContaining({ id })],
    });

    let row = await runInDurableObject(agent, (_instance, state) =>
      state.storage.sql
        .exec("SELECT name, hint, policy, tier, provider FROM app_vault_items WHERE id = ?", id)
        .one(),
    );
    expect(row).toEqual({
      name: null,
      hint: null,
      policy: null,
      tier: "personal",
      provider: "mipi",
    });
    expect((await send(PERSONAL_ITEMS + "/" + bot.id, "PATCH", changes)).status).toBe(404);
    expect((await request(PERSONAL_ITEMS + "/" + bot.id, { method: "DELETE" })).status).toBe(404);
    expect((await send(ITEMS + "/" + id, "PATCH", { name: "plaintext" })).status).toBe(404);
    expect((await request(ITEMS + "/" + id, { method: "DELETE" })).status).toBe(404);
    expect((await send(itemPath, "PATCH", { ...changes, name: "plaintext" })).status).toBe(400);
    expect((await send(itemPath, "PATCH", { ...changes, category: "note" })).status).toBe(200);
    row = await runInDurableObject(agent, (_instance, state) =>
      state.storage.sql
        .exec("SELECT name, hint, policy, category FROM app_vault_items WHERE id = ?", id)
        .one(),
    );
    expect(row).toEqual({ name: null, hint: null, policy: null, category: "note" });
    const passphrase = { ...keyPair.passphrase, iv: toBase64(new Uint8Array(12).fill(7)) };
    expect((await send(PERSONAL + "/keys", "PUT", { passphrase })).status).toBe(200);
    expect(await (await request(status)).json()).toMatchObject({
      counts: { login: 0, note: 1 },
      keys: { passphrase, recovery: keyWrap },
    });
    const rotatedRecovery = { ...keyWrap, wrapped: toBase64(new Uint8Array(48).fill(9)) };
    const keysPath = PERSONAL + "/keys";
    expect(
      (
        await send(keysPath, "PUT", {
          passphrase,
          recovery: { ...rotatedRecovery, keyVersion: 2 },
        })
      ).status,
    ).toBe(400);
    const rotated = await send(keysPath, "PUT", { passphrase, recovery: rotatedRecovery });
    expect(rotated.status).toBe(200);
    expect(await rotated.json()).toMatchObject({ keys: { passphrase, recovery: rotatedRecovery } });
    expect((await request(itemPath, { method: "DELETE" })).status).toBe(204);
    expect((await request(itemPath, { method: "DELETE" })).status).toBe(404);
    expect(await (await request(PERSONAL_ITEMS)).json()).toEqual({ items: [] });
  });

  it("leaves room in the request body for metadata at the ciphertext limit", async () => {
    const request = api("personal-vault-size-limit");
    const post = (path: string, body: unknown) =>
      request(path, { method: "POST", body: JSON.stringify(body) });
    expect((await post(PERSONAL + "/setup", keyPair)).status).toBe(201);
    const item = { ...opaqueItem, category: "payment" };
    expect(
      (
        await post(PERSONAL_ITEMS, {
          ...item,
          ciphertext: toBase64(new Uint8Array(MAX_PERSONAL_CIPHERTEXT_BYTES + 1)),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(PERSONAL_ITEMS, {
          ...item,
          ciphertext: toBase64(new Uint8Array(MAX_PERSONAL_CIPHERTEXT_BYTES)),
        })
      ).status,
    ).toBe(201);
  });

  it("validates the store Connect route and passes only a provider's own safe reason", async () => {
    const request = api("vault-http-store-setup");
    const setup = "/api/vault/stores/bitwarden-login/setup";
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
      error: "Turn Bitwarden logins on in Settings → Vault first",
    });
    const enabled = "/api/vault/stores/bitwarden-login/enabled";
    const choices = "/api/vault/stores/bitwarden-login/choices";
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
    const listedLogin = listed.providers.find(({ id }) => id === "bitwarden-login");
    expect(listedLogin?.enabled).toBe(true);
    expect(listedLogin?.setup).toMatchObject({ connected: false });
    // On but not connected: nothing to list yet.
    expect(await (await request(choices)).json()).toEqual({
      error: "Connect Bitwarden logins in Vault first",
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
