/**
 * The Bitwarden Secrets Manager vault provider (MIPI-77): its Web Crypto against Bitwarden's own test vector, the HTTP
 * client against a fake Bitwarden, and the provider inside the vault on a real Durable Object's SQLite.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { composeMipi } from "../src/agent/composition.ts";
import type { DiagInput } from "../src/agent/diag.ts";
import {
  createVaultProviders,
  type SecretCaller,
  Vault,
  VAULT_TABLES,
  VaultProviderError,
} from "../src/agent/vault.ts";
import { toBase64 } from "../src/lib/vault-key.ts";
import {
  bitwardenExtension,
  BITWARDEN_LOGIN_PROVIDER,
  BITWARDEN_PROVIDER,
  createBitwardenProvider,
} from "../src/extensions/optional/bitwarden/index.ts";
import {
  baseUrlRefusal,
  BitwardenClient,
  EXPIRY_MARGIN_MS,
  MAX_BODY,
} from "../src/extensions/optional/bitwarden/client.ts";
import {
  decryptText,
  deriveAccessTokenKey,
  type EncKeys,
  openEncryptedPayload,
  parseAccessToken,
} from "../src/extensions/optional/bitwarden/crypto.ts";

/** Turns on every installed provider, as the owner does in Settings → Vault (MIPI-116: all providers start off). */
function enableProviders(vault: Vault): void {
  for (const { id } of vault.installedProviders()) {
    if (id !== "mipi") vault.setProviderEnabled(id, true);
  }
}

// Bitwarden's published test vector (sdk-internal, bitwarden-core/src/auth/access_token.rs): data, not code.
const TOKEN =
  "0.ec2c1d46-6a4b-4751-a310-af9601317f2d.C2IgxjjLF7qSshsbwe8JGcbM075YXw:X8vbvA0bduihIDe/qrzIQQ==";
const TOKEN_ID = "ec2c1d46-6a4b-4751-a310-af9601317f2d";
const TOKEN_SECRET = "C2IgxjjLF7qSshsbwe8JGcbM075YXw";
const TOKEN_KEY =
  "H9/oIRLtL9nGCQOVDjSMoEbJsjWXSOCb3qeyDt6ckzS3FhyboEDWyTP/CQfbIszNmAVg2ExFganG1FVFGXO/Jg==";

const ORG_KEY = new Uint8Array(64).map((_, index) => (index * 7 + 3) % 256);
const SECRET_ID = "e41d4689-95e2-42cc-aa1d-b5160103d346";
const VALUE = "ghp_BitwardenHeldValue1234567890abcd";
const KEY_A = toBase64(new Uint8Array(32).fill(7));
const BOT = 41;

const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

/** A type-2 EncString of `plain` under a raw 64-byte `enc ‖ mac` key, as Bitwarden writes it. */
async function encString(
  plain: Uint8Array,
  raw: Uint8Array,
  mutate?: "mac" | "iv",
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const enc = await crypto.subtle.importKey("raw", raw.slice(0, 32), "AES-CBC", false, ["encrypt"]);
  const macKey = await crypto.subtle.importKey(
    "raw",
    raw.slice(32, 64),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, enc, plain));
  const signed = new Uint8Array([...iv, ...data]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", macKey, signed));
  if (mutate === "mac") mac[0]! ^= 1;
  const ivOut = mutate === "iv" ? iv.slice(0, 12) : iv;
  return `2.${toBase64(ivOut)}|${toBase64(data)}|${toBase64(mac)}`;
}
const text = (value: string) => new TextEncoder().encode(value);

async function tokenKeys(): Promise<EncKeys> {
  const parsed = parseAccessToken(TOKEN);
  if (parsed.kind !== "ok") throw new Error(parsed.reason);
  return deriveAccessTokenKey(parsed.token.seed);
}

