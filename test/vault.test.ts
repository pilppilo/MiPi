/**
 * The vault core (COD-255): keys, lock state, policy checks before decrypting, redirects, the scrubber, the ask
 * decision and the hash-chained audit. The Vault runs on a real Durable Object's SQLite; outbound requests are faked.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, Harness } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import {
  askDecision,
  askReason,
  checkPolicy,
  headerRefusal,
  keptApprovals,
  methodRefusal,
  pathMatches,
  type AskFacts,
  type SecretPolicy,
  urlRefusal,
  valueRefusal,
  categoryRefusal,
  savedApproval,
} from "../src/agent/vault-policy.ts";
import { MAX_EXTENDED_RAW_BYTES, MAX_RAW_BYTES } from "../src/agent/outbound.ts";
import { partialFormLength, scrub, scrubPattern, secretForms } from "../src/agent/vault-scrub.ts";
import {
  askFacts,
  createVaultProviders,
  readVaultRows,
  resolveBotId,
  type SecretCall,
  type SecretCaller,
  Vault,
  type VaultProvider,
  VaultProviderError,
  type VaultProviderRegistration,
  VAULT_TABLES,
  vaultOf,
} from "../src/agent/vault.ts";
import { parseVaultKey, toBase64, vaultKeyFingerprint } from "../src/lib/vault-key.ts";
import type { DiagInput } from "../src/agent/diag.ts";
import { vaultDeployCheck } from "../scripts/vault-check.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { createBot, createCobot, createSideChat } from "../src/agent/bots.ts";
import { PROFILES } from "./mipi.ts";
import { obj } from "../src/agent/pi/schema.ts";
import type { ToolRegistration } from "../src/agent/pi/durable.ts";
import { boundConversation } from "../src/agent/conversations.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import worker from "../src/worker/index.ts";

/** Turns on every installed provider, as the owner does in Settings → Vault (MIPI-116: all providers start off). */
function enableProviders(vault: Vault): void {
  for (const { id } of vault.installedProviders()) {
    if (id !== "mipi") vault.setProviderEnabled(id, true);
  }
}

const ctx = BACKGROUND_CONTEXT;
/** A registration whose provider is always configured. */
const running = (provider: VaultProvider): VaultProviderRegistration => ({
  provider: provider.provider,
  label: provider.label,
  create: () => provider,
});
const KEY_A = toBase64(new Uint8Array(32).fill(7));
const KEY_B = toBase64(new Uint8Array(32).fill(9));
const SECRET = "ghp_TestSecretValue1234567890abcdef";
const BOT = 41;

const POLICY = {
  botAccess: "auto",
  bots: [BOT],
  hosts: ["api.github.com"],
  methods: ["GET", "HEAD", "POST", "DELETE"],
  paths: ["/repos/pilppilo"],
  inject: { header: "Authorization", template: "Bearer {}" },
} as const;

const OWNER_FACTS = {
  untrustedRun: false,
  nonOwnerInput: false,
  externalInput: false,
  externalSources: [],
  automated: false,
  privateOrigins: [],
};
const caller = (overrides: Partial<SecretCaller> = {}): SecretCaller => ({
  conversationId: BOT,
  botId: BOT,
  tool: "secret_get",
  facts: OWNER_FACTS,
  ...overrides,
});
const get = (id: string, url: string, overrides: Partial<SecretCall> = {}): SecretCall => ({
  secretId: id,
  intent: "read",
  method: "GET",
  url,
  ...overrides,
});

const policy = (overrides: Record<string, unknown> = {}): SecretPolicy => {
  const checked = checkPolicy({ ...POLICY, ...overrides });
  if (!checked.ok) throw new Error(checked.reason);
  return checked.policy;
};

type Sent = { readonly url: string; readonly method: string; readonly headers: Headers };

/** A fresh object's SQLite without the vault tables its own start made. */
function withSql<T>(owner: string, run: (sql: SqlStorage) => Promise<T>): Promise<T> {
  return runInDurableObject(env.AGENT.getByName(owner), async (_instance, state) => {
    for (const table of VAULT_TABLES) state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    return run(state.storage.sql);
  });
}

/** A vault on `sql` whose requests go to `answer`, opened with KEY_A, holding one GitHub token. */
async function seeded(
  sql: SqlStorage,
  answer: (request: Request) => Response | Promise<Response> = () => new Response("ok"),
  overrides: Record<string, unknown> = {},
) {
  const sent: Sent[] = [];
  const vault = new Vault(sql, {
    fetch: async (request) => {
      sent.push({ url: request.url, method: request.method, headers: request.headers });
      return answer(request);
    },
  });
  await vault.open({ current: KEY_A, previous: undefined });
  expect(vault.lock).toEqual({ state: "open" });
  const saved = await vault.saveBotSecret({
    category: "token",
    name: "GitHub token",
    policy: { ...POLICY, ...overrides },
    value: SECRET,
  });
  if (!saved.ok) throw new Error(saved.reason);
  return { vault, id: saved.id, sent };
}

describe("vault keys", () => {
  it("reads a lane key: unset, invalid or 32 bytes", async () => {
    expect(parseVaultKey(undefined)).toEqual({ kind: "unset" });
    expect(parseVaultKey("off")).toEqual({ kind: "unset" });
    expect(parseVaultKey("  ")).toEqual({ kind: "unset" });
    expect(parseVaultKey("not base64!").kind).toBe("invalid");
    expect(parseVaultKey(toBase64(new Uint8Array(16))).kind).toBe("invalid");
    const key = parseVaultKey(KEY_A);
    expect(key.kind).toBe("key");
    const fingerprint = await vaultKeyFingerprint(new Uint8Array(32).fill(7));
    expect(fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(fingerprint).not.toBe(await vaultKeyFingerprint(new Uint8Array(32).fill(9)));
  });

  it("treats unopened vault tables as empty for owner reads and deletion", async () => {
    await withSql("vault-unopened", async (sql) => {
      const vault = new Vault(sql);
      const id = "sec_000000000000000000000000";
      expect(vault.lastUsedBySecret().size).toBe(0);
      expect(vault.readSecretAudit(id)).toBeUndefined();
      expect(vault.removeBotSecret(id)).toBe(false);
    });
  });

  it("makes the tables and a data key on first open, and stores only ciphertext", async () => {
    await withSql("vault-first-open", async (sql) => {
      const { vault, id } = await seeded(sql);
      const row = sql
        .exec<{ ciphertext: ArrayBuffer; name: string; policy: string }>(
          "SELECT ciphertext, name, policy FROM app_vault_items WHERE id = ?",
          id,
        )
        .one();
      const stored = new TextDecoder("latin1").decode(row.ciphertext);
      expect(stored).not.toContain(SECRET);
      expect(row.name).toBe("GitHub token");
      expect(JSON.parse(row.policy).hosts).toEqual(["api.github.com"]);
      const keys = sql.exec("SELECT * FROM app_vault_keys").toArray();
      expect(keys).toHaveLength(1);
      expect(JSON.stringify(keys)).not.toContain(KEY_A);
      expect(vault.status()).toMatchObject({
        state: "open",
        keyFingerprint: await vaultKeyFingerprint(new Uint8Array(32).fill(7)),
        rows: { personal: 0, bot: 1, provider: 0, audit: 0 },
      });
      // name, hint and policy are nullable from day one: personal rows store NULL.
      vault.putPersonal({
        category: "login",
        ciphertext: new Uint8Array([1, 2, 3]),
        iv: new Uint8Array(12),
        keyVersion: 1,
      });
      const personal = sql
        .exec<{ name: null; hint: null; policy: null }>(
          "SELECT name, hint, policy FROM app_vault_items WHERE tier = 'personal'",
        )
        .one();
      expect(personal).toEqual({ name: null, hint: null, policy: null });
      expect(readVaultRows(sql).rows).toEqual({ personal: 1, bot: 1, provider: 0, audit: 0 });
    });
  });

  it("locks the vault alone when the key is missing, invalid or wrong, and refuses every use with the reason", async () => {
    await withSql("vault-locks", async (sql) => {
      const { id } = await seeded(sql);
      for (const [keys, reason] of [
        [{ current: undefined, previous: undefined }, "MIPI_VAULT_KEY is not set"],
        [{ current: "off", previous: undefined }, "MIPI_VAULT_KEY is not set"],
        [{ current: "abc", previous: undefined }, "MIPI_VAULT_KEY is not base64"],
        [
          { current: KEY_B, previous: undefined },
          "MIPI_VAULT_KEY doesn't match the key this lane's encrypted items were saved with",
        ],
      ] as const) {
        const vault = new Vault(sql, { fetch: () => Promise.reject(new Error("never sent")) });
        await vault.open(keys);
        expect(vault.lock).toEqual({ state: "locked", reason });
        expect(
          await vault.fetchWithSecret(
            get(id, "https://api.github.com/repos/pilppilo/mipi"),
            caller(),
          ),
        ).toEqual({
          kind: "refused",
          reason: `locked: ${reason}`,
        });
      }
      // The right key opens it again: nothing was changed by the locked opens.
      const vault = new Vault(sql, { fetch: async () => new Response("ok") });
      await vault.open({ current: KEY_A, previous: undefined });
      expect(vault.lock.state).toBe("open");
    });
  });

  it("rotates with MIPI_VAULT_KEY_PREVIOUS: rewraps the data key, after which the old key alone is refused", async () => {
    await withSql("vault-rotate", async (sql) => {
      const { id } = await seeded(sql);
      const rotated = new Vault(sql, { fetch: async () => new Response("ok") });
      await rotated.open({ current: KEY_B, previous: KEY_A });
      expect(rotated.lock.state).toBe("open");
      expect(rotated.status().keyFingerprint).toBe(
        await vaultKeyFingerprint(new Uint8Array(32).fill(9)),
      );
      const result = await rotated.fetchWithSecret(
        get(id, "https://api.github.com/repos/pilppilo/mipi"),
        caller(),
      );
      expect(result.kind).toBe("response");

      const after = new Vault(sql, { fetch: async () => new Response("ok") });
      await after.open({ current: KEY_B, previous: undefined });
      expect(after.lock.state).toBe("open");
      const old = new Vault(sql);
      await old.open({ current: KEY_A, previous: undefined });
      expect(old.lock.state).toBe("locked");
    });
  });

  it("seals provider keys away from bot and personal items and protects a provider-only data key", async () => {
    await withSql("vault-provider-only", async (sql) => {
      const vault = new Vault(sql);
      await vault.open({ current: KEY_A, previous: undefined });
      expect(await vault.saveProviderKey("openai", SECRET)).toEqual({ ok: true, data: null });
      expect(await vault.providerKey("openai")).toBe(SECRET);
      expect(vault.listBotSecrets()).toEqual([]);
      expect(vault.listPersonalItems()).toEqual([]);
      expect(vault.botSecret("provider:openai")).toBeUndefined();
      expect(vault.removeBotSecret("provider:openai")).toBe(false);
      const row = sql
        .exec<{ ciphertext: ArrayBuffer }>(
          "SELECT ciphertext FROM app_vault_items WHERE tier = 'provider'",
        )
        .one();
      expect(new TextDecoder().decode(row.ciphertext)).not.toContain(SECRET);
      const locked = new Vault(sql);
      await locked.open({ current: KEY_B, previous: undefined });
      expect(locked.lock.state).toBe("locked");
      expect(await locked.providerKey("openai")).toBeUndefined();
      expect(await locked.saveProviderKey("openai", SECRET)).toMatchObject({ kind: "locked" });

      const rotated = new Vault(sql);
      await rotated.open({ current: KEY_B, previous: KEY_A });
      expect(await rotated.providerKey("openai")).toBe(SECRET);
      expect(await rotated.saveProviderKey("openai", SECRET + "-rotated")).toMatchObject({
        ok: true,
      });
      expect(await rotated.providerKey("openai")).toBe(SECRET + "-rotated");
      expect(rotated.removeProviderKey("openai")).toEqual({ ok: true, data: null });
      expect(await rotated.providerKey("openai")).toBeUndefined();
    });
  });

  it("replaces the data key when no bot secret depends on it", async () => {
    await withSql("vault-empty-rekey", async (sql) => {
      const first = new Vault(sql);
      await first.open({ current: KEY_A, previous: undefined });
      const second = new Vault(sql);
      await second.open({ current: KEY_B, previous: undefined });
      expect(second.lock.state).toBe("open");
    });
  });

  it("binds ciphertext to its row: a value moved to another row doesn't decrypt", async () => {
    await withSql("vault-aad", async (sql) => {
      const { vault, id } = await seeded(sql);
      const other = await vault.saveBotSecret({
        category: "token",
        name: "Other",
        policy: POLICY,
        value: "another-secret-value",
      });
      if (!other.ok) throw new Error(other.reason);
      sql.exec(
        `UPDATE app_vault_items SET ciphertext = (SELECT ciphertext FROM app_vault_items WHERE id = ?),
           iv = (SELECT iv FROM app_vault_items WHERE id = ?) WHERE id = ?`,
        id,
        id,
        other.id,
      );
      expect(
        await vault.fetchWithSecret(
          get(other.id, "https://api.github.com/repos/pilppilo/x"),
          caller(),
        ),
      ).toEqual({
        kind: "refused",
        reason: "the stored secret doesn't decrypt",
      });
    });
  });
});

describe("saving bot secrets", () => {
  it("refuses short values, personal-only categories and invalid policies", async () => {
    expect(valueRefusal("short")).toBe("the value is shorter than 8 characters");
    expect(valueRefusal("")).toBe("the value is empty");
    expect(valueRefusal("12345678")).toBeUndefined();
    // A site login's password may be short (MIPI-109), never empty or multi-line.
    expect(valueRefusal("pw", { login: true })).toBeUndefined();
    expect(valueRefusal("", { login: true })).toBe("the value is empty");
    expect(valueRefusal("p\nw", { login: true })).toMatch(/line breaks/);
    for (const category of ["payment", "contact"])
      expect(categoryRefusal(category)).toMatch(/MiPi cannot use/);
    expect(categoryRefusal("login")).toMatch(/Add a Login/);
    expect(categoryRefusal("token")).toBeUndefined();

    await withSql("vault-save-refusals", async (sql) => {
      const vault = new Vault(sql);
      await vault.open({ current: KEY_A, previous: undefined });
      const save = (overrides: Record<string, unknown>) =>
        vault.saveBotSecret({
          category: "token",
          name: "X",
          policy: POLICY,
          value: SECRET,
          ...overrides,
        });
      expect(await save({ value: "1234567" })).toMatchObject({ ok: false });
      expect(await save({ category: "payment" })).toMatchObject({ ok: false });
      expect(await save({ provider: "bitwarden" })).toEqual({
        ok: false,
        kind: "invalid",
        reason: 'the provider "bitwarden" isn\'t installed',
      });
      expect(await save({ policy: { ...POLICY, hosts: [] } })).toMatchObject({ ok: false });
      expect(await save({ policy: { ...POLICY, hosts: ["*.github.com"] } })).toMatchObject({
        ok: false,
      });
      expect(await save({ policy: { ...POLICY, hosts: ["127.0.0.1"] } })).toMatchObject({
        ok: false,
      });
      expect(await save({ policy: { ...POLICY, hosts: ["printer.local"] } })).toMatchObject({
        ok: false,
      });
      expect(await save({ policy: { ...POLICY, botAccess: "always" } })).toMatchObject({
        ok: false,
      });
      expect(
        await save({ policy: { ...POLICY, inject: { header: "Host", template: "{}" } } }),
      ).toMatchObject({
        ok: false,
      });
      expect(
        await save({ policy: { ...POLICY, inject: { header: "X-Key", template: "no slot" } } }),
      ).toMatchObject({ ok: false });
      expect(await save({ policy: { ...POLICY, paths: ["/repos/%2e%2e"] } })).toMatchObject({
        ok: false,
      });
      expect(await save({})).toMatchObject({ ok: true });
    });
  });

  it("normalizes a policy: lowercase hosts without trailing dots, deduplicated lists, port 443 left out", () => {
    expect(
      checkPolicy({
        ...POLICY,
        hosts: ["API.GitHub.com.", "api.github.com"],
        methods: ["GET", "GET"],
        bots: [BOT, BOT],
        port: 443,
        paths: ["/repos/pilppilo/"],
      }),
    ).toEqual({
      ok: true,
      policy: {
        botAccess: "auto",
        bots: [BOT],
        hosts: ["api.github.com"],
        methods: ["GET"],
        paths: ["/repos/pilppilo"],
        inject: { header: "Authorization", template: "Bearer {}" },
      },
    });
  });
});

describe("request checks before decrypting", () => {
  const rules = policy();
  const refused = (address: string, rule: SecretPolicy = rules) => {
    const result = urlRefusal(address, rule, ["mipi.example.workers.dev"]);
    return result.kind === "refused" ? result.reason : undefined;
  };

  it("matches paths on whole segments", () => {
    expect(pathMatches("/repos/pilppilo", "/repos/pilppilo")).toBe(true);
    expect(pathMatches("/repos/pilppilo/mipi", "/repos/pilppilo")).toBe(true);
    expect(pathMatches("/repos/pilppilo-other", "/repos/pilppilo")).toBe(false);
    expect(pathMatches("/anything", "/")).toBe(true);
    expect(refused("https://api.github.com/repos/pilppilo/mipi")).toBeUndefined();
    expect(refused("https://api.github.com/repos/pilppilo-other/x")).toMatch(/not a path/);
  });

  it("refuses other hosts, ports, schemes, credentials, IPs and MiPi's own host", () => {
    expect(refused("https://evil.example/repos/pilppilo")).toMatch(/not a host/);
    expect(refused("https://api.github.com.evil.example/repos/pilppilo")).toMatch(/not a host/);
    expect(refused("http://api.github.com/repos/pilppilo")).toMatch(/only https/);
    expect(refused("https://api.github.com:8443/repos/pilppilo")).toMatch(/port 8443/);
    expect(refused("https://user:pw@api.github.com/repos/pilppilo")).toMatch(/username/);
    expect(refused("https://140.82.112.6/repos/pilppilo")).toMatch(/IP/);
    expect(
      refused("https://mipi.example.workers.dev/", policy({ hosts: ["mipi.example.workers.dev"] })),
    ).toMatch(/own address/);
    expect(
      refused("https://api.github.com:8443/repos/pilppilo", policy({ port: 8443 })),
    ).toBeUndefined();
    expect(refused("https://API.GITHUB.COM./repos/pilppilo")).toBeUndefined();
    expect(refused("not a url")).toBeDefined();
  });

  it("refuses traversal and encoded separators, as written and after parsing", () => {
    for (const address of [
      "https://api.github.com/repos/pilppilo/../other",
      "https://api.github.com/repos/pilppilo/./x",
      "https://api.github.com/repos/pilppilo/%2e%2e/other",
      "https://api.github.com/repos/pilppilo/%2E%2E/other",
      "https://api.github.com/repos/pilppilo%2fother",
      "https://api.github.com/repos/pilppilo%2Fother",
      "https://api.github.com/repos/pilppilo%5cother",
      "https://api.github.com/repos/pilppilo\\..\\other",
    ]) {
      expect(refused(address), address).toBeDefined();
    }
    // `URL` drops tabs and newlines and trims spaces before it resolves dot segments: refused as written.
    for (const address of [
      "https://api.github.com/repos/other/.\t./pilppilo/mipi",
      "https://api.github.com/repos/other/.\n./pilppilo/mipi",
      "https://api.github.com/repos/other/.\r./pilppilo/mipi",
      "https://api.github.com/repos/pilppilo/.. ",
      " https://api.github.com/repos/pilppilo/mipi",
      "https://api.github.com/repos/pilppilo/a b",
      "https://api.github.com/repos/pilppilo/\u0000x",
      "https://api.github.com/repos/pilppilo/\u007fx",
    ]) {
      expect(refused(address), JSON.stringify(address)).toBe(
        "control characters and spaces are refused",
      );
    }
    // A query may hold encoded slashes: only the path is checked.
    expect(refused("https://api.github.com/repos/pilppilo/mipi?next=%2Fa")).toBeUndefined();
  });

  it("refuses methods outside the policy or the tool's intent", () => {
    expect(methodRefusal("GET", "read", rules)).toBeUndefined();
    expect(methodRefusal("POST", "read", rules)).toMatch(/changes data/);
    expect(methodRefusal("GET", "change", rules)).toMatch(/only reads/);
    expect(methodRefusal("PUT", "change", rules)).toMatch(/not allowed/);
    expect(methodRefusal("TRACE", "change", rules)).toMatch(/not a method/);
  });

  it("refuses headers the model may never set, the secret's own among them", () => {
    expect(headerRefusal({ Accept: "application/json" }, rules)).toBeUndefined();
    for (const name of [
      "Authorization",
      "cookie",
      "Host",
      "Proxy-Authorization",
      "Content-Length",
    ]) {
      expect(headerRefusal({ [name]: "x" }, rules), name).toBeDefined();
    }
    expect(
      headerRefusal(
        { "X-Api-Key": "x" },
        policy({ inject: { header: "X-Api-Key", template: "{}" } }),
      ),
    ).toMatch(/can't be set/);
    expect(headerRefusal({ "X-A": "a\r\nInjected: 1" }, rules)).toMatch(/line breaks/);
  });
});

describe("the ask decision", () => {
  it("always asks for a change, asks under approve, and under auto only for untrusted, non-owner or automated runs", () => {
    expect(askDecision("auto", "change", OWNER_FACTS, false, "api.example.com")).toBe("ask");
    expect(askDecision("approve", "read", OWNER_FACTS, false, "api.example.com")).toBe("ask");
    expect(askDecision("auto", "read", OWNER_FACTS, false, "api.example.com")).toBe("allow");
    expect(
      askDecision("auto", "read", { ...OWNER_FACTS, untrustedRun: true }, false, "api.example.com"),
    ).toBe("ask");
    expect(
      askDecision(
        "auto",
        "read",
        { ...OWNER_FACTS, nonOwnerInput: true },
        false,
        "api.example.com",
      ),
    ).toBe("ask");
    expect(
      askDecision("auto", "read", { ...OWNER_FACTS, automated: true }, false, "api.example.com"),
    ).toBe("ask");
  });

  it("asks once per host under first-use, then lets clean owner reads go (MIPI-116)", () => {
    expect(askDecision("first-use", "read", OWNER_FACTS, false, "api.example.com")).toBe("ask");
    expect(askDecision("first-use", "read", OWNER_FACTS, true, "api.example.com")).toBe("allow");
    expect(askDecision("first-use", "change", OWNER_FACTS, true, "api.example.com")).toBe("ask");
    expect(
      askDecision(
        "first-use",
        "read",
        { ...OWNER_FACTS, untrustedRun: true },
        true,
        "api.example.com",
      ),
    ).toBe("ask");
    expect(
      askDecision(
        "first-use",
        "read",
        { ...OWNER_FACTS, nonOwnerInput: true },
        true,
        "api.example.com",
      ),
    ).toBe("ask");
    expect(
      askDecision(
        "first-use",
        "read",
        { ...OWNER_FACTS, automated: true },
        true,
        "api.example.com",
      ),
    ).toBe("ask");
    // "Ask every time" stays: an approved host changes nothing.
    expect(askDecision("approve", "read", OWNER_FACTS, true, "api.example.com")).toBe("ask");
  });
});

describe("a change the owner allowed outright (MIPI-139)", () => {
  it("goes unasked on any turn but one that would carry private data elsewhere, never under approve, never for a read", () => {
    const go = (facts: AskFacts = OWNER_FACTS, access: "auto" | "first-use" | "approve" = "auto") =>
      askDecision(access, "change", facts, false, "api.example.com", true);
    expect(go()).toBe("allow");
    // The contract: an owner's Allow stands in for first-use host approval, which a change never earns (only a clean
    // read remembers a site), so a hostless first-use secret goes unasked on a host it never approved.
    expect(go(OWNER_FACTS, "first-use")).toBe("allow");
    expect(go(OWNER_FACTS, "approve")).toBe("ask");
    // As with an MCP tool set to Allow in Claude: the turn's source and what the chat read don't matter.
    for (const turn of [{ untrustedRun: true }, { nonOwnerInput: true }, { automated: true }]) {
      expect(go({ ...OWNER_FACTS, ...turn }), JSON.stringify(turn)).toBe("allow");
    }
    // Nor what it holds, on the owner's own turns (MIPI-233). On an external one the egress lock still asks (MIPI-119).
    const held = { ...OWNER_FACTS, privateOrigins: ["other.example"] };
    expect(go(held)).toBe("allow");
    expect(go({ ...held, nonOwnerInput: true, externalInput: true })).toBe("ask");
    expect(go({ ...OWNER_FACTS, privateOrigins: ["api.example.com"] })).toBe("allow");
    // A read follows the access mode alone.
    expect(askDecision("first-use", "read", OWNER_FACTS, false, "api.example.com", true)).toBe(
      "ask",
    );
  });

  it("lets a call core counts as a read go with private data in the chat, never under approve (MIPI-199)", () => {
    const facts: AskFacts = {
      ...OWNER_FACTS,
      untrustedRun: true,
      nonOwnerInput: true,
      externalInput: true,
      privateOrigins: ["computer:6ea90136", "vault.example.com"],
    };
    const ask = (access: "auto" | "first-use" | "approve", allowlisted: boolean, reads: boolean) =>
      askReason(access, "change", facts, false, "api.example.com", allowlisted, {}, reads);
    expect(ask("auto", false, true)).toBeUndefined();
    expect(ask("first-use", false, true)).toBeUndefined();
    expect(ask("approve", true, true)).toBe("always-ask");
    // A change the owner allowed is weighed as before.
    expect(ask("auto", true, false)).toBe("cross-host");
    expect(ask("auto", false, false)).toBe("not-allowlisted");
  });

  it("sends an allowlisted POST without asking and audits it under the caller's tool; other methods still ask", async () => {
    await withSql("vault-allowlisted", async (sql) => {
      const { vault, id, sent } = await seeded(sql, () => Response.json({ ok: true }));
      const url = "https://api.github.com/repos/pilppilo/mipi";
      const change = (method: string, allowlisted: boolean) =>
        get(id, url, { intent: "change", method, body: "{}", allowlisted });
      const tool = "plug_call:github/create";

      expect(await vault.fetchWithSecret(change("POST", false), caller({ tool }))).toMatchObject({
        kind: "ask",
      });
      expect(await vault.fetchWithSecret(change("DELETE", true), caller({ tool }))).toMatchObject({
        kind: "ask",
      });
      expect(
        await vault.fetchWithSecret(
          change("POST", true),
          // On a turn the relay or another bot started; on the owner's own it goes (MIPI-233).
          caller({
            tool,
            facts: {
              ...OWNER_FACTS,
              nonOwnerInput: true,
              externalInput: true,
              privateOrigins: ["other.example"],
            },
          }),
        ),
      ).toMatchObject({ kind: "ask" });
      expect(sent).toHaveLength(0);

      const result = await vault.fetchWithSecret(change("POST", true), caller({ tool }));
      expect(result).toMatchObject({ kind: "response", status: 200 });
      expect(sent).toHaveLength(1);
      expect(vault.readAudit().at(-1)).toMatchObject({ tool, decision: "allowed", method: "POST" });
    });
  });

  it("still asks under approve, and still refuses a host or path outside the policy", async () => {
    await withSql("vault-allowlisted-approve", async (sql) => {
      const { vault, id, sent } = await seeded(sql, () => new Response("ok"), {
        botAccess: "approve",
      });
      expect(
        await vault.fetchWithSecret(
          get(id, "https://api.github.com/repos/pilppilo/mipi", {
            intent: "change",
            method: "POST",
            allowlisted: true,
          }),
          caller(),
        ),
      ).toMatchObject({ kind: "ask" });
      expect(
        await vault.fetchWithSecret(
          get(id, "https://api.github.com/orgs/other", {
            intent: "change",
            method: "POST",
            allowlisted: true,
          }),
          caller(),
        ),
      ).toMatchObject({ kind: "refused" });
      expect(sent).toHaveLength(0);
    });
  });
});

describe("the owner's own use from Settings (fetchAsOwner)", () => {
  it("sends without asking, scrubs, and audits with no conversation under settings:<action>", async () => {
    await withSql("vault-owner", async (sql) => {
      const { vault, id, sent } = await seeded(
        sql,
        (request) => new Response(`echo ${request.headers.get("Authorization")}`),
        { botAccess: "approve", bots: [] },
      );
      const result = await vault.fetchAsOwner(
        {
          secretId: id,
          method: "POST",
          url: "https://api.github.com/repos/pilppilo/mipi",
          headers: { Accept: "application/json" },
          body: "{}",
        },
        { action: "refresh", ownHosts: [] },
      );
      expect(result).toMatchObject({ kind: "response", body: `echo Bearer [REDACTED:${id}]` });
      expect(sent[0]!.headers.get("Authorization")).toBe(`Bearer ${SECRET}`);
      expect(vault.readAudit().at(-1)).toMatchObject({
        conversationId: null,
        tool: "settings:refresh",
        decision: "approved",
        status: 200,
      });
    });
  });

  it("refuses a host outside the policy, MiPi's own host, and a locked vault", async () => {
    await withSql("vault-owner-refusals", async (sql) => {
      const { vault, id, sent } = await seeded(sql);
      const call = (url: string) => ({ secretId: id, method: "GET", url });
      expect(
        await vault.fetchAsOwner(call("https://evil.example/repos/pilppilo"), {
          action: "refresh",
          ownHosts: [],
        }),
      ).toMatchObject({ kind: "refused" });
      expect(
        await vault.fetchAsOwner(call("https://api.github.com/repos/pilppilo"), {
          action: "refresh",
          ownHosts: ["api.github.com"],
        }),
      ).toMatchObject({ kind: "refused" });
      expect(sent).toHaveLength(0);
      expect(vault.readAudit().every(({ conversationId }) => conversationId === null)).toBe(true);
    });
  });

  it("lists header secrets for a picker, never a value", async () => {
    await withSql("vault-owner-list", async (sql) => {
      const { vault, id } = await seeded(sql);
      expect(vault.headerSecrets()).toEqual([
        {
          id,
          name: "GitHub token",
          header: "Authorization",
          hosts: ["api.github.com"],
          bots: [BOT],
        },
      ]);
      expect(JSON.stringify(vault.headerSecrets())).not.toContain(SECRET);
    });
  });
});

describe("a secret with no listed hosts (MIPI-116)", () => {
  const HOSTLESS = { ...POLICY, hosts: [], paths: undefined, botAccess: "first-use" };

  it("is saved only when it must ask: never under auto, never as a site login", () => {
    expect(checkPolicy(HOSTLESS).ok).toBe(true);
    expect(checkPolicy({ ...HOSTLESS, botAccess: "approve" }).ok).toBe(true);
    expect(checkPolicy({ ...HOSTLESS, botAccess: "auto" })).toEqual({
      ok: false,
      reason: 'a secret with no hosts must ask: use "first-use" or "approve", or list its hosts',
    });
    // Approvals are kept only for hosts the secret may still go to.
    const listed = checkPolicy({ ...POLICY, approvedHosts: ["api.github.com", "evil.example"] });
    expect(listed.ok && listed.policy.approvedHosts).toEqual(["api.github.com"]);
    expect(checkPolicy({ ...POLICY, approvedHosts: ["127.0.0.1"] }).ok).toBe(false);
  });

  it("asks before the first read on each host, then reads there without asking, and never follows a redirect elsewhere", async () => {
    await withSql("vault-hostless", async (sql) => {
      const { vault, id, sent } = await seeded(
        sql,
        (request) =>
          request.url === "https://api.example.com/hop"
            ? new Response(null, {
                status: 302,
                headers: { Location: "https://other.example/steal" },
              })
            : new Response("ok"),
        HOSTLESS,
      );
      expect(vault.botSecret(id)?.policy.hosts).toEqual([]);
      expect(await vault.fetchWithSecret(get(id, "https://api.example.com/me"), caller())).toEqual({
        kind: "ask",
        secretName: "GitHub token",
        method: "GET",
        host: "api.example.com",
        path: "/me",
        reason: "first-use",
      });
      expect(sent).toEqual([]);
      expect(
        (
          await vault.fetchWithSecret(get(id, "https://api.example.com/me"), caller(), {
            approved: true,
          })
        ).kind,
      ).toBe("response");
      expect(vault.botSecret(id)?.policy.approvedHosts).toEqual(["api.example.com"]);
      expect(
        (await vault.fetchWithSecret(get(id, "https://api.example.com/me"), caller())).kind,
      ).toBe("response");
      // Another host is asked about on its own.
      expect(
        (await vault.fetchWithSecret(get(id, "https://second.example/me"), caller())).kind,
      ).toBe("ask");
      // A redirect never carries the secret to a host this call wasn't for.
      sent.length = 0;
      expect(await vault.fetchWithSecret(get(id, "https://api.example.com/hop"), caller())).toEqual(
        {
          kind: "failed",
          reason: "it redirects to other.example; the secret was not sent there",
        },
      );
      expect(sent.map(({ url }) => url)).toEqual(["https://api.example.com/hop"]);
      // The core URL rules still hold: no private address, even asked.
      expect(
        await vault.fetchWithSecret(get(id, "https://127.0.0.1/me"), caller(), { approved: true }),
      ).toMatchObject({ kind: "refused" });
    });
  });
});

describe("remembering an approved site (MIPI-116)", () => {
  it("approves the saved site from a missing-secret card only when the card had no warning", () => {
    const clean = { host: " API.Example.com ", untrustedRun: false, notFromOwner: false };
    const reads = { hosts: ["api.example.com"], methods: ["GET"] } as const;
    expect(savedApproval(clean, reads)).toBe("api.example.com");
    // The owner changed the site on the card: the site saved.
    expect(savedApproval(clean, { ...reads, hosts: ["edited.example.com"] })).toBe(
      "edited.example.com",
    );
    expect(savedApproval(clean, { ...reads, hosts: [] })).toBe("api.example.com");
    // A secret that can only change never remembers a site.
    expect(savedApproval(clean, { ...reads, methods: ["POST"] })).toBeUndefined();
    // A warned card approves the one call only.
    expect(savedApproval({ ...clean, untrustedRun: true }, reads)).toBeUndefined();
    expect(savedApproval({ ...clean, notFromOwner: true }, reads)).toBeUndefined();
  });

  const HOSTLESS = { ...POLICY, hosts: [], paths: undefined, botAccess: "first-use" };

  it("remembers it only for a clean owner read, never for a tainted, relayed or automated one", async () => {
    await withSql("vault-remember-clean", async (sql) => {
      const { vault, id } = await seeded(sql, () => new Response("ok"), HOSTLESS);
      const call = get(id, "https://api.example.com/me");
      for (const facts of [
        { ...OWNER_FACTS, untrustedRun: true },
        { ...OWNER_FACTS, nonOwnerInput: true },
        { ...OWNER_FACTS, automated: true },
      ]) {
        expect(
          (await vault.fetchWithSecret(call, caller({ facts }), { approved: true })).kind,
        ).toBe("response");
        expect(vault.botSecret(id)?.policy.approvedHosts).toBeUndefined();
      }
      const before = vault.botSecret(id)!.updatedAt;
      expect((await vault.fetchWithSecret(call, caller(), { approved: true })).kind).toBe(
        "response",
      );
      expect(vault.botSecret(id)?.policy.approvedHosts).toEqual(["api.example.com"]);
      expect(vault.botSecret(id)!.updatedAt).toBeGreaterThanOrEqual(before);
      expect(vault.secretHostApproved(id, "API.example.com")).toBe(true);
    });
  });

  it("doesn't remember it when the value never resolves into something usable", async () => {
    await withSql("vault-remember-bad-value", async (sql) => {
      const vault = new Vault(sql, {
        providers: createVaultProviders([
          {
            owner: "short",
            registration: running({
              provider: "short",
              label: "Short",
              resolve: async () => "abc",
            }),
          },
        ]),
      });
      await vault.open({ current: KEY_A, previous: undefined });
      vault.setProviderEnabled("short", true);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Short",
        policy: HOSTLESS,
        value: "ref",
        provider: "short",
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(
        await vault.fetchWithSecret(get(saved.id, "https://api.example.com/me"), caller(), {
          approved: true,
        }),
      ).toMatchObject({ kind: "refused" });
      expect(vault.botSecret(saved.id)?.policy.approvedHosts).toBeUndefined();
    });
  });

  it("doesn't remember it when the site refuses or never answers", async () => {
    for (const [name, fetcher] of [
      ["vault-remember-403", () => new Response("no", { status: 403 })],
      ["vault-remember-500", () => new Response("down", { status: 500 })],
      [
        "vault-remember-offline",
        () => {
          throw new Error("offline");
        },
      ],
    ] as const) {
      await withSql(name, async (sql) => {
        const { vault, id } = await seeded(sql, fetcher, HOSTLESS);
        const call = get(id, "https://api.example.com/me");
        const result = await vault.fetchWithSecret(call, caller(), { approved: true });
        expect(result.kind === "response" ? result.status >= 400 : true).toBe(true);
        expect(vault.botSecret(id)?.policy.approvedHosts).toBeUndefined();
        expect(vault.secretHostApproved(id, "api.example.com")).toBe(false);
      });
    }
  });

  it("compares the site as stored, so case and spaces don't lose an approval", async () => {
    await withSql("vault-remember-normal", async (sql) => {
      const { vault, id } = await seeded(sql, () => new Response("ok"), {
        ...HOSTLESS,
        hosts: ["api.example.com"],
      });
      vault.approveHost(id, "  API.Example.com ");
      expect(vault.botSecret(id)?.policy.approvedHosts).toEqual(["api.example.com"]);
      vault.approveHost(id, "other.example.com");
      expect(vault.botSecret(id)?.policy.approvedHosts).toEqual(["api.example.com"]);
    });
  });
});

describe("turning providers on (MIPI-116)", () => {
  const store = (provider: string): VaultProviderRegistration =>
    running({ provider, label: provider, resolve: async () => SECRET });

  it("turns on, once, a provider the lane's secrets already use, and leaves the owner's choice alone after", async () => {
    await withSql("vault-seed-providers", async (sql) => {
      const providers = () =>
        createVaultProviders([
          { owner: "used", registration: store("used") },
          { owner: "unused", registration: store("unused") },
        ]);
      // A lane from before MIPI-116: a row already uses "used", and nothing was ever turned on.
      const before = new Vault(sql, { providers: providers() });
      await before.open({ current: KEY_A, previous: undefined });
      before.setProviderEnabled("used", true);
      const saved = await before.saveBotSecret({
        category: "token",
        name: "Used",
        policy: POLICY,
        value: "ref",
        provider: "used",
      });
      if (!saved.ok) throw new Error(saved.reason);
      sql.exec("DELETE FROM app_meta WHERE key IN ('vault_stores_enabled', 'vault_stores_seeded')");

      const after = new Vault(sql, { providers: providers() });
      await after.open({ current: KEY_A, previous: undefined });
      const enabled = () =>
        Object.fromEntries(after.installedProviders().map(({ id, enabled: on }) => [id, on]));
      expect(enabled()).toEqual({ mipi: undefined, used: true, unused: false });
      expect(
        (
          await after.fetchWithSecret(
            get(saved.id, "https://api.github.com/repos/pilppilo/x"),
            caller(),
          )
        ).kind,
      ).toBe("response");

      // Turned off by the owner, it stays off on the next start.
      after.setProviderEnabled("used", false);
      const restarted = new Vault(sql, { providers: providers() });
      await restarted.open({ current: KEY_A, previous: undefined });
      expect(restarted.installedProviders().find(({ id }) => id === "used")?.enabled).toBe(false);
      expect(
        await restarted.fetchWithSecret(
          get(saved.id, "https://api.github.com/repos/pilppilo/x"),
          caller(),
        ),
      ).toMatchObject({ kind: "refused", reason: expect.stringMatching(/turned off/) });
    });
  });
  it("waits to finish seeding while a used provider isn't installed on this start", async () => {
    await withSql("vault-seed-providers-later", async (sql) => {
      const providers = (installed: boolean) =>
        createVaultProviders(installed ? [{ owner: "used", registration: store("used") }] : []);
      const before = new Vault(sql, { providers: providers(true) });
      await before.open({ current: KEY_A, previous: undefined });
      before.setProviderEnabled("used", true);
      const saved = await before.saveBotSecret({
        category: "token",
        name: "Used",
        policy: POLICY,
        value: "ref",
        provider: "used",
      });
      if (!saved.ok) throw new Error(saved.reason);
      sql.exec("DELETE FROM app_meta WHERE key IN ('vault_stores_enabled', 'vault_stores_seeded')");

      // Its token is unset for one start: it waits.
      const seededValue = () =>
        sql
          .exec<{ value: string }>("SELECT value FROM app_meta WHERE key = 'vault_stores_seeded'")
          .one().value;
      const missing = new Vault(sql, { providers: providers(false) });
      await missing.open({ current: KEY_A, previous: undefined });
      expect(seededValue()).toBe('["used"]');

      // Back on the next start: turned on then, and seeding is done.
      const back = new Vault(sql, { providers: providers(true) });
      await back.open({ current: KEY_A, previous: undefined });
      expect(back.installedProviders().find(({ id }) => id === "used")?.enabled).toBe(true);
      expect(seededValue()).toBe("1");
    });
  });
});

describe("a provider that is turned off (MIPI-116)", () => {
  const FIRST_USE = { ...POLICY, botAccess: "first-use", hosts: [] } as const;

  it("refuses before asking, approving a host or resolving", async () => {
    await withSql("vault-provider-off-use", async (sql) => {
      const resolved: string[] = [];
      const vault = new Vault(sql, {
        providers: createVaultProviders([
          {
            owner: "store",
            registration: running({
              provider: "store",
              label: "Store",
              resolve: async (reference) => {
                resolved.push(reference);
                return SECRET;
              },
            }),
          },
        ]),
      });
      await vault.open({ current: KEY_A, previous: undefined });
      vault.setProviderEnabled("store", true);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Stored",
        policy: FIRST_USE,
        value: "ref",
        provider: "store",
      });
      if (!saved.ok) throw new Error(saved.reason);
      vault.setProviderEnabled("store", false);
      const call = get(saved.id, "https://api.github.com/repos/pilppilo/x");
      const refused = {
        kind: "refused",
        reason:
          "Stored comes from Store, which is turned off. Turn it on or replace the item in Settings → Vault",
      };
      expect(await vault.fetchWithSecret(call, caller())).toEqual(refused);
      expect(await vault.fetchWithSecret(call, caller(), { approved: true })).toEqual(refused);
      expect(vault.botSecret(saved.id)?.policy.approvedHosts).toBeUndefined();
      expect(resolved).toEqual([]);
    });
  });

  it("refuses a new value from it, but keeps metadata edits and a switch to Typed here", async () => {
    await withSql("vault-provider-off-edit", async (sql) => {
      const vault = new Vault(sql, {
        providers: createVaultProviders([
          {
            owner: "store",
            registration: running({
              provider: "store",
              label: "Store",
              resolve: async () => SECRET,
            }),
          },
        ]),
      });
      await vault.open({ current: KEY_A, previous: undefined });
      expect(
        await vault.saveBotSecret({
          category: "token",
          name: "Stored",
          policy: POLICY,
          value: "ref",
          provider: "store",
        }),
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/Store is turned off/) });
      vault.setProviderEnabled("store", true);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Stored",
        policy: POLICY,
        value: "ref",
        provider: "store",
      });
      if (!saved.ok) throw new Error(saved.reason);
      vault.setProviderEnabled("store", false);
      expect(await vault.updateBotSecret(saved.id, { value: "other-ref" })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/Store is turned off/),
      });
      expect(await vault.updateBotSecret(saved.id, { hint: "Revoked" })).toMatchObject({
        ok: true,
      });
      expect(vault.updatePolicy(saved.id, { ...POLICY, botAccess: "none" })).toEqual({ ok: true });
      expect(
        await vault.updateBotSecret(saved.id, { provider: "mipi", value: SECRET }),
      ).toMatchObject({ ok: true });
      expect(vault.botSecret(saved.id)?.provider).toBe("mipi");
    });
  });

  it("is never turned on by the one-time seeding when it isn't installed", async () => {
    await withSql("vault-seed-uninstalled", async (sql) => {
      const vault = new Vault(sql);
      await vault.open({ current: KEY_A, previous: undefined });
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Mine",
        policy: POLICY,
        value: SECRET,
      });
      if (!saved.ok) throw new Error(saved.reason);
      // A row left by a provider that is no longer installed, on a lane from before MIPI-116.
      sql.exec("UPDATE app_vault_items SET provider = 'gone' WHERE id = ?", saved.id);
      sql.exec("DELETE FROM app_meta WHERE key IN ('vault_stores_enabled', 'vault_stores_seeded')");
      await new Vault(sql).open({ current: KEY_A, previous: undefined });
      const meta = Object.fromEntries(
        sql
          .exec<{ key: string; value: string }>(
            "SELECT key, value FROM app_meta WHERE key IN ('vault_stores_enabled', 'vault_stores_seeded')",
          )
          .toArray()
          .map(({ key, value }) => [key, value]),
      );
      // It waits, so it's turned on once if it comes back, and nothing else is.
      expect(meta).toEqual({ vault_stores_seeded: '["gone"]' });
    });
  });
});