describe("Bitwarden crypto", () => {
  it("reads an access token, with or without base64 padding", () => {
    const parsed = parseAccessToken(TOKEN);
    expect(parsed).toMatchObject({ kind: "ok", token: { id: TOKEN_ID, secret: TOKEN_SECRET } });
    expect(parsed.kind === "ok" && parsed.token.seed.length).toBe(16);
    expect(parseAccessToken(TOKEN.replace(/=+$/, "")).kind).toBe("ok");
  });

  it("refuses malformed tokens without repeating any part of them", () => {
    const cases = [
      TOKEN.split(":")[0]!,
      TOKEN.replace(/^0\./, "1."),
      TOKEN.replace(TOKEN_ID, "not-a-uuid"),
      TOKEN.replace(TOKEN_SECRET, ""),
      `${TOKEN.split(":")[0]!}:%%%%`,
      `${TOKEN.split(":")[0]!}:${toBase64(new Uint8Array(32))}`,
      `0.${TOKEN_ID}:abc`,
    ];
    for (const raw of cases) {
      const parsed = parseAccessToken(raw);
      expect(parsed.kind, raw).toBe("bad");
      const reason = parsed.kind === "bad" ? parsed.reason : "";
      for (const part of [TOKEN_ID, TOKEN_SECRET, "X8vbvA0bduihIDe"]) {
        expect(reason).not.toContain(part);
      }
    }
  });

  it("derives Bitwarden's key for the test vector's token", async () => {
    // The derived keys aren't extractable: they decrypt what the vector's key encrypted.
    const sealed = await encString(text("vector ok"), bytes(TOKEN_KEY));
    expect(await decryptText(sealed, await tokenKeys())).toBe("vector ok");
  });

  it("checks the MAC first, and refuses other EncString types and bad lengths", async () => {
    const keys = await tokenKeys();
    const raw = bytes(TOKEN_KEY);
    await expect(decryptText(await encString(text("x"), raw, "mac"), keys)).rejects.toThrow(
      /didn't verify/,
    );
    await expect(decryptText(await encString(text("x"), raw, "iv"), keys)).rejects.toThrow(
      /malformed/,
    );
    const good = await encString(text("x"), raw);
    await expect(decryptText(good.replace(/^2\./, "0."), keys)).rejects.toThrow(/format/);
    await expect(decryptText(good.replace(/^2\./, "7."), keys)).rejects.toThrow(/COSE/);
    await expect(decryptText(good.split("|").slice(0, 2).join("|"), keys)).rejects.toThrow(
      /malformed/,
    );
    await expect(decryptText("2.||", keys)).rejects.toBeInstanceOf(VaultProviderError);
  });

  it("opens the login payload's 64-byte organization key, and refuses other key sizes", async () => {
    const keys = await tokenKeys();
    const raw = bytes(TOKEN_KEY);
    const payload = (key: Uint8Array) =>
      encString(text(JSON.stringify({ encryptionKey: toBase64(key) })), raw);
    const org = await openEncryptedPayload(await payload(ORG_KEY), keys);
    expect(await decryptText(await encString(text(VALUE), ORG_KEY), org)).toBe(VALUE);
    await expect(openEncryptedPayload(await payload(new Uint8Array(32)), keys)).rejects.toThrow(
      /unexpected length/,
    );
    await expect(openEncryptedPayload(await payload(new Uint8Array(96)), keys)).rejects.toThrow(
      /COSE/,
    );
    await expect(
      openEncryptedPayload(await encString(text("not json"), raw), keys),
    ).rejects.toThrow(/no key/);
  });
});

/** A fake Bitwarden: the identity and API servers, counting each call. */
function fakeBitwarden(
  options: {
    readonly identity?: string;
    readonly api?: string;
    readonly expiresIn?: number;
    readonly secret?: (request: Request, count: number) => Response | undefined;
  } = {},
) {
  const identity = options.identity ?? "https://identity.bitwarden.com";
  const api = options.api ?? "https://api.bitwarden.com";
  const calls = { login: 0, secret: 0, other: [] as string[] };
  const bearers: string[] = [];
  const logins: URLSearchParams[] = [];
  const fetcher = async (input: string, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    if (request.url === `${identity}/connect/token` && request.method === "POST") {
      calls.login += 1;
      logins.push(new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer())));
      const bearer = `bearer-${calls.login}`;
      bearers.push(bearer);
      const payload = await encString(
        text(JSON.stringify({ encryptionKey: toBase64(ORG_KEY) })),
        bytes(TOKEN_KEY),
      );
      return Response.json({
        access_token: bearer,
        expires_in: options.expiresIn ?? 3600,
        token_type: "Bearer",
        scope: "api.secrets",
        encrypted_payload: payload,
      });
    }
    if (request.url.startsWith(`${api}/secrets/`)) {
      calls.secret += 1;
      const answered = options.secret?.(request, calls.secret);
      if (answered !== undefined) return answered;
      if (request.headers.get("authorization") !== `Bearer ${bearers.at(-1)}`) {
        return new Response("", { status: 401 });
      }
      const id = request.url.slice(`${api}/secrets/`.length);
      if (id !== SECRET_ID) return new Response("", { status: 404 });
      return Response.json({
        id,
        organizationId: "00000000-0000-0000-0000-000000000001",
        key: await encString(text("name"), ORG_KEY),
        value: await encString(text(VALUE), ORG_KEY),
        note: await encString(text(""), ORG_KEY),
        read: true,
        write: false,
      });
    }
    calls.other.push(request.url);
    return new Response("unexpected", { status: 500 });
  };
  return { fetcher, calls, logins };
}

function client(
  identityUrl = "https://identity.bitwarden.com",
  apiUrl = "https://api.bitwarden.com",
  now?: () => number,
) {
  const parsed = parseAccessToken(TOKEN);
  if (parsed.kind !== "ok") throw new Error(parsed.reason);
  return new BitwardenClient({
    token: parsed.token,
    identityUrl,
    apiUrl,
    ...(now === undefined ? {} : { now }),
  });
}

describe("the Bitwarden client", () => {
  it("logs in once, reads each secret fresh, and sends the machine account's credentials only to identity", async () => {
    const bw = fakeBitwarden();
    const c = client();
    expect(await c.resolve(SECRET_ID, bw.fetcher)).toBe(VALUE);
    expect(await c.resolve(` ${SECRET_ID.toUpperCase()} `, bw.fetcher)).toBe(VALUE);
    expect(bw.calls).toEqual({ login: 1, secret: 2, other: [] });
    expect(Object.fromEntries(bw.logins[0]!)).toEqual({
      grant_type: "client_credentials",
      scope: "api.secrets",
      client_id: TOKEN_ID,
      client_secret: TOKEN_SECRET,
    });
  });

  it("zeroes the access token's seed once its key is derived", async () => {
    const parsed = parseAccessToken(TOKEN);
    if (parsed.kind !== "ok") throw new Error(parsed.reason);
    const c = new BitwardenClient({
      token: parsed.token,
      identityUrl: "https://identity.bitwarden.com",
      apiUrl: "https://api.bitwarden.com",
    });
    expect(await c.resolve(SECRET_ID, fakeBitwarden().fetcher)).toBe(VALUE);
    expect([...parsed.token.seed].every((byte) => byte === 0)).toBe(true);
    // The derived key is kept, so a later login still works.
    expect(await c.resolve(SECRET_ID, fakeBitwarden().fetcher)).toBe(VALUE);
  });

  it("shares one login between concurrent calls", async () => {
    const bw = fakeBitwarden();
    const c = client();
    expect(await Promise.all([1, 2, 3].map(() => c.resolve(SECRET_ID, bw.fetcher)))).toEqual([
      VALUE,
      VALUE,
      VALUE,
    ]);
    expect(bw.calls.login).toBe(1);
  });

  it("logs in again a minute before the bearer expires", async () => {
    const bw = fakeBitwarden({ expiresIn: 600 });
    let now = 1_000_000;
    const c = client(undefined, undefined, () => now);
    await c.resolve(SECRET_ID, bw.fetcher);
    now += 600_000 - EXPIRY_MARGIN_MS - 1;
    await c.resolve(SECRET_ID, bw.fetcher);
    expect(bw.calls.login).toBe(1);
    now += 2;
    await c.resolve(SECRET_ID, bw.fetcher);
    expect(bw.calls.login).toBe(2);
  });

  it("logs in once more on a 401, and refuses when that fails too", async () => {
    const once = fakeBitwarden({
      secret: (_, count) => (count === 1 ? new Response("", { status: 401 }) : undefined),
    });
    expect(await client().resolve(SECRET_ID, once.fetcher)).toBe(VALUE);
    expect(once.calls).toMatchObject({ login: 2, secret: 2 });

    const always = fakeBitwarden({ secret: () => new Response("", { status: 401 }) });
    await expect(client().resolve(SECRET_ID, always.fetcher)).rejects.toThrow(/refused the login/);
    expect(always.calls).toMatchObject({ login: 2, secret: 2 });
  });

  it("refuses a reference that isn't a UUID before any request", async () => {
    const bw = fakeBitwarden();
    for (const reference of ["../accounts/profile", `${SECRET_ID}?x=1`, "", "abc"]) {
      await expect(client().resolve(reference, bw.fetcher)).rejects.toThrow(/isn't a Bitwarden/);
    }
    expect(bw.calls).toEqual({ login: 0, secret: 0, other: [] });
  });

  it("says when the secret is missing or unreadable", async () => {
    const bw = fakeBitwarden();
    await expect(
      client().resolve("00000000-0000-0000-0000-000000000000", bw.fetcher),
    ).rejects.toThrow(/no such secret/);
  });

  it("refuses a redirect, an oversized answer, and an answer for another secret, without echoing them", async () => {
    const redirect = fakeBitwarden({
      secret: () =>
        new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    });
    await expect(client().resolve(SECRET_ID, redirect.fetcher)).rejects.toThrow(/redirect/);

    const big = fakeBitwarden({ secret: () => new Response("x".repeat(MAX_BODY + 1)) });
    await expect(client().resolve(SECRET_ID, big.fetcher)).rejects.toThrow(/too large/);

    const other = fakeBitwarden({
      secret: () => Response.json({ id: "11111111-1111-1111-1111-111111111111", value: "2.x" }),
    });
    await expect(client().resolve(SECRET_ID, other.fetcher)).rejects.toThrow(/another secret/);
  });

  it("says when the access token is refused, without the answer's text", async () => {
    const fetcher = async () =>
      Response.json({ error: "invalid_client", detail: TOKEN_SECRET }, { status: 400 });
    const error = await client()
      .resolve(SECRET_ID, fetcher)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VaultProviderError);
    expect(String(error)).toMatch(/revoked or expired/);
    expect(String(error)).not.toContain(TOKEN_SECRET);
  });

  it("keeps a self-hosted server's path, and refuses unsafe base URLs", async () => {
    const bw = fakeBitwarden({
      identity: "https://vault.example.com/identity",
      api: "https://vault.example.com/api",
    });
    expect(
      await client("https://vault.example.com/identity", "https://vault.example.com/api/").resolve(
        SECRET_ID,
        bw.fetcher,
      ),
    ).toBe(VALUE);
    expect(baseUrlRefusal("https://api.bitwarden.eu")).toBeUndefined();
    expect(baseUrlRefusal("http://api.bitwarden.eu")).toBe("the URL must use https");
    expect(baseUrlRefusal("https://10.0.0.1")).toMatch(/IP/);
    expect(baseUrlRefusal("https://localhost")).toBeDefined();
    expect(baseUrlRefusal("https://user:pw@api.bitwarden.eu")).toMatch(/username/);
    expect(baseUrlRefusal("https://api.bitwarden.eu/?x=1")).toBe(
      "the URL can't have a query or fragment",
    );
    expect(baseUrlRefusal("not a url")).toBe("the value isn't a URL");
  });
});