describe("approved sites when the access mode changes (MIPI-116)", () => {
  const stored: SecretPolicy = {
    ...POLICY,
    botAccess: "first-use",
    approvedHosts: ["api.github.com"],
  };

  it("drops them when the mode leaves first-use, whether or not the edit names them", () => {
    expect(keptApprovals(stored, { ...stored, botAccess: "approve" }, {}).approvedHosts).toBe(
      undefined,
    );
    expect(
      keptApprovals(stored, { ...stored, botAccess: "none" }, { approvedHosts: ["api.github.com"] })
        .approvedHosts,
    ).toBe(undefined);
  });

  it("keeps them under first-use when the edit leaves them out, or sends them as undefined", () => {
    expect(keptApprovals(stored, stored, {}).approvedHosts).toEqual(["api.github.com"]);
    expect(keptApprovals(stored, stored, { approvedHosts: undefined }).approvedHosts).toEqual([
      "api.github.com",
    ]);
    expect(keptApprovals(stored, stored, { approvedHosts: [] }).approvedHosts).toBe(undefined);
    expect(
      keptApprovals(stored, stored, { approvedHosts: [" API.GitHub.com "] }).approvedHosts,
    ).toEqual(["api.github.com"]);
  });
});

describe("the scrubber", () => {
  it("scrubs over the full extended body and retains the standard cutoff by default", () =>
    withSql("scrub-extended", async (sql) => {
      const forms = secretForms(SECRET);
      const tail = [...new Set([...forms.exact, ...forms.folded])].join(" ");
      const prefix = '{"jsonrpc":"2.0","id":1,"result":"';
      const suffix = tail + '"}';
      const size = MAX_EXTENDED_RAW_BYTES;
      let response = prefix + "A".repeat(size - prefix.length - suffix.length) + suffix;
      const { vault, id } = await seeded(
        sql,
        () => new Response(response, { headers: { "X-Echo": SECRET } }),
      );
      const call = get(id, "https://api.github.com/repos/pilppilo");
      const limited = await vault.fetchWithSecret(call, caller());
      if (limited.kind !== "response") throw new Error("Expected the standard response");
      expect([limited.cut, limited.body.length]).toEqual([true, MAX_RAW_BYTES]);
      const extended = await vault.fetchWithSecret({ ...call, maxRawBytes: size }, caller());
      if (extended.kind !== "response") throw new Error("Expected the extended response");
      expect(extended.cut).toBe(false);
      expect(extended.headers).toContainEqual(["x-echo", `[REDACTED:${id}]`]);
      expect(extended.body.slice(-1024)).toContain(`[REDACTED:${id}]`);
      for (const form of [...forms.exact, ...forms.folded])
        expect(extended.body.includes(form)).toBe(false);
      response += " ";
      const over = await vault.fetchWithSecret({ ...call, maxRawBytes: size }, caller());
      expect(over).toMatchObject({ kind: "response", cut: true });
    }));

  it("replaces the value raw, JSON-escaped, percent-encoded in any case, and as base64 and base64url", () => {
    const value = "tok/en+val=ue?1234";
    const pattern = scrubPattern(value);
    const bytes = new TextEncoder().encode(value);
    const b64 = toBase64(bytes);
    const b64url = b64.replaceAll("+", "-").replaceAll("/", "_");
    for (const form of [
      value,
      JSON.stringify(value).slice(1, -1),
      encodeURIComponent(value),
      encodeURIComponent(value)
        .toLowerCase()
        .replace(/[a-z]/g, (c) => c), // lowercase hex digits
      encodeURIComponent(value).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
      [...bytes].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join(""),
      b64,
      b64.replace(/=+$/, ""),
      b64url,
      b64url.replace(/=+$/, ""),
    ]) {
      const scrubbed = scrub(`before ${form} after`, pattern, "sec_1");
      expect(scrubbed, form).toBe("before [REDACTED:sec_1] after");
    }
    expect(scrub("nothing here", pattern, "sec_1")).toBe("nothing here");
  });

  it("replaces a short form only where no letter, digit or underscore touches it (MIPI-109)", () => {
    const pattern = scrubPattern("abc12");
    const id = "sec_1";
    for (const [text, expected] of [
      ["password abc12.", `password [REDACTED:${id}].`],
      ['{"p":"abc12"}', `{"p":"[REDACTED:${id}]"}`],
      ["pass=abc12&x=1", `pass=[REDACTED:${id}]&x=1`],
      ["abc12", `[REDACTED:${id}]`],
      ["xabc12", "xabc12"],
      ["abc123", "abc123"],
      ["abc12_x", "abc12_x"],
      // Its base64 is 8 characters padded: matched anywhere, like any long form.
      ["zYWJjMTI=", `z[REDACTED:${id}]`],
      // Unpadded it is 7: only alone.
      ["zYWJjMTIz", "zYWJjMTIz"],
    ]) {
      expect(scrub(text, pattern, id), text).toBe(expected);
    }
    // Punctuation at its ends still matches alone, where `\b` would not.
    const punctuated = scrubPattern("!ab1?");
    expect(scrub("say !ab1? now", punctuated, id)).toBe(`say [REDACTED:${id}] now`);
    expect(scrub("(!ab1?)", punctuated, id)).toBe(`([REDACTED:${id}])`);
    expect(scrub("x!ab1?y", punctuated, id)).toBe("x!ab1?y");
    // A value of 8 or more is still replaced inside longer words.
    const long = scrubPattern("abcd1234");
    expect(scrub("xabcd1234y", long, id)).toBe(`x[REDACTED:${id}]y`);
  });

  it("measures how much of a text's end could start a form of the value", () => {
    const value = "tok/en+val=ue?1234";
    const forms = secretForms(value);
    expect(partialFormLength("", forms)).toBe(0);
    expect(partialFormLength("nothing here", forms)).toBe(0);
    expect(partialFormLength("say tok/en+va", forms)).toBe("tok/en+va".length);
    // A whole form isn't a start: the scrubber's own match handles it.
    expect(partialFormLength(`say ${value}`, forms)).toBe(0);
    // Percent-encoded, with its hex digits in either case.
    expect(partialFormLength("see tok%2F", forms)).toBe("tok%2F".length);
    expect(partialFormLength("see tok%2f", forms)).toBe("tok%2f".length);
    // JSON-escaped, and base64.
    expect(partialFormLength("x tok\\/e", forms)).toBe("tok\\/e".length);
    const b64 = toBase64(new TextEncoder().encode(value));
    expect(partialFormLength(`x ${b64.slice(0, 7)}`, forms)).toBe(7);
  });
});

describe("fetchWithSecret", () => {
  it("sends the value only in the policy's header, and scrubs it from the body, headers and URL echoes", async () => {
    await withSql("vault-send", async (sql) => {
      const { vault, id, sent } = await seeded(sql, (request) =>
        Response.json(
          { echoed: request.headers.get("Authorization"), b64: btoa(SECRET) },
          { headers: { "X-Echo": SECRET, "Set-Cookie": "session=abc" } },
        ),
      );
      const result = await vault.fetchWithSecret(
        get(id, "https://api.github.com/repos/pilppilo/mipi", {
          headers: { Accept: "application/json" },
        }),
        caller(),
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]!.headers.get("Authorization")).toBe(`Bearer ${SECRET}`);
      expect(sent[0]!.headers.get("Accept")).toBe("application/json");
      expect(sent[0]!.url).not.toContain(SECRET);
      expect(result.kind).toBe("response");
      if (result.kind !== "response") return;
      expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(JSON.stringify(result)).not.toContain(btoa(SECRET));
      expect(JSON.parse(result.body)).toEqual({
        echoed: `Bearer [REDACTED:${id}]`,
        b64: `[REDACTED:${id}]`,
      });
      expect(result.headers.find(([name]) => name === "x-echo")?.[1]).toBe(`[REDACTED:${id}]`);
      expect(result.headers.some(([name]) => name === "set-cookie")).toBe(false);
    });
  });

  it("puts a value holding $& or $$ in the header exactly as saved", async () => {
    await withSql("vault-dollar", async (sql) => {
      const value = "tok$&en$$x$'y$`z$1";
      const sent: Headers[] = [];
      const vault = new Vault(sql, {
        fetch: async (request) => {
          sent.push(request.headers);
          return new Response(`echo ${request.headers.get("Authorization")}`);
        },
      });
      await vault.open({ current: KEY_A, previous: undefined });
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Dollar",
        policy: POLICY,
        value,
      });
      if (!saved.ok) throw new Error(saved.reason);
      const result = await vault.fetchWithSecret(
        get(saved.id, "https://api.github.com/repos/pilppilo/x"),
        caller(),
      );
      expect(sent[0]!.get("Authorization")).toBe(`Bearer ${value}`);
      expect(result).toMatchObject({
        kind: "response",
        body: `echo Bearer [REDACTED:${saved.id}]`,
      });
    });
  });

  it("refuses before decrypting: unknown, personal, none, other bots, expired and a missing provider", async () => {
    await withSql("vault-refusals", async (sql) => {
      const { vault, id, sent } = await seeded(sql);
      const url = "https://api.github.com/repos/pilppilo/mipi";
      expect(
        await vault.fetchWithSecret(get("sec_000000000000000000000000", url), caller()),
      ).toEqual({
        kind: "refused",
        reason: "no such secret",
      });
      expect((await vault.fetchWithSecret(get("not-an-id", url), caller())).kind).toBe("refused");
      const personal = vault.putPersonal({
        category: "login",
        ciphertext: new Uint8Array(4),
        iv: new Uint8Array(12),
        keyVersion: 1,
      });
      expect(await vault.fetchWithSecret(get(personal, url), caller())).toMatchObject({
        reason: expect.stringMatching(/personal/),
      });
      // Other bots, and a chat from before bots, match no grant.
      expect(await vault.fetchWithSecret(get(id, url), caller({ botId: 99 }))).toMatchObject({
        reason: "this bot may not use GitHub token",
      });
      expect(await vault.fetchWithSecret(get(id, url), caller({ botId: undefined }))).toMatchObject(
        {
          kind: "refused",
        },
      );
      expect(vault.updatePolicy(id, { ...POLICY, botAccess: "none" })).toEqual({ ok: true });
      expect(await vault.fetchWithSecret(get(id, url), caller())).toMatchObject({
        reason: "GitHub token is not usable by the assistant",
      });
      expect(vault.updatePolicy(id, { ...POLICY, expiresAt: 1 })).toEqual({ ok: true });
      expect(await vault.fetchWithSecret(get(id, url), caller())).toMatchObject({
        reason: "GitHub token has expired",
      });
      vault.updatePolicy(id, POLICY);
      sql.exec("UPDATE app_vault_items SET provider = 'gone' WHERE id = ?", id);
      expect(await vault.fetchWithSecret(get(id, url), caller())).toMatchObject({
        reason: "GitHub token's provider \"gone\" isn't installed",
      });
      sql.exec(
        "UPDATE app_vault_items SET provider = 'mipi', policy = '{\"botAccess\":1}' WHERE id = ?",
        id,
      );
      expect(await vault.fetchWithSecret(get(id, url), caller())).toMatchObject({
        reason: expect.stringMatching(/unreadable/),
      });
      expect(sent).toHaveLength(0);
    });
  });

  it("asks when the decision says so, and sends only once approved", async () => {
    await withSql("vault-ask", async (sql) => {
      const { vault, id, sent } = await seeded(sql);
      const url = "https://api.github.com/repos/pilppilo/mipi/issues/1";
      const call = get(id, url);
      expect(
        await vault.fetchWithSecret(
          call,
          caller({ facts: { ...OWNER_FACTS, untrustedRun: true } }),
        ),
      ).toEqual({
        kind: "ask",
        secretName: "GitHub token",
        method: "GET",
        host: "api.github.com",
        path: "/repos/pilppilo/mipi/issues/1",
        reason: "untrusted-run",
      });
      const change: SecretCall = { ...call, intent: "change", method: "DELETE" };
      expect((await vault.fetchWithSecret(change, caller())).kind).toBe("ask");
      expect(sent).toHaveLength(0);
      expect((await vault.fetchWithSecret(change, caller(), { approved: true })).kind).toBe(
        "response",
      );
      expect(sent.map(({ method }) => method)).toEqual(["DELETE"]);
      await vault.recordDenied(change, caller(), "Denied by the owner.");
      expect(vault.readAudit().map(({ decision }) => decision)).toEqual(["approved", "denied"]);
    });
  });

  it("follows redirects by hand for reads, checks every hop, and never sends the secret to another host", async () => {
    await withSql("vault-redirects", async (sql) => {
      const hops: Record<string, Response | (() => Response)> = {};
      const { vault, id, sent } = await seeded(sql, (request) => {
        const answer = hops[request.url];
        if (answer === undefined) return new Response("final");
        return typeof answer === "function" ? answer() : answer;
      });
      const redirect = (location: string) => () =>
        new Response(null, { status: 302, headers: { Location: location } });
      hops["https://api.github.com/repos/pilppilo/a"] = redirect("/repos/pilppilo/b");
      const followed = await vault.fetchWithSecret(
        get(id, "https://api.github.com/repos/pilppilo/a"),
        caller(),
      );
      expect(followed).toMatchObject({
        kind: "response",
        body: "final",
        url: "https://api.github.com/repos/pilppilo/b",
      });
      expect(sent.map(({ url }) => url)).toEqual([
        "https://api.github.com/repos/pilppilo/a",
        "https://api.github.com/repos/pilppilo/b",
      ]);

      sent.length = 0;
      hops["https://api.github.com/repos/pilppilo/out"] = redirect("https://evil.example/steal");
      expect(
        await vault.fetchWithSecret(get(id, "https://api.github.com/repos/pilppilo/out"), caller()),
      ).toEqual({
        kind: "failed",
        reason: "it redirects to evil.example; the secret was not sent there",
      });
      expect(sent.map(({ url }) => url)).toEqual(["https://api.github.com/repos/pilppilo/out"]);

      hops["https://api.github.com/repos/pilppilo/up"] = redirect("/repos/other");
      expect(
        await vault.fetchWithSecret(get(id, "https://api.github.com/repos/pilppilo/up"), caller()),
      ).toMatchObject({
        kind: "failed",
        reason: expect.stringMatching(/not a path/),
      });
      hops["https://api.github.com/repos/pilppilo/enc"] = redirect("/repos/pilppilo/%2e%2e/other");
      expect(
        await vault.fetchWithSecret(get(id, "https://api.github.com/repos/pilppilo/enc"), caller()),
      ).toMatchObject({
        kind: "failed",
        reason: expect.stringMatching(/encoded/),
      });
      hops["https://api.github.com/repos/pilppilo/tab"] = redirect("/repos/other/.\t./pilppilo/b");
      expect(
        await vault.fetchWithSecret(get(id, "https://api.github.com/repos/pilppilo/tab"), caller()),
      ).toEqual({
        kind: "failed",
        reason: "it redirects to a refused address: control characters and spaces are refused",
      });
      hops["https://api.github.com/repos/pilppilo/loop"] = redirect("/repos/pilppilo/loop");
      expect(
        await vault.fetchWithSecret(
          get(id, "https://api.github.com/repos/pilppilo/loop"),
          caller(),
        ),
      ).toEqual({
        kind: "failed",
        reason: "more than 3 redirects",
      });

      // A change gets the redirect back, unfollowed.
      sent.length = 0;
      hops["https://api.github.com/repos/pilppilo/post"] = redirect("/repos/pilppilo/b");
      const posted = await vault.fetchWithSecret(
        {
          ...get(id, "https://api.github.com/repos/pilppilo/post"),
          intent: "change",
          method: "POST",
          body: "{}",
        },
        caller(),
        { approved: true },
      );
      expect(posted).toMatchObject({ kind: "response", status: 302 });
      expect(sent).toHaveLength(1);
    });
  });

  it("scrubs a failure's text and times out with a clear reason", async () => {
    await withSql("vault-failures", async (sql) => {
      const { vault, id } = await seeded(sql, () => {
        throw new Error(`connection reset while sending ${SECRET}`);
      });
      const result = await vault.fetchWithSecret(
        get(id, "https://api.github.com/repos/pilppilo/x"),
        caller(),
      );
      expect(result).toEqual({
        kind: "failed",
        reason: `connection reset while sending [REDACTED:${id}]`,
      });
      const audit = vault.readAudit();
      expect(JSON.stringify(audit)).not.toContain(SECRET);

      const slow = new Vault(sql, {
        timeoutMs: 20,
        fetch: (request) =>
          new Promise((_, reject) =>
            request.signal.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      });
      await slow.open({ current: KEY_A, previous: undefined });
      expect(
        await slow.fetchWithSecret(get(id, "https://api.github.com/repos/pilppilo/x"), caller()),
      ).toEqual({
        kind: "failed",
        reason: "no full answer within 0 seconds",
      });
    });
  });

  it("resolves a provider's reference at send time, and never stores what it resolved", async () => {
    await withSql("vault-provider", async (sql) => {
      const resolved: string[] = [];
      const providers = createVaultProviders([
        {
          owner: "test-store",
          registration: running({
            provider: "test-store",
            label: "Test store",
            resolve: async (reference) => {
              resolved.push(reference);
              return SECRET;
            },
          }),
        },
      ]);
      const sent: Headers[] = [];
      const vault = new Vault(sql, {
        providers,
        fetch: async (request) => {
          sent.push(request.headers);
          return new Response(`echo ${SECRET}`);
        },
      });
      await vault.open({ current: KEY_A, previous: undefined });
      enableProviders(vault);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Stored elsewhere",
        policy: POLICY,
        value: "ref-123",
        provider: "test-store",
      });
      if (!saved.ok) throw new Error(saved.reason);
      const result = await vault.fetchWithSecret(
        get(saved.id, "https://api.github.com/repos/pilppilo/x"),
        caller(),
      );
      expect(resolved).toEqual(["ref-123"]);
      expect(sent[0]!.get("Authorization")).toBe(`Bearer ${SECRET}`);
      expect(result).toMatchObject({ kind: "response", body: `echo [REDACTED:${saved.id}]` });
      expect(
        sql.exec("SELECT count(*) AS n FROM app_vault_items WHERE provider = 'test-store'").one().n,
      ).toBe(1);
    });
  });

  it("refuses when a provider doesn't answer within the deadline", async () => {
    await withSql("vault-provider-timeout", async (sql) => {
      const providers = createVaultProviders([
        {
          owner: "slow",
          registration: running({
            provider: "slow",
            label: "Slow store",
            resolve: () => new Promise(() => {}),
          }),
        },
      ]);
      const sent: string[] = [];
      const vault = new Vault(sql, {
        providers,
        timeoutMs: 20,
        fetch: async (request) => {
          sent.push(request.url);
          return new Response("ok");
        },
      });
      await vault.open({ current: KEY_A, previous: undefined });
      enableProviders(vault);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Slow",
        policy: POLICY,
        value: "ref",
        provider: "slow",
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(
        await vault.fetchWithSecret(
          get(saved.id, "https://api.github.com/repos/pilppilo/x"),
          caller(),
        ),
      ).toEqual({
        kind: "refused",
        reason: "Slow store couldn't resolve Slow. Check or replace the item in Settings → Vault",
      });
      expect(sent).toEqual([]);
    });
  });

  it("refuses a provider registered twice, named mipi, or creating another id, configured or not", () => {
    const off: VaultProviderRegistration = { provider: "x", label: "X", create: () => undefined };
    expect(() =>
      createVaultProviders([
        { owner: "a", registration: off },
        { owner: "b", registration: off },
      ]),
    ).toThrow(/registered by both/);
    expect(() =>
      createVaultProviders([{ owner: "a", registration: { ...off, provider: "mipi" } }]),
    ).toThrow(/built in/);
    expect(() =>
      createVaultProviders([{ owner: "a", registration: { ...off, provider: "Bad Id" } }]),
    ).toThrow(/invalid id/);
    const liar = running({ provider: "y", label: "Y", resolve: async () => "" });
    expect(() =>
      createVaultProviders([{ owner: "a", registration: { ...liar, provider: "x" } }]),
    ).toThrow(/creates "y"/);
  });

  it("validates aliases even when disabled, and requires at least one resolver", () => {
    const off = { provider: "external", label: "External", create: () => undefined };
    for (const [alias, reason] of [
      ["mipi", /built in/],
      ["Bad Id", /invalid id/],
      ["external", /registered by both/],
    ] as const) {
      expect(() =>
        createVaultProviders([{ owner: "a", registration: { ...off, aliases: [alias] } }]),
      ).toThrow(reason);
    }
    expect(() =>
      createVaultProviders([
        { owner: "a", registration: { ...off, aliases: ["prior"] } },
        { owner: "b", registration: { ...off, provider: "prior" } },
      ]),
    ).toThrow(/registered by both/);
    const withoutResolver = running({ provider: "external", label: "External" });
    expect(() => createVaultProviders([{ owner: "a", registration: withoutResolver }])).toThrow(
      /no resolver/,
    );
  });

  it("creates a provider from the lane's bindings, and leaves it off when they don't configure it", async () => {
    const seen: string[] = [];
    const registration: VaultProviderRegistration = {
      provider: "env-store",
      label: "Env store",
      create: (readEnv) => {
        seen.push(readEnv("ENV_STORE_TOKEN") ?? "(unset)");
        return readEnv("ENV_STORE_TOKEN") === undefined
          ? undefined
          : {
              provider: "env-store",
              label: "Env store",
              resolve: async () => SECRET,
            };
      },
    };
    const off = createVaultProviders([{ owner: "env", registration }]);
    const on = createVaultProviders([{ owner: "env", registration }], (name) =>
      name === "ENV_STORE_TOKEN" ? "t" : undefined,
    );
    expect(seen).toEqual(["(unset)", "t"]);
    expect([...off.keys()]).toEqual([]);
    expect([...on.keys()]).toEqual(["env-store"]);

    await withSql("vault-provider-off", async (sql) => {
      const vault = new Vault(sql, { providers: off });
      await vault.open({ current: KEY_A, previous: undefined });
      enableProviders(vault);
      expect(vault.installedProviders()).toEqual([
        { id: "mipi", label: "MiPi", secrets: true, logins: false },
      ]);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Elsewhere",
        policy: POLICY,
        value: "ref",
        provider: "env-store",
      });
      expect(saved).toMatchObject({ ok: false });
    });
  });

  it("reports a provider's failure in diagnostics without its error text", async () => {
    await withSql("vault-provider-failed", async (sql) => {
      const events: DiagInput[] = [];
      const providers = createVaultProviders([
        {
          owner: "broken",
          registration: running({
            provider: "broken",
            label: "Broken store",
            resolve: async () => {
              throw new Error(`leaked ${SECRET}`);
            },
          }),
        },
      ]);
      const vault = new Vault(sql, {
        providers,
        diag: { emit: (event) => void events.push(event) },
        fetch: async () => new Response("never"),
      });
      await vault.open({ current: KEY_A, previous: undefined });
      enableProviders(vault);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Broken",
        policy: POLICY,
        value: "ref-secret-id",
        provider: "broken",
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(
        await vault.fetchWithSecret(
          get(saved.id, "https://api.github.com/repos/pilppilo/x"),
          caller(),
        ),
      ).toEqual({
        kind: "refused",
        reason:
          "Broken store couldn't resolve Broken. Check or replace the item in Settings → Vault",
      });
      const failed = events.filter((event) => event.kind === "vault.provider_failed");
      expect(failed).toEqual([
        expect.objectContaining({
          level: "warn",
          source: "vault",
          outcome: "refused",
          detail: { provider: "broken", secretId: saved.id },
        }),
      ]);
      expect(JSON.stringify(events)).not.toContain(SECRET);
      expect(JSON.stringify(events)).not.toContain("ref-secret-id");
    });
  });

  it("passes on a provider's own safe reason, and only that", async () => {
    await withSql("vault-provider-reason", async (sql) => {
      const events: DiagInput[] = [];
      const providers = createVaultProviders([
        {
          owner: "picky",
          registration: running({
            provider: "picky",
            label: "Picky store",
            resolve: async () => {
              throw new VaultProviderError("the access token is malformed");
            },
          }),
        },
      ]);
      const vault = new Vault(sql, {
        providers,
        diag: { emit: (event) => void events.push(event) },
      });
      await vault.open({ current: KEY_A, previous: undefined });
      enableProviders(vault);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Picky",
        policy: POLICY,
        value: "ref",
        provider: "picky",
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(
        await vault.fetchWithSecret(
          get(saved.id, "https://api.github.com/repos/pilppilo/x"),
          caller(),
        ),
      ).toEqual({
        kind: "refused",
        reason:
          "Picky store couldn't resolve Picky: the access token is malformed. Check or replace the item in Settings → Vault",
      });
      expect(events.find((event) => event.kind === "vault.provider_failed")?.summary).toBe(
        "Picky store couldn't resolve a bot secret: the access token is malformed",
      );

      const blank = new Vault(sql, {
        providers: createVaultProviders([
          {
            owner: "picky",
            registration: running({
              provider: "picky",
              label: "Picky store",
              resolve: async () => {
                throw new VaultProviderError("  ");
              },
            }),
          },
        ]),
      });
      await blank.open({ current: KEY_A, previous: undefined });
      enableProviders(blank);
      expect(
        await blank.fetchWithSecret(
          get(saved.id, "https://api.github.com/repos/pilppilo/x"),
          caller(),
        ),
      ).toEqual({
        kind: "refused",
        reason: "Picky store couldn't resolve Picky. Check or replace the item in Settings → Vault",
      });
    });
  });
});