describe("the Bitwarden provider's settings", () => {
  const readEnv = (values: Record<string, string>) => (name: string) => values[name];

  it("is off when the access token is unset, blank or off", () => {
    for (const value of [undefined, "", "  ", "off"]) {
      const values: Record<string, string> =
        value === undefined ? {} : { BITWARDEN_ACCESS_TOKEN: value };
      expect(createBitwardenProvider(readEnv(values))).toBeUndefined();
    }
    expect(createBitwardenProvider(readEnv({ BITWARDEN_ACCESS_TOKEN: TOKEN }))?.provider).toBe(
      BITWARDEN_PROVIDER,
    );
  });

  it("turns a malformed token or base URL into a provider that refuses, never echoing the token", async () => {
    const fetcher = async () => {
      throw new Error("no request expected");
    };
    const malformed = createBitwardenProvider(
      readEnv({ BITWARDEN_ACCESS_TOKEN: `1.${TOKEN_ID}.${TOKEN_SECRET}:abc` }),
    );
    const error = await malformed!.resolve(SECRET_ID, fetcher).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VaultProviderError);
    expect(String(error)).toMatch(/BITWARDEN_ACCESS_TOKEN is unusable/);
    expect(String(error)).not.toContain(TOKEN_SECRET);

    const badUrl = createBitwardenProvider(
      readEnv({ BITWARDEN_ACCESS_TOKEN: TOKEN, BITWARDEN_API_URL: "http://api.bitwarden.eu" }),
    );
    await expect(badUrl!.resolve(SECRET_ID, fetcher)).rejects.toThrow(
      "BITWARDEN_API_URL is unusable: the URL must use https",
    );
  });

  it("words a refused base URL as a whole sentence", async () => {
    const fetcher = async () => {
      throw new Error("no request expected");
    };
    const ip = createBitwardenProvider(
      readEnv({ BITWARDEN_ACCESS_TOKEN: TOKEN, BITWARDEN_IDENTITY_URL: "https://10.0.0.1" }),
    );
    await expect(ip!.resolve(SECRET_ID, fetcher)).rejects.toThrow(
      "BITWARDEN_IDENTITY_URL is unusable: IP addresses are refused; use a host name",
    );
  });

  it("composes MiPi with a malformed token, listing Bitwarden among the vault providers", () => {
    const composition = composeMipi({ readEnv: readEnv({ BITWARDEN_ACCESS_TOKEN: "garbage" }) });
    expect([...composition.vaultProviders.keys()]).toEqual([
      BITWARDEN_PROVIDER,
      BITWARDEN_LOGIN_PROVIDER,
    ]);
    // The logins provider is always installed: it is connected in the Vault (MIPI-112).
    expect([...composeMipi().vaultProviders.keys()]).toEqual([BITWARDEN_LOGIN_PROVIDER]);
  });
});