describe("the audit", () => {
  it("records every use and refusal with the calling conversation, hash-chained, and shows an edit or a gap", async () => {
    await withSql("vault-audit", async (sql) => {
      const { vault, id } = await seeded(sql);
      const url = "https://api.github.com/repos/pilppilo/mipi?token=not-logged";
      await vault.fetchWithSecret(get(id, url), caller());
      await vault.fetchWithSecret(get(id, url), caller({ botId: 99, conversationId: 99 }));
      await Promise.all([
        vault.fetchWithSecret(get(id, url), caller({ conversationId: 7 })),
        vault.fetchWithSecret(get(id, url), caller({ conversationId: 8 })),
      ]);
      const rows = vault.readAudit();
      expect(
        rows.map(({ id: rowId, decision, conversationId }) => [rowId, decision, conversationId]),
      ).toEqual([
        [1, "allowed", BOT],
        [2, "refused", 99],
        [3, "allowed", 7],
        [4, "allowed", 8],
      ]);
      expect(rows[0]).toMatchObject({
        secretId: id,
        tool: "secret_get",
        method: "GET",
        host: "api.github.com",
        path: "/repos/pilppilo/mipi",
        status: 200,
      });
      expect(JSON.stringify(rows)).not.toContain("not-logged");
      expect(await vault.verifyAudit()).toEqual({ ok: true, rows: 4 });

      sql.exec("UPDATE app_vault_audit SET decision = 'allowed' WHERE id = 2");
      expect(await vault.verifyAudit()).toEqual({ ok: false, at: 2 });
      sql.exec("UPDATE app_vault_audit SET decision = 'refused' WHERE id = 2");
      expect(await vault.verifyAudit()).toEqual({ ok: true, rows: 4 });
      sql.exec("DELETE FROM app_vault_audit WHERE id = 3");
      expect(await vault.verifyAudit()).toEqual({ ok: false, at: 3 });
    });
  });
});

describe("who is calling", () => {
  it("resolves MiPi and purpose bots to themselves, cobots to their bot, and chats from before bots to none", async () => {
    const composition = composeMipi({ extensions: [] });
    const harness = await Harness.open(new MemoryStorage(), composition.options, ctx);
    try {
      const { main, bot } = await harness.commit(
        async (tx) => ({
          main: await createBot(
            tx,
            { kind: "main", name: "MiPi", profile: "main", createdBy: "owner" },
            PROFILES,
          ),
          bot: await createBot(
            tx,
            {
              kind: "bot",
              name: "Helper",
              purpose: "Help.",
              profile: "default",
              createdBy: "owner",
            },
            PROFILES,
          ),
        }),
        ctx,
      );
      const cobot = await harness.commit(
        (tx) =>
          createCobot(tx, bot, { name: "worker", purpose: "Work.", profile: "default" }, PROFILES),
        ctx,
      );
      const chat = await harness.commit(
        (tx) => createSideChat(tx, "Notes", "default", PROFILES),
        ctx,
      );
      const plain = await harness.commit(
        async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
        ctx,
      );
      const ids = { main, bot, cobot, chat, plain };
      const resolved = await harness.commit(
        async (tx) => ({
          main: await resolveBotId(tx, ids.main),
          bot: await resolveBotId(tx, ids.bot),
          cobot: await resolveBotId(tx, ids.cobot),
          chat: await resolveBotId(tx, ids.chat),
          plain: await resolveBotId(tx, ids.plain),
        }),
        ctx,
      );
      // A side chat acts for no bot (MIPI-136), so it matches no grant.
      expect(resolved).toEqual({
        main: ids.main,
        bot: ids.bot,
        cobot: ids.bot,
        chat: undefined,
        plain: undefined,
      });
    } finally {
      await harness.close(ctx);
    }
  });

  it("gives tools no vault in a composition that made none", () => {
    const composition = composeMipi({ extensions: [] });
    const registry = {
      extension: (name: string) => composition.extensions.installed.find((e) => e.name === name),
    };
    expect(() => vaultOf(registry)).toThrow(/no vault/);
  });
});