function withSql<T>(owner: string, run: (sql: SqlStorage) => Promise<T>): Promise<T> {
  return runInDurableObject(env.AGENT.getByName(owner), async (_instance, state) => {
    for (const table of VAULT_TABLES) state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    return run(state.storage.sql);
  });
}

const POLICY = {
  botAccess: "auto",
  bots: [BOT],
  hosts: ["api.github.com"],
  methods: ["GET", "HEAD", "POST"],
  paths: ["/repos/pilppilo"],
  inject: { header: "Authorization", template: "Bearer {}" },
} as const;
const OWNER_FACTS = { untrustedRun: false, nonOwnerInput: false, automated: false };
const caller = (overrides: Partial<SecretCaller> = {}): SecretCaller => ({
  conversationId: BOT,
  botId: BOT,
  tool: "secret_get",
  facts: OWNER_FACTS,
  ...overrides,
});

/** A vault with the Bitwarden extension configured, whose outbound requests reach a fake Bitwarden and GitHub. */
async function bitwardenVault(sql: SqlStorage, token: string | undefined = TOKEN) {
  const bw = fakeBitwarden();
  const github: Request[] = [];
  const events: DiagInput[] = [];
  const providers = createVaultProviders(
    (bitwardenExtension.vaultProviders ?? []).map((registration) => ({
      owner: bitwardenExtension.name,
      registration,
    })),
    (name) => (name === "BITWARDEN_ACCESS_TOKEN" ? token : undefined),
  );
  const vault = new Vault(sql, {
    providers,
    diag: { emit: (event) => void events.push(event) },
    fetch: async (request) => {
      if (request.url.startsWith("https://api.github.com/")) {
        github.push(request);
        return new Response(`echo ${request.headers.get("authorization")}`);
      }
      return bw.fetcher(request.url, request);
    },
  });
  await vault.open({ current: KEY_A, previous: undefined });
  enableProviders(vault);
  return { vault, bw, github, events };
}

describe("Bitwarden in the vault", () => {
  it("resolves at send time after every check, scrubs the answer, and audits without the value", async () => {
    await withSql("bitwarden-vault", async (sql) => {
      const { vault, bw, github } = await bitwardenVault(sql);
      expect(vault.installedProviders()).toEqual([
        { id: "mipi", label: "MiPi", kind: "secret" },
        { id: "bitwarden", label: "Bitwarden", kind: "secret", enabled: true },
        {
          id: BITWARDEN_LOGIN_PROVIDER,
          label: "Bitwarden logins",
          kind: "login",
          enabled: true,
          setup: expect.objectContaining({ connected: false, choices: true }),
        },
      ]);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "GitHub via Bitwarden",
        policy: POLICY,
        value: SECRET_ID,
        provider: BITWARDEN_PROVIDER,
      });
      if (!saved.ok) throw new Error(saved.reason);
      const call = (url: string, extra: object = {}) => ({
        secretId: saved.id,
        intent: "read" as const,
        method: "GET",
        url,
        ...extra,
      });

      // Refused by policy: Bitwarden is never asked.
      await vault.fetchWithSecret(call("https://evil.example/x"), caller());
      await vault.fetchWithSecret(
        call("https://api.github.com/repos/pilppilo/x"),
        caller({ botId: 99 }),
      );
      await vault.fetchWithSecret(call("https://api.github.com/repos/someone-else/x"), caller());
      expect(
        await vault.fetchWithSecret(
          call("https://api.github.com/repos/pilppilo/x", {
            intent: "change",
            method: "POST",
            body: "{}",
          }),
          caller(),
        ),
      ).toMatchObject({ kind: "ask" });
      expect(bw.calls).toEqual({ login: 0, secret: 0, other: [] });

      const result = await vault.fetchWithSecret(
        call("https://api.github.com/repos/pilppilo/x"),
        caller(),
      );
      expect(github[0]!.headers.get("authorization")).toBe(`Bearer ${VALUE}`);
      expect(result).toMatchObject({
        kind: "response",
        body: `echo Bearer [REDACTED:${saved.id}]`,
      });
      expect(bw.calls).toMatchObject({ login: 1, secret: 1 });
      const audit = JSON.stringify(vault.readAudit());
      expect(audit).not.toContain(VALUE);
      expect(audit).not.toContain(TOKEN_SECRET);
    });
  });

  it("refuses with Bitwarden's reason when the secret is gone, and logs it in diagnostics", async () => {
    await withSql("bitwarden-vault-missing", async (sql) => {
      const { vault, events, github } = await bitwardenVault(sql);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Gone",
        policy: POLICY,
        value: "00000000-0000-0000-0000-000000000000",
        provider: BITWARDEN_PROVIDER,
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(
        await vault.fetchWithSecret(
          {
            secretId: saved.id,
            intent: "read",
            method: "GET",
            url: "https://api.github.com/repos/pilppilo/x",
          },
          caller(),
        ),
      ).toEqual({
        kind: "refused",
        reason:
          "Bitwarden couldn't resolve Gone: Bitwarden has no such secret, or the machine account can't read it",
      });
      expect(github).toEqual([]);
      expect(events.filter((event) => event.kind === "vault.provider_failed")).toHaveLength(1);
    });
  });

  it("refuses a Bitwarden row while the token is off, and resolves it once the token is back", async () => {
    let id = "";
    await withSql("bitwarden-vault-off", async (sql) => {
      const { vault } = await bitwardenVault(sql);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Later",
        policy: POLICY,
        value: SECRET_ID,
        provider: BITWARDEN_PROVIDER,
      });
      if (!saved.ok) throw new Error(saved.reason);
      id = saved.id;
      const off = new Vault(sql, {
        providers: createVaultProviders(
          (bitwardenExtension.vaultProviders ?? []).map((registration) => ({
            owner: "bitwarden",
            registration,
          })),
          (name) => (name === "BITWARDEN_ACCESS_TOKEN" ? "off" : undefined),
        ),
      });
      await off.open({ current: KEY_A, previous: undefined });
      enableProviders(off);
      expect(
        await off.fetchWithSecret(
          {
            secretId: id,
            intent: "read",
            method: "GET",
            url: "https://api.github.com/repos/pilppilo/x",
          },
          caller(),
        ),
      ).toEqual({ kind: "refused", reason: `Later's provider "bitwarden" isn't installed` });
      const again = await vault.fetchWithSecret(
        {
          secretId: id,
          intent: "read",
          method: "GET",
          url: "https://api.github.com/repos/pilppilo/x",
        },
        caller(),
      );
      expect(again.kind).toBe("response");
    });
  });
});