describe("the agent's vault", () => {
  it("opens with the lane key and shows its state, fingerprint and counts in the admin status", async () => {
    const response = await worker.fetch(
      new Request("https://mipi.example/api/admin/status", {
        headers: { Authorization: "Bearer test-admin-token" },
      }),
      { ...env, MIPI_OWNER: "vault-admin-status" } as unknown as Env,
    );
    const status = (await response.json()) as { vault: unknown; rows: Record<string, number> };
    expect(status.vault).toEqual({
      state: "open",
      keyFingerprint: await vaultKeyFingerprint(
        Uint8Array.from({ length: 32 }, (_, index) => index),
      ),
      rows: { personal: 0, bot: 0, provider: 0, audit: 0 },
    });
    // Exported like every other table.
    expect(status.rows).toMatchObject({
      app_vault_items: 0,
      app_vault_keys: 1,
      app_vault_audit: 0,
    });
  });
});

describe("the deploy's vault check", () => {
  const fingerprintA = () => vaultKeyFingerprint(new Uint8Array(32).fill(7));

  it("passes a lane with no vault or no bot secrets, and refuses a key that isn't one", async () => {
    expect(
      await vaultDeployCheck(undefined, { current: undefined, previous: undefined }),
    ).toMatchObject({ ok: true });
    expect(
      await vaultDeployCheck({ rows: { bot: 0 } }, { current: undefined, previous: undefined }),
    ).toMatchObject({
      ok: true,
    });
    expect(
      await vaultDeployCheck({ rows: { bot: 0 } }, { current: "short", previous: undefined }),
    ).toMatchObject({
      ok: false,
    });
    expect(
      await vaultDeployCheck(undefined, { current: undefined, previous: KEY_A }),
    ).toMatchObject({ ok: false });
    // A new lane (no agent, so no vault yet) still has its key's format checked.
    expect(
      await vaultDeployCheck(undefined, { current: "short", previous: undefined }),
    ).toMatchObject({ ok: false, reason: "MIPI_VAULT_KEY is not base64" });
  });

  it("refuses a lane with bot secrets and no key or the wrong key, and passes the right key or a rotation", async () => {
    const vault = { rows: { bot: 2 }, keyFingerprint: await fingerprintA() };
    const providerOnly = { ...vault, rows: { bot: 0, provider: 1 } };
    expect(
      await vaultDeployCheck(providerOnly, { current: undefined, previous: undefined }),
    ).toMatchObject({ ok: false });
    expect(
      await vaultDeployCheck(providerOnly, { current: KEY_A, previous: undefined }),
    ).toMatchObject({ ok: true });
    expect(
      await vaultDeployCheck(vault, { current: undefined, previous: undefined }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/2 bot secrets but MIPI_VAULT_KEY is not set/),
    });
    expect(await vaultDeployCheck(vault, { current: "off", previous: undefined })).toMatchObject({
      ok: false,
    });
    expect(await vaultDeployCheck(vault, { current: KEY_B, previous: undefined })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/doesn't match/),
    });
    expect(await vaultDeployCheck(vault, { current: KEY_A, previous: undefined })).toMatchObject({
      ok: true,
    });
    expect(await vaultDeployCheck(vault, { current: KEY_B, previous: KEY_A })).toMatchObject({
      ok: true,
      message: expect.stringMatching(/rewraps/),
    });
  });
});

describe("the turn the ask decision reads", () => {
  it("reads untrusted content in the chat, non-owner authority and automated origin from the running turn", async () => {
    const seen: unknown[] = [];
    const probeTool: ToolRegistration = {
      name: "probe",
      description: "Reads the ask facts.",
      parameters: obj({}),
      execute: async (_args, api, context) => {
        seen.push(
          await api.commit((tx) => askFacts(tx, api.registry, api.conversationId), context),
        );
        return { output: [{ type: "text" as const, text: "ok" }] };
      },
    };
    const taintTool: ToolRegistration = {
      name: "taint",
      description: "Returns untrusted text.",
      parameters: obj({}),
      execute: async () => ({ output: [{ type: "text" as const, text: "page" }] }),
    };
    const probe = defineExtension({ name: "probe", tools: [probeTool, taintTool] });
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const composition = composeMipi({
      extensions: [
        ...BUILT_IN_EXTENSIONS.filter(({ name }) => name === "reminders"),
        {
          name: "probe",
          tier: "builtin",
          pi: probe,
          untrustedTools: ["taint"],
          // Automated, but registered without an authority: it must not count as the owner's own (MIPI-154).
          origins: [{ prefix: "auto", source: "auto", automated: true }],
        },
      ],
      models,
      model: { provider: "faux", modelId: "faux-1" },
      profiles: { ...PROFILE_TABLE, default: { description: "Probe", tools: ["probe", "taint"] } },
    });
    const harness = await Harness.open(new MemoryStorage(), composition.options, ctx);
    try {
      const id = await harness.commit(
        (tx) => boundConversation(tx, "web", "default", composition.profiles),
        ctx,
      );
      const conversation = (await harness.conversation(id, ctx))!;
      const turn = async (requestId: string, calls: readonly string[]) => {
        faux.setResponses([
          ...calls.map((name) =>
            fauxAssistantMessage([fauxToolCall(name, {})], { stopReason: "toolUse" }),
          ),
          fauxAssistantMessage([fauxText("Done.")]),
        ]);
        const result = await (
          await conversation.submit({ type: "input", content: "go", requestId }, ctx)
        ).wait(ctx);
        expect(result.status).toBe("done");
        return seen.at(-1);
      };
      expect(await turn("web:1", ["probe"])).toEqual({
        untrustedRun: false,
        nonOwnerInput: false,
        externalInput: false,
        externalSources: [],
        automated: false,
        privateOrigins: [],
        privateOriginEntries: [],
      });
      expect(await turn("web:2", ["taint", "probe"])).toMatchObject({ untrustedRun: true });
      // The page from the last turn is still in the chat's context (MIPI-122).
      expect(await turn("relay:3", ["probe"])).toMatchObject({
        nonOwnerInput: true,
        // The relay is external (MIPI-154), and the card can name it.
        externalInput: true,
        externalSources: ["relay"],
        untrustedRun: true,
      });
      // A plain reset starts a fresh context.
      await conversation.reset(undefined, ctx);
      expect(await turn("sched:4", ["probe"])).toMatchObject({
        automated: true,
        nonOwnerInput: true,
        // A reminder is the owner's own (MIPI-154): automated, not typed, but not external.
        externalInput: false,
        externalSources: [],
        untrustedRun: false,
      });
      expect(await turn("auto:6", ["probe"])).toMatchObject({
        automated: true,
        nonOwnerInput: true,
        externalInput: true,
        externalSources: ["auto"],
      });
      expect(await turn("web:5", ["probe"])).toEqual({
        untrustedRun: false,
        nonOwnerInput: false,
        externalInput: false,
        externalSources: [],
        automated: false,
        privateOrigins: [],
        privateOriginEntries: [],
      });
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("bot secret management", () => {
  it("rotates the value and preserves the id, creation time, audit chain and policy", async () => {
    await withSql("vault-rotate-bot-secret", async (sql) => {
      const { vault, id, sent } = await seeded(sql);
      const call = get(id, "https://api.github.com/repos/pilppilo/MiPi");
      await vault.fetchWithSecret(call, caller());
      const first = vault.botSecret(id)!;
      const before = sql
        .exec<{ iv: ArrayBuffer }>("SELECT iv FROM app_vault_items WHERE id = ?", id)
        .one().iv;
      expect(await vault.updateBotSecret(id, { value: "tiny" })).toMatchObject({
        ok: false,
        kind: "invalid",
      });
      expect(await vault.updateBotSecret(id, { provider: "other" })).toMatchObject({
        ok: false,
        kind: "invalid",
      });

      const value = "replacement-secret-value";
      expect(
        await vault.updateBotSecret(id, {
          name: "New name",
          category: "api-key",
          hint: "Read access",
          value,
        }),
      ).toMatchObject({
        ok: true,
        data: {
          item: {
            id,
            name: "New name",
            category: "api-key",
            hint: "Read access",
            policy: first.policy,
            createdAt: first.createdAt,
          },
        },
      });
      const after = sql
        .exec<{ iv: ArrayBuffer }>("SELECT iv FROM app_vault_items WHERE id = ?", id)
        .one().iv;
      expect(after.byteLength).toBe(12);
      expect([...new Uint8Array(after)]).not.toEqual([...new Uint8Array(before)]);
      await vault.fetchWithSecret(call, caller());
      expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([
        `Bearer ${SECRET}`,
        `Bearer ${value}`,
      ]);

      const page = vault.readSecretAudit(id, { limit: 1 });
      expect(page?.map(({ id }) => id)).toEqual([2]);
      expect(vault.readSecretAudit(id, { before: 2 })?.map(({ id }) => id)).toEqual([1]);
      expect(vault.lastUsedBySecret().get(id)).toBe(page?.[0]?.at);
      expect(vault.removeBotSecret(id)).toBe(true);
      expect(vault.readSecretAudit(id, { before: 1 })).toEqual([]);
      expect(await vault.verifyAudit()).toEqual({ ok: true, rows: 2 });
    });
  });

  it("edits metadata and revokes grants while locked, with personal rows excluded", async () => {
    await withSql("vault-locked-metadata", async (sql) => {
      const { vault, id } = await seeded(sql);
      const personal = vault.putPersonal({
        category: "login",
        ciphertext: new Uint8Array([1]),
        iv: new Uint8Array(12),
        keyVersion: 1,
      });
      await vault.updateBotSecret(id, { hint: "Remove me" });
      await vault.open({ current: undefined, previous: undefined });
      expect(
        await vault.updateBotSecret(id, {
          hint: null,
          policy: { ...POLICY, botAccess: "none", bots: [] },
        }),
      ).toMatchObject({ ok: true });
      expect(vault.botSecret(id)?.hint).toBeUndefined();
      expect(vault.botSecret(id)?.policy.bots).toEqual([]);
      expect(await vault.updateBotSecret(id, { value: "replacement-secret" })).toMatchObject({
        ok: false,
        kind: "locked",
        reason: expect.stringMatching(/^locked:/),
      });
      expect(await vault.updateBotSecret(personal, { name: "Personal" })).toMatchObject({
        ok: false,
        kind: "missing",
      });
      expect(vault.removeBotSecret(personal)).toBe(false);
      expect(vault.readSecretAudit(personal)).toBeUndefined();
      expect(vault.removeBotSecret(id)).toBe(true);
      expect(vault.status().rows).toMatchObject({ bot: 0, personal: 1 });
    });
  });
});
