/**
 * Site logins from a login provider (MIPI-112), and secrets from Bitwarden's Secure Notes (MIPI-125): the core seam with a generic login provider, then Bitwarden Password
 * Manager's crypto, its HTTP client against a fake Bitwarden, the provider's settings, and the provider inside the
 * vault on a real Durable Object's SQLite. The site and Bitwarden are faked; the crypto is real Web Crypto.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { composeMipi } from "../src/agent/composition.ts";
import {
  createVaultProviders,
  type SecretCall,
  type SecretCaller,
  storeKeyId,
  VAULT_ITEMS_TABLE,
  Vault,
  VAULT_TABLES,
  type VaultProvider,
  VaultProviderError,
} from "../src/agent/vault.ts";
import type { ProviderLogin } from "../src/agent/vault-connector.ts";
import { readMeta, writeMeta } from "../src/agent/maintenance.ts";
import { loginSiteMatches } from "../src/agent/vault-policy.ts";
import { fromBase64, toBase64 } from "../src/lib/vault-key.ts";
import {
  BITWARDEN_PROVIDER,
  bitwardenExtension,
  createBitwardenProvider,
} from "../src/extensions/optional/bitwarden/index.ts";
import { BitwardenLoginClient } from "../src/extensions/optional/bitwarden/login-client.ts";
import {
  decryptText,
  importKeys,
  loginToken,
  openOrganizationKey,
  parseLoginToken,
  stretchMasterKey,
  unwrapUserKey,
} from "../src/extensions/optional/bitwarden/crypto.ts";
import { beginSetup, finishSetup } from "../src/extensions/optional/bitwarden/setup.ts";
import { refusalReason } from "../src/extensions/optional/bitwarden/client.ts";

/** Turns on every installed provider, as the owner does in Settings → Vault (MIPI-116: all providers start off). */
function enableProviders(vault: Vault): void {
  for (const { id } of vault.installedProviders()) {
    if (id !== "mipi") vault.setProviderEnabled(id, true);
  }
}

const KEY = toBase64(new Uint8Array(32).fill(9));
const BOT = 12;
const HOST = "forum.example.com";

const CLIENT_ID = "user.6f1c2a8e-0b4d-4c55-9a3e-2f7b1d9c8e01";
const CLIENT_SECRET = "pmClientSecret0123456789abcdef";
const USER_KEY = new Uint8Array(64).map((_, index) => (index * 13 + 5) % 256);
const ORG_KEY = new Uint8Array(64).map((_, index) => (index * 31 + 17) % 256);
const ITEM_KEY = new Uint8Array(64).map((_, index) => (index * 11 + 1) % 256);
const ORG_ID = "a1b2c3d4-0000-4000-8000-000000000001";
const ORG_ITEM = "11111111-2222-4333-8444-555555555555";
const OWN_ITEM = "66666666-7777-4888-9999-000000000000";
const NOTE_ITEM = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TRASHED_ITEM = "12121212-3434-4565-8787-989898989898";
const ORG_NOTE = "abababab-1111-4222-8333-444444444444";
const API_KEY = "sk-note-0123456789abcdef";

const EMAIL = "owner@example.com";
const PASSWORD = "correct horse battery";
const ITERATIONS = 5000;

const token = () => `pm1:${CLIENT_ID}:${CLIENT_SECRET}:${toBase64(USER_KEY)}`;
const text = (value: string) => new TextEncoder().encode(value);

/** A type-2 EncString of `plain` under a raw 64-byte `enc ‖ mac` key, as Bitwarden writes it. */
async function encString(plain: Uint8Array, raw: Uint8Array, tamper = false): Promise<string> {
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
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", macKey, new Uint8Array([...iv, ...data])),
  );
  if (tamper) mac[0]! ^= 1;
  return `2.${toBase64(iv)}|${toBase64(data)}|${toBase64(mac)}`;
}

/** The 32-byte PBKDF2 master key the browser derives (`src/client/passphrase-kdf.ts` does the same). */
async function masterKeyFor(
  password: string,
  email: string,
  iterations = ITERATIONS,
): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey("raw", text(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: text(email.trim().toLowerCase()), iterations },
      base,
      256,
    ),
  );
}

/** HKDF-Expand by hand, as Bitwarden does, to wrap the user key the way the server holds it. */
async function stretchedRaw(master: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    master,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const block = async (info: string) =>
    new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array([...text(info), 1])));
  return new Uint8Array([...(await block("enc")), ...(await block("mac"))]);
}

let rsa: CryptoKeyPair;
let wrappedPrivateKey: string;
let wrappedOrgKey: string;
let wrappedUserKey: string;
beforeAll(async () => {
  wrappedUserKey = await encString(
    USER_KEY,
    await stretchedRaw(await masterKeyFor(PASSWORD, EMAIL)),
  );
  rsa = (await crypto.subtle.generateKey(
    {
      name: "RSA-OAEP",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-1",
    },
    true,
    ["encrypt", "decrypt"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", rsa.privateKey)) as ArrayBuffer,
  );
  wrappedPrivateKey = await encString(pkcs8, USER_KEY);
  wrappedOrgKey = `4.${toBase64(
    new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, rsa.publicKey, ORG_KEY)),
  )}`;
});

type Account = { username: string; password: string };

/** A fake Bitwarden Password Manager: identity and API, counting each call. `items` can change between calls. */
function fakeBitwarden(
  options: {
    readonly orgItem?: () => Account;
    readonly tamperOrgItem?: boolean;
    readonly item?: (request: Request, count: number) => Response | undefined;
    readonly memberOfOrg?: boolean;
    readonly profile?: (request: Request, count: number) => Response | undefined;
    readonly prelogin?: () => Response;
    readonly login?: () => Response | undefined;
    readonly orgUris?: readonly { uri: string; match: number | null }[];
    readonly reprompt?: boolean;
    /** The organization Secure Note's text, and fields that replace its own. */
    readonly note?: () => string;
    readonly noteFields?: Record<string, unknown>;
    /** More items in the list. */
    readonly listed?: readonly Record<string, unknown>[];
  } = {},
) {
  const identity = "https://identity.bitwarden.com";
  const api = "https://api.bitwarden.com";
  const calls = { prelogin: 0, login: 0, profile: 0, item: 0, list: 0, other: [] as string[] };
  const logins: URLSearchParams[] = [];
  const bearers: string[] = [];
  const orgItem = options.orgItem ?? (() => ({ username: "alice", password: "alice-pw-123456" }));
  const orgNote = async () => ({
    id: ORG_NOTE,
    type: 2,
    organizationId: ORG_ID,
    key: await encString(ITEM_KEY, ORG_KEY),
    name: await encString(text("Example API"), ITEM_KEY),
    notes: await encString(text(options.note?.() ?? API_KEY), ITEM_KEY),
    secureNote: { type: 0 },
    deletedDate: null,
    reprompt: 0,
    ...options.noteFields,
  });
  const fetcher = async (input: string, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    if (request.redirect !== "manual") return new Response("follow", { status: 500 });
    if (request.url === `${identity}/accounts/prelogin` && request.method === "POST") {
      calls.prelogin += 1;
      return options.prelogin?.() ?? Response.json({ Kdf: 0, KdfIterations: ITERATIONS });
    }
    if (request.url === `${identity}/connect/token` && request.method === "POST") {
      calls.login += 1;
      const answered = options.login?.();
      if (answered !== undefined) return answered;
      logins.push(new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer())));
      const bearer = `pm-bearer-${calls.login}`;
      bearers.push(bearer);
      return Response.json({
        access_token: bearer,
        expires_in: 3600,
        token_type: "Bearer",
        PrivateKey: wrappedPrivateKey,
        Key: wrappedUserKey,
      });
    }
    const authorized = request.headers.get("authorization") === `Bearer ${bearers.at(-1)}`;
    if (request.url === `${api}/accounts/profile`) {
      calls.profile += 1;
      const answered = options.profile?.(request, calls.profile);
      if (answered !== undefined) return answered;
      if (!authorized) return new Response("", { status: 401 });
      return Response.json({
        id: "user-id",
        organizations:
          options.memberOfOrg === false
            ? []
            : [
                { id: ORG_ID.toUpperCase(), key: wrappedOrgKey },
                { id: "b0000000-0000-4000-8000-000000000002", key: null },
                // Another organization in a key format MiPi can't open: only read if an item needs it.
                { id: "c0000000-0000-4000-8000-000000000003", key: "7.cose-key-bytes" },
              ],
      });
    }
    if (request.url === `${api}/ciphers`) {
      calls.list += 1;
      if (!authorized) return new Response("", { status: 401 });
      const account = orgItem();
      return Response.json({
        object: "list",
        data: [
          {
            id: ORG_ITEM,
            type: 1,
            organizationId: ORG_ID,
            key: await encString(ITEM_KEY, ORG_KEY),
            name: await encString(text("Reddit"), ITEM_KEY),
            deletedDate: null,
            login: {
              username: await encString(text(account.username), ITEM_KEY),
              password: await encString(text(account.password), ITEM_KEY),
              uris: [
                {
                  uri: await encString(text("https://www.reddit.com/login"), ITEM_KEY),
                  match: null,
                },
              ],
            },
          },
          {
            id: OWN_ITEM,
            type: 1,
            organizationId: null,
            name: await encString(text("Forum"), USER_KEY),
            login: { username: await encString(text("bob@example.com"), USER_KEY) },
          },
          { id: NOTE_ITEM, type: 2, organizationId: null, name: "2.a|b|c" },
          { id: TRASHED_ITEM, type: 1, deletedDate: "2026-12-01T00:00:00Z", login: {} },
          // An item MiPi can't open (an organization it isn't in) is left out, not fatal.
          {
            id: "99999999-2222-4333-8444-555555555555",
            type: 1,
            organizationId: "d0000000-0000-4000-8000-000000000004",
            name: "2.a|b|c",
            login: {},
          },
          ...(options.listed ?? []),
        ],
      });
    }
    if (request.url.startsWith(`${api}/ciphers/`)) {
      calls.item += 1;
      const answered = options.item?.(request, calls.item);
      if (answered !== undefined) return answered;
      if (!authorized) return new Response("", { status: 401 });
      const id = request.url.slice(`${api}/ciphers/`.length);
      if (id === ORG_ITEM) {
        const account = orgItem();
        return Response.json({
          id,
          type: 1,
          organizationId: ORG_ID,
          key: await encString(ITEM_KEY, ORG_KEY),
          deletedDate: null,
          login: {
            username: await encString(text(account.username), ITEM_KEY),
            password: await encString(text(account.password), ITEM_KEY, options.tamperOrgItem),
            uris: await Promise.all(
              (options.orgUris ?? [{ uri: `https://${HOST}/login`, match: null }]).map(
                async ({ uri, match }) => ({ uri: await encString(text(uri), ITEM_KEY), match }),
              ),
            ),
          },
          reprompt: options.reprompt ? 1 : 0,
        });
      }
      if (id === OWN_ITEM) {
        return Response.json({
          id,
          type: 1,
          organizationId: null,
          key: null,
          login: {
            username: await encString(text("bob@example.com"), USER_KEY),
            password: await encString(text("bob-pw-abcdef"), USER_KEY),
            uris: [
              { uri: await encString(text("example.com"), USER_KEY), match: 0 },
              { uri: await encString(text("https://exact.example.net/x"), USER_KEY), match: 3 },
              { uri: await encString(text("^https://.*$"), USER_KEY), match: 4 },
              { uri: await encString(text("https://never.example.org"), USER_KEY), match: 5 },
              { uri: await encString(text("androidapp://com.example"), USER_KEY), match: null },
            ],
          },
        });
      }
      if (id === ORG_NOTE) return Response.json(await orgNote());
      if (id === NOTE_ITEM) return Response.json({ id, type: 2, organizationId: null });
      if (id === TRASHED_ITEM) {
        return Response.json({ id, type: 1, deletedDate: "2026-12-01T00:00:00Z", login: {} });
      }
      return new Response("", { status: 404 });
    }
    calls.other.push(request.url);
    return new Response("unexpected", { status: 500 });
  };
  return { fetcher, calls, logins };
}

function client(): BitwardenLoginClient {
  const parsed = parseLoginToken(token());
  if (parsed.kind !== "ok") throw new Error(parsed.reason);
  return new BitwardenLoginClient({
    token: parsed.token,
    identityUrl: "https://identity.bitwarden.com",
    apiUrl: "https://api.bitwarden.com",
  });
}

describe("Bitwarden Password Manager crypto", () => {
  it("reads a login token and refuses malformed ones without repeating them", () => {
    const parsed = parseLoginToken(` ${token()} `);
    expect(parsed).toMatchObject({
      kind: "ok",
      token: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
    });
    const bad = (raw: string) => {
      const result = parseLoginToken(raw);
      if (result.kind === "ok") throw new Error("parsed");
      expect(result.reason).not.toContain(CLIENT_SECRET);
      return result.reason;
    };
    expect(bad(`0.${CLIENT_ID}:${CLIENT_SECRET}:x`)).toMatch(/unknown version/);
    expect(bad(`pm1:${CLIENT_ID}:${CLIENT_SECRET}`)).toMatch(/wrong number of parts/);
    expect(bad(`pm1:organization.x:${CLIENT_SECRET}:${toBase64(USER_KEY)}`)).toMatch(
      /user\.<uuid>/,
    );
    expect(bad(`pm1:${CLIENT_ID}::${toBase64(USER_KEY)}`)).toMatch(/no client secret/);
    expect(bad(`pm1:${CLIENT_ID}:${CLIENT_SECRET}:${toBase64(new Uint8Array(32))}`)).toMatch(
      /isn't 64 bytes/,
    );
  });

  it("opens an organization key with RSA-OAEP and refuses other types", async () => {
    const keys = await openOrganizationKey(wrappedOrgKey, rsa.privateKey);
    expect(await decryptText(await encString(text("hello"), ORG_KEY), keys)).toBe("hello");
    await expect(openOrganizationKey("2.a|b|c", rsa.privateKey)).rejects.toThrow(/format/);
    await expect(openOrganizationKey("4.AAAA", rsa.privateKey)).rejects.toThrow(/didn't decrypt/);
  });

  it("zeroes the raw key bytes once imported", async () => {
    const raw = USER_KEY.slice();
    await importKeys(raw);
    expect(raw.every((byte) => byte === 0)).toBe(true);
  });

  it("stretches the master key, unwraps the user key, and a wrong password fails as one", async () => {
    const right = await stretchMasterKey(await masterKeyFor(PASSWORD, ` ${EMAIL.toUpperCase()} `));
    expect([...(await unwrapUserKey(wrappedUserKey, right))]).toEqual([...USER_KEY]);
    const wrong = await stretchMasterKey(await masterKeyFor("wrong horse", EMAIL));
    await expect(unwrapUserKey(wrappedUserKey, wrong)).rejects.toThrow(
      /the master password or email is wrong/,
    );
    const master = await masterKeyFor(PASSWORD, EMAIL);
    await stretchMasterKey(master);
    expect(master.every((byte) => byte === 0)).toBe(true);
    await expect(stretchMasterKey(new Uint8Array(16))).rejects.toThrow(/isn't 32 bytes/);
    const made = loginToken(CLIENT_ID, CLIENT_SECRET, USER_KEY);
    expect(made).toBe(token());
    expect(parseLoginToken(made).kind).toBe("ok");
  });
});

describe("the Bitwarden Password Manager client", () => {
  it("logs in once with the API key, opens an organization item through its own key, and reads items fresh", async () => {
    const bw = fakeBitwarden();
    const c = client();
    const alice = {
      username: "alice",
      password: "alice-pw-123456",
      sites: [{ host: HOST, subdomains: true }],
    };
    expect(await c.resolveLogin(ORG_ITEM, bw.fetcher)).toEqual(alice);
    expect(await c.resolveLogin(` ${ORG_ITEM.toUpperCase()} `, bw.fetcher)).toEqual(alice);
    // A bare host counts, with subdomains for the default match; an exact match counts its host alone; a pattern,
    // "never" and an app URI are left out.
    expect(await c.resolveLogin(OWN_ITEM, bw.fetcher)).toEqual({
      username: "bob@example.com",
      password: "bob-pw-abcdef",
      sites: [
        { host: "example.com", subdomains: true },
        { host: "exact.example.net", subdomains: false },
      ],
    });
    expect(bw.calls).toEqual({ prelogin: 0, login: 1, profile: 1, item: 3, list: 0, other: [] });
    const form = Object.fromEntries(bw.logins[0]!);
    expect(form).toMatchObject({
      grant_type: "client_credentials",
      scope: "api",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      deviceType: "21",
      deviceName: "MiPi",
    });
    expect(form.deviceIdentifier).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    // The user key itself is never sent.
    expect(JSON.stringify(form)).not.toContain(toBase64(USER_KEY));
  });

  it("zeroes its user key when disposed, and fails a later call rather than use it (MIPI-114 review)", async () => {
    const parsed = parseLoginToken(token());
    if (parsed.kind !== "ok") throw new Error(parsed.reason);
    const bitwarden = new BitwardenLoginClient({
      token: parsed.token,
      identityUrl: "https://identity.bitwarden.com",
      apiUrl: "https://api.bitwarden.com",
    });
    const bw = fakeBitwarden();
    await bitwarden.resolveLogin(OWN_ITEM, bw.fetcher);
    bitwarden.dispose();
    expect(parsed.token.userKey.every((byte) => byte === 0)).toBe(true);
    await expect(bitwarden.resolveLogin(OWN_ITEM, bw.fetcher)).rejects.toThrow();
  });

  it("keeps the same device identifier across logins", async () => {
    const first = fakeBitwarden();
    const second = fakeBitwarden();
    await client().resolveLogin(OWN_ITEM, first.fetcher);
    await client().resolveLogin(OWN_ITEM, second.fetcher);
    expect(first.logins[0]!.get("deviceIdentifier")).toBe(
      second.logins[0]!.get("deviceIdentifier"),
    );
  });

  it("refuses a reference that isn't a UUID before any request", async () => {
    const bw = fakeBitwarden();
    await expect(client().resolveLogin("../accounts/profile", bw.fetcher)).rejects.toThrow(
      "the reference isn't a Bitwarden item UUID",
    );
    expect(bw.calls).toEqual({ prelogin: 0, login: 0, profile: 0, item: 0, list: 0, other: [] });
  });

  it("logs in once more on a 401, and refuses a second one", async () => {
    const once = fakeBitwarden({
      item: (_request, count) => (count === 1 ? new Response("", { status: 401 }) : undefined),
    });
    const c = client();
    expect((await c.resolveLogin(OWN_ITEM, once.fetcher)).username).toBe("bob@example.com");
    expect(once.calls.login).toBe(2);
    const always = fakeBitwarden({ item: () => new Response("", { status: 401 }) });
    await expect(client().resolveLogin(OWN_ITEM, always.fetcher)).rejects.toThrow(
      "Bitwarden refused the login (401)",
    );
  });

  it("drops the login on a profile 401 and logs in once more", async () => {
    const bw = fakeBitwarden({
      profile: (_request, count) => (count === 1 ? new Response("", { status: 401 }) : undefined),
    });
    expect((await client().resolveLogin(ORG_ITEM, bw.fetcher)).username).toBe("alice");
    expect(bw.calls).toMatchObject({ login: 2, profile: 2 });
    const always = fakeBitwarden({ profile: () => new Response("", { status: 401 }) });
    await expect(client().resolveLogin(ORG_ITEM, always.fetcher)).rejects.toThrow(
      "Bitwarden refused the login (401)",
    );
  });

  it("refuses a redirect, a tampered field, a missing item, a non-login, a trashed item and a foreign organization", async () => {
    const redirect = fakeBitwarden({
      item: () =>
        new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }),
    });
    await expect(client().resolveLogin(OWN_ITEM, redirect.fetcher)).rejects.toThrow(
      "Bitwarden's item answered with a redirect",
    );
    await expect(
      client().resolveLogin(ORG_ITEM, fakeBitwarden({ tamperOrgItem: true }).fetcher),
    ).rejects.toThrow(/didn't verify/);
    const bw = fakeBitwarden();
    await expect(
      client().resolveLogin("00000000-0000-4000-8000-000000000000", bw.fetcher),
    ).rejects.toThrow("Bitwarden has no such item, or this account can't read it");
    await expect(client().resolveLogin(NOTE_ITEM, bw.fetcher)).rejects.toThrow(
      "the Bitwarden item isn't a login",
    );
    await expect(client().resolveLogin(TRASHED_ITEM, bw.fetcher)).rejects.toThrow(
      "the Bitwarden item is in the trash",
    );
    await expect(
      client().resolveLogin(ORG_ITEM, fakeBitwarden({ memberOfOrg: false }).fetcher),
    ).rejects.toThrow("the Bitwarden account isn't a member of the item's organization");
    await expect(
      client().resolveLogin(ORG_ITEM, fakeBitwarden({ reprompt: true }).fetcher),
    ).rejects.toThrow(/master password re-prompt/);
  });

  it("refuses the API key with a reason that repeats nothing secret", async () => {
    const refused = async (input: string, init?: RequestInit) => {
      void input;
      void init;
      return new Response(`{"error":"invalid_client","secret":"${CLIENT_SECRET}"}`, {
        status: 400,
      });
    };
    const error = await client()
      .resolveLogin(OWN_ITEM, refused)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VaultProviderError);
    expect(String(error)).toMatch(/refused the API key \(invalid_client\)/);
    expect(String(error)).not.toContain(CLIENT_SECRET);
  });

  it("drops a reason that repeats the secret", async () => {
    const echoed = async () =>
      new Response(`{"error_description":"bad ${CLIENT_SECRET}","error":"invalid_client"}`, {
        status: 400,
      });
    const error = await client()
      .resolveLogin(OWN_ITEM, echoed)
      .catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/\(invalid_client\)/);
    expect(String(error)).not.toContain(CLIENT_SECRET);
  });
});

describe("Bitwarden's reason for a refusal (MIPI-125 review)", () => {
  const reason = (body: unknown, secrets: readonly string[]) =>
    refusalReason(new Response(JSON.stringify(body), { status: 400 }), secrets);

  it("drops a reason holding a secret that cleaning would change or cutting would split", async () => {
    // Its symbols are stripped by the cleaning: the cleaned text no longer holds it whole.
    expect(await reason({ error_description: "bad key a@b$c+d=e" }, ["a@b$c+d=e"])).toBeUndefined();
    // It starts near the end of what's kept: the cut leaves half of it.
    const secret = "Zq8xY7wV6uT5sR4p";
    expect(
      await reason({ error_description: `${"x".repeat(150)} ${secret}` }, [secret]),
    ).toBeUndefined();
    // A later field without it is still used.
    expect(
      await reason({ error_description: `echo ${secret}`, error: "invalid_client" }, [secret]),
    ).toBe("invalid_client");
  });

  it("gives no reason, rather than failing, when the body breaks or is cut", async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    expect(await refusalReason(new Response(broken, { status: 400 }), [])).toBeUndefined();
    const huge = JSON.stringify({ error: "invalid_client", pad: "x".repeat(32 * 1024) });
    expect(await refusalReason(new Response(huge, { status: 400 }), [])).toBeUndefined();
  });
});

describe("a Bitwarden Secure Note as a secret (MIPI-125)", () => {
  const read = (options: Parameters<typeof fakeBitwarden>[0], reference = ORG_NOTE) =>
    client().resolveSecret(reference, fakeBitwarden(options).fetcher);

  it("reads the note's text through the organization's and the item's keys, without what surrounds it", async () => {
    expect(await read({})).toBe(API_KEY);
    expect(await read({ note: () => `\r\n  ${API_KEY}\t\n\n` })).toBe(API_KEY);
  });

  it("refuses a note with a line break inside, quoting none of it", async () => {
    for (const between of ["\n", "\r\n", "\r"]) {
      const error = await read({ note: () => `${API_KEY}${between}second-line` }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(VaultProviderError);
      expect(String(error)).toMatch(/has more than one line/);
      expect(String(error)).not.toContain(API_KEY);
      expect(String(error)).not.toContain("second-line");
    }
  });

  it("refuses an empty note, a newer format, a re-prompt, the trash, a login and a bad reference", async () => {
    await expect(read({ note: () => " \n " })).rejects.toThrow("the Secure Note is empty");
    await expect(read({ noteFields: { notes: null } })).rejects.toThrow("the Secure Note is empty");
    await expect(
      read({ noteFields: { notes: null, data: '{"format_version":1,"blob":"x"}' } }),
    ).rejects.toThrow(/newer Bitwarden format/);
    await expect(read({ noteFields: { reprompt: 1 } })).rejects.toThrow(
      /master password re-prompt/,
    );
    await expect(read({ noteFields: { deletedDate: "2026-12-01T00:00:00Z" } })).rejects.toThrow(
      "the Bitwarden item is in the trash",
    );
    await expect(read({}, ORG_ITEM)).rejects.toThrow("the Bitwarden item isn't a Secure Note");
    const bw = fakeBitwarden();
    await expect(client().resolveSecret("../sync", bw.fetcher)).rejects.toThrow(
      "the reference isn't a Bitwarden item UUID",
    );
    expect(bw.calls.login).toBe(0);
  });

  it("lists usable notes by name without decrypting them or a stale login, and keeps logins and notes apart", async () => {
    const name = async (value: string) => encString(text(value), USER_KEY);
    const item = async (id: string, label: string, extra: Record<string, unknown> = {}) => ({
      id,
      type: 2,
      organizationId: null,
      name: await name(label),
      // Not an EncString: decrypting it would throw and leave the item out.
      notes: "never-decrypted",
      ...extra,
    });
    const listed = [
      await item("10000000-0000-4000-8000-000000000001", "Weather API"),
      await item("10000000-0000-4000-8000-000000000002", "Asks again", { reprompt: 1 }),
      await item("10000000-0000-4000-8000-000000000003", "No text", { notes: null }),
      await item("10000000-0000-4000-8000-000000000004", "Trashed", {
        deletedDate: "2026-12-01T00:00:00Z",
      }),
      await item("10000000-0000-4000-8000-000000000005", "A card", { type: 3 }),
      await item("10000000-0000-4000-8000-000000000006", "Example API"),
      // A note still carrying a login object (converted from a login item, or another server): never read.
      await item("10000000-0000-4000-8000-000000000007", "Converted", {
        login: { username: "never-decrypted", uris: [{ uri: "never-decrypted", match: null }] },
      }),
      // A login that asks for the master password again fails at every sign-in, so it isn't offered either.
      await item("10000000-0000-4000-8000-000000000008", "Login asks again", {
        type: 1,
        notes: null,
        reprompt: 1,
        login: { username: await name("carol") },
      }),
    ];
    const bw = fakeBitwarden({ listed });
    expect(await client().list("secret", bw.fetcher)).toEqual([
      { reference: "10000000-0000-4000-8000-000000000007", label: "Converted" },
      { reference: "10000000-0000-4000-8000-000000000006", label: "Example API" },
      { reference: "10000000-0000-4000-8000-000000000001", label: "Weather API" },
    ]);
    expect((await client().list("login", bw.fetcher)).map(({ label }) => label)).toEqual([
      "Forum",
      "Reddit",
    ]);
    expect(bw.calls.item).toBe(0);
  });
});

describe("connecting Bitwarden", () => {
  const IDENTITY = "https://identity.bitwarden.com";
  const fields = (extra: Record<string, string> = {}) => ({
    email: ` ${EMAIL.toUpperCase()} `,
    clientId: CLIENT_ID.toUpperCase().replace("USER.", "user."),
    clientSecret: ` ${CLIENT_SECRET} `,
    ...extra,
  });

  it("answers the account's PBKDF2 settings with the lowercased email as salt", async () => {
    const bw = fakeBitwarden();
    expect(await beginSetup(fields(), IDENTITY, bw.fetcher)).toEqual({
      kind: "pbkdf2-sha256",
      salt: toBase64(text(EMAIL)),
      iterations: ITERATIONS,
    });
    expect(bw.calls.prelogin).toBe(1);
  });

  it("answers Argon2id settings with the email's SHA-256 as salt and memory in KiB", async () => {
    const bw = fakeBitwarden({
      prelogin: () => Response.json({ Kdf: 1, KdfIterations: 3, KdfMemory: 64, KdfParallelism: 4 }),
    });
    const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", text(EMAIL)));
    expect(await beginSetup(fields(), IDENTITY, bw.fetcher)).toEqual({
      kind: "argon2id",
      salt: toBase64(salt),
      iterations: 3,
      memoryKiB: 64 * 1024,
      parallelism: 4,
    });
  });

  it("refuses a bad email before any request, and KDF settings out of range or unknown", async () => {
    const bw = fakeBitwarden();
    await expect(beginSetup(fields({ email: "nope" }), IDENTITY, bw.fetcher)).rejects.toThrow(
      /isn't an email address/,
    );
    expect(bw.calls.prelogin).toBe(0);
    const answering = (body: unknown) =>
      fakeBitwarden({ prelogin: () => Response.json(body) }).fetcher;
    await expect(
      beginSetup(fields(), IDENTITY, answering({ Kdf: 0, KdfIterations: 1 })),
    ).rejects.toThrow(/PBKDF2 settings are out of range/);
    await expect(
      beginSetup(
        fields(),
        IDENTITY,
        answering({ Kdf: 1, KdfIterations: 3, KdfMemory: 4096, KdfParallelism: 4 }),
      ),
    ).rejects.toThrow(/Argon2id settings are out of range/);
    await expect(beginSetup(fields(), IDENTITY, answering({ Kdf: 7 }))).rejects.toThrow(
      /a KDF MiPi doesn't know/,
    );
    await expect(
      beginSetup(
        fields(),
        IDENTITY,
        fakeBitwarden({ prelogin: () => new Response("", { status: 500 }) }).fetcher,
      ),
    ).rejects.toThrow(/prelogin failed \(500\)/);
  });

  it("turns the browser's master key and the API key into the credential, checked against Bitwarden", async () => {
    const bw = fakeBitwarden();
    const master = await masterKeyFor(PASSWORD, EMAIL);
    expect(await finishSetup(fields(), master, IDENTITY, bw.fetcher)).toBe(token());
    expect(master.every((byte) => byte === 0)).toBe(true);
    expect(bw.calls.login).toBe(1);
    expect(bw.logins[0]!.get("client_id")).toBe(CLIENT_ID);
    expect(bw.logins[0]!.get("client_secret")).toBe(CLIENT_SECRET);
  });

  it("refuses a wrong password, a refused API key and malformed fields, quoting none of them", async () => {
    const wrong = finishSetup(
      fields(),
      await masterKeyFor("wrong horse", EMAIL),
      IDENTITY,
      fakeBitwarden().fetcher,
    );
    await expect(wrong).rejects.toThrow(/the master password or email is wrong/);
    const refused = fakeBitwarden({ login: () => new Response("", { status: 400 }) });
    await expect(
      finishSetup(fields(), await masterKeyFor(PASSWORD, EMAIL), IDENTITY, refused.fetcher),
    ).rejects.toThrow(/refused the API key: check the client_id/);
    // Bitwarden's own reason, and which server refused it: an EU account's key is refused by bitwarden.com.
    const explained = fakeBitwarden({
      login: () =>
        new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "Device verification required.",
          }),
          { status: 400 },
        ),
    });
    const reason = await finishSetup(
      fields(),
      await masterKeyFor(PASSWORD, EMAIL),
      IDENTITY,
      explained.fetcher,
    ).catch((caught: unknown) => String(caught));
    expect(reason).toContain(`(${new URL(IDENTITY).host}) refused the API key`);
    expect(reason).toContain("(Device verification required.)");
    expect(reason).toContain("BITWARDEN_IDENTITY_URL");
    expect(reason).not.toContain(CLIENT_SECRET);
    const bw = fakeBitwarden();
    const master = await masterKeyFor(PASSWORD, EMAIL);
    await expect(
      finishSetup(fields({ clientId: "organization.x" }), master, IDENTITY, bw.fetcher),
    ).rejects.toThrow(/the client_id is user.<uuid>/);
    expect(master.every((byte) => byte === 0)).toBe(true);
    await expect(
      finishSetup(
        fields({ clientSecret: "a:b" }),
        await masterKeyFor(PASSWORD, EMAIL),
        IDENTITY,
        bw.fetcher,
      ),
    ).rejects.toThrow(/isn't a client_secret/);
    expect(bw.calls.login).toBe(0);
  });
});

describe("the Bitwarden provider's settings", () => {
  const readEnv = (values: Record<string, string>) => (name: string) => values[name];

  it("is always installed, with a Connect form whose password stays in the browser", () => {
    const provider = createBitwardenProvider(readEnv({}));
    expect(provider).toMatchObject({
      provider: BITWARDEN_PROVIDER,
      resolve: expect.any(Function),
      resolveLogin: expect.any(Function),
    });
    expect(provider.setup?.fields.filter((field) => field.local).map(({ name }) => name)).toEqual([
      "password",
    ]);
  });

  it("refuses until connected, a stored connection it can't read, and every call when a URL is unusable", async () => {
    const provider = createBitwardenProvider(readEnv({}));
    await expect(provider.resolveLogin!(OWN_ITEM, fakeBitwarden().fetcher)).rejects.toThrow(
      /isn't connected yet: in Settings → Vault, connect Bitwarden/,
    );
    await expect(
      provider.resolveLogin!(OWN_ITEM, fakeBitwarden().fetcher, "pm1:nope"),
    ).rejects.toThrow(
      /the stored connection is unusable \(the login token has the wrong number of parts\)/,
    );
    await expect(provider.resolve!(ORG_NOTE, fakeBitwarden().fetcher)).rejects.toThrow(
      /isn't connected yet: in Settings → Vault, connect Bitwarden/,
    );
    const url = createBitwardenProvider(readEnv({ BITWARDEN_API_URL: "http://api.bitwarden.eu" }));
    await expect(url.resolve!(ORG_NOTE, fakeBitwarden().fetcher, token())).rejects.toThrow(
      /BITWARDEN_API_URL is unusable/,
    );
    await expect(url.resolveLogin!(OWN_ITEM, fakeBitwarden().fetcher, token())).rejects.toThrow(
      /BITWARDEN_API_URL is unusable/,
    );
    await expect(url.setup!.begin({ email: EMAIL }, fakeBitwarden().fetcher)).rejects.toThrow(
      /BITWARDEN_API_URL is unusable/,
    );
  });

  it("composes MiPi with a single Bitwarden registration and a legacy alias", () => {
    const { vaultProviders } = composeMipi({ readEnv: readEnv({}) });
    expect([...vaultProviders.keys()]).toEqual([BITWARDEN_PROVIDER]);
    expect(vaultProviders.get(BITWARDEN_PROVIDER)?.aliases).toEqual(["bitwarden-login"]);
  });
});

// ---- In the vault ----

function withSql<T>(owner: string, run: (sql: SqlStorage) => Promise<T>): Promise<T> {
  return runInDurableObject(env.AGENT.getByName(owner), async (_instance, state) => {
    for (const table of VAULT_TABLES) state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    return run(state.storage.sql);
  });
}

const LOGIN = {
  action: `https://${HOST}/login`,
  usernameField: "user",
  passwordField: "pass",
  sessionCookie: "sid",
} as const;
const POLICY = {
  botAccess: "auto",
  bots: [BOT],
  hosts: [HOST],
  methods: ["GET"],
  login: LOGIN,
};
const caller = (): SecretCaller => ({
  conversationId: BOT,
  botId: BOT,
  tool: "secret_get",
  facts: {
    untrustedRun: false,
    nonOwnerInput: false,
    externalInput: false,
    externalSources: [],
    automated: false,
    privateOrigins: [],
  },
});
const get = (id: string): SecretCall => ({
  secretId: id,
  intent: "read",
  method: "GET",
  url: `https://${HOST}/me`,
});

/** A forum that accepts any account it is told about, and echoes the username and password on `/me`. */
function forum(accounts: () => Account) {
  const posted: URLSearchParams[] = [];
  let issued = 0;
  const valid = new Map<string, Account>();
  return {
    posted,
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname === "/login" && request.method === "POST") {
        const form = new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()));
        posted.push(form);
        const account = accounts();
        if (form.get("user") !== account.username || form.get("pass") !== account.password) {
          return new Response("Wrong username or password", { status: 401 });
        }
        const sid = `forum-session-${issued++}`;
        valid.set(sid, account);
        return new Response(null, {
          status: 302,
          headers: { Location: "/", "Set-Cookie": `sid=${sid}; Path=/` },
        });
      }
      const sid = /sid=([^;]+)/.exec(request.headers.get("Cookie") ?? "")?.[1];
      const account = sid === undefined ? undefined : valid.get(sid);
      if (account === undefined) {
        return new Response(null, { status: 302, headers: { Location: `https://${HOST}/login` } });
      }
      return new Response(`hello ${account.username}, your password is ${account.password}`);
    },
  };
}

describe("a site login from a login provider", () => {
  /** A vault whose only provider is a generic login provider answering `account()`. */
  async function withLoginProvider(
    sql: SqlStorage,
    account: () => Omit<ProviderLogin, "sites">,
    sites: ProviderLogin["sites"] = [{ host: HOST, subdomains: false }],
  ) {
    const site = forum(account);
    const resolved: string[] = [];
    const store: VaultProvider = {
      provider: "logins",
      label: "Logins",
      resolveLogin: async (reference) => {
        resolved.push(reference);
        return { ...account(), sites };
      },
    };
    const vault = new Vault(sql, {
      fetch: site.fetch,
      providers: createVaultProviders([
        {
          owner: "logins",
          registration: { provider: "logins", label: "Logins", create: () => store },
        },
      ]),
    });
    await vault.open({ current: KEY, previous: undefined });
    enableProviders(vault);
    return { vault, site, resolved };
  }

  it("signs in with the resolved username and password, scrubs only the password, and lists the provider's capabilities", async () => {
    await withSql("login-provider-seam", async (sql) => {
      const { vault, site, resolved } = await withLoginProvider(sql, () => ({
        username: "alice",
        password: "alice-secret-pw",
      }));
      expect(vault.installedProviders()).toEqual([
        { id: "mipi", label: "MiPi", secrets: true, logins: false },
        { id: "logins", label: "Logins", secrets: false, logins: true, enabled: true },
      ]);
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: "item-ref",
        provider: "logins",
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(vault.botSecret(saved.id)?.policy.login?.username).toBeUndefined();
      const result = await vault.fetchWithSecret(get(saved.id), caller());
      expect(result).toMatchObject({
        kind: "response",
        body: `hello alice, your password is [REDACTED:${saved.id}]`,
      });
      expect(site.posted[0]!.get("user")).toBe("alice");
      expect(resolved).toEqual(["item-ref"]);
      expect(JSON.stringify(vault.readAudit())).not.toContain("alice-secret-pw");
    });
  });

  it("signs in again when the username or the password changes in the provider", async () => {
    await withSql("login-provider-fingerprint", async (sql) => {
      let account = { username: "alice", password: "alice-secret-pw" };
      const { vault, site } = await withLoginProvider(sql, () => account);
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: "item-ref",
        provider: "logins",
      });
      if (!saved.ok) throw new Error(saved.reason);
      await vault.fetchWithSecret(get(saved.id), caller());
      await vault.fetchWithSecret(get(saved.id), caller());
      expect(site.posted).toHaveLength(1);
      account = { username: "alice2", password: "alice-secret-pw" };
      expect(await vault.fetchWithSecret(get(saved.id), caller())).toMatchObject({
        body: `hello alice2, your password is [REDACTED:${saved.id}]`,
      });
      expect(site.posted).toHaveLength(2);
      account = { username: "alice2", password: "rotated-secret-pw" };
      await vault.fetchWithSecret(get(saved.id), caller());
      expect(site.posted).toHaveLength(3);
    });
  });

  it("dispatches by the item policy when a source supports both resolutions", async () => {
    await withSql("vault-dual-resolver", async (sql) => {
      const resolved: string[] = [];
      const site = forum(() => ({ username: "alice", password: "alice-password" }));
      const store: VaultProvider = {
        provider: "both",
        label: "Both",
        resolve: async (reference) => {
          resolved.push(`secret:${reference}`);
          return "header-secret-value";
        },
        resolveLogin: async (reference) => {
          resolved.push(`login:${reference}`);
          return {
            username: "alice",
            password: "alice-password",
            sites: [{ host: HOST, subdomains: false }],
          };
        },
      };
      const vault = new Vault(sql, {
        providers: createVaultProviders([
          {
            owner: "both",
            registration: { provider: "both", label: "Both", create: () => store },
          },
        ]),
        fetch: (request) =>
          new URL(request.url).pathname === "/api"
            ? Promise.resolve(new Response(request.headers.get("Authorization")))
            : site.fetch(request),
      });
      await vault.open({ current: KEY, previous: undefined });
      enableProviders(vault);
      const login = await vault.saveBotSecret({
        category: "site-login",
        name: "Website",
        policy: { ...POLICY, login: { ...LOGIN, username: "display label" } },
        value: "login-ref",
        provider: "both",
      });
      const header = await vault.saveBotSecret({
        category: "token",
        name: "API key",
        policy: {
          botAccess: "auto",
          bots: [BOT],
          hosts: [HOST],
          methods: ["GET"],
          inject: { header: "Authorization", template: "Bearer {}" },
        },
        value: "header-ref",
        provider: "both",
      });
      if (!login.ok) throw new Error(login.reason);
      if (!header.ok) throw new Error(header.reason);
      expect(await vault.fetchWithSecret(get(login.id), caller())).toMatchObject({
        kind: "response",
      });
      expect(
        await vault.fetchWithSecret({ ...get(header.id), url: `https://${HOST}/api` }, caller()),
      ).toMatchObject({
        kind: "response",
        body: `Bearer [REDACTED:${header.id}]`,
      });
      expect(resolved).toEqual(["login:login-ref", "secret:header-ref"]);
    });
  });

  it("uses the provider's username over a stored label, and lists only the label", async () => {
    await withSql("login-provider-label", async (sql) => {
      const { vault, site } = await withLoginProvider(sql, () => ({
        username: "real-handle",
        password: "alice-secret-pw",
      }));
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum (work)",
        policy: { ...POLICY, login: { ...LOGIN, username: "work account" } },
        value: "item-ref",
        provider: "logins",
      });
      if (!saved.ok) throw new Error(saved.reason);
      await vault.fetchWithSecret(get(saved.id), caller());
      expect(site.posted[0]!.get("user")).toBe("real-handle");
      expect(vault.secretAccount(saved.id)).toBe("work account");
    });
  });

  it("keeps metadata and policy edits working while the login provider is off", async () => {
    await withSql("login-provider-off", async (sql) => {
      const { vault } = await withLoginProvider(sql, () => ({
        username: "alice",
        password: "alice-secret-pw",
      }));
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: "item-ref",
        provider: "logins",
      });
      if (!saved.ok) throw new Error(saved.reason);
      // The same rows with the provider turned off.
      const off = new Vault(sql, {});
      await off.open({ current: KEY, previous: undefined });
      const revoked = { ...POLICY, botAccess: "none", bots: [] };
      expect(
        await off.updateBotSecret(saved.id, { name: "Forum (old)", policy: revoked }),
      ).toMatchObject({
        ok: true,
      });
      expect(off.updatePolicy(saved.id, POLICY)).toEqual({ ok: true });
      expect(
        await off.updateBotSecret(saved.id, { provider: "logins", value: "other-ref" }),
      ).toMatchObject({ ok: false, reason: 'the provider "logins" isn\'t installed' });
      expect(await off.fetchWithSecret(get(saved.id), caller())).toMatchObject({
        kind: "refused",
        reason: `Forum (old)'s provider "logins" isn't installed`,
      });
    });
  });

  it("refuses a login provider for a header secret, and a value-backed site login without a username", async () => {
    await withSql("login-provider-fit", async (sql) => {
      const { vault } = await withLoginProvider(sql, () => ({
        username: "a",
        password: "b-password",
      }));
      expect(
        await vault.saveBotSecret({
          category: "token",
          name: "Header",
          policy: {
            botAccess: "auto",
            bots: [BOT],
            hosts: [HOST],
            methods: ["GET"],
            inject: { header: "Authorization", template: "Bearer {}" },
          },
          value: "item-ref",
          provider: "logins",
        }),
      ).toEqual({
        ok: false,
        kind: "invalid",
        reason: "Logins doesn't support secrets. Replace or delete this secret in Settings → Vault",
      });
      expect(
        await vault.saveBotSecret({
          category: "site-login",
          name: "Forum",
          policy: POLICY,
          value: "a-password",
        }),
      ).toEqual({
        ok: false,
        kind: "invalid",
        reason: "a site login needs a username unless its provider supplies one",
      });
      // Moving a provider-backed login with no username back to MiPi's own value needs a username too.
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: "item-ref",
        provider: "logins",
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(
        await vault.updateBotSecret(saved.id, { provider: "mipi", value: "a-password" }),
      ).toMatchObject({
        ok: false,
        reason: "a site login needs a username unless its provider supplies one",
      });
      expect(
        await vault.updateBotSecret(saved.id, {
          provider: "mipi",
          value: "a-password",
          policy: { ...POLICY, login: { ...LOGIN, username: "jerome" } },
        }),
      ).toMatchObject({ ok: true });
    });
  });

  it("refuses a username the provider resolves that can't go into a form", async () => {
    await withSql("login-provider-bad-username", async (sql) => {
      const { vault, site } = await withLoginProvider(sql, () => ({
        username: "line\nbreak",
        password: "alice-secret-pw",
      }));
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: "item-ref",
        provider: "logins",
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(await vault.fetchWithSecret(get(saved.id), caller())).toEqual({
        kind: "refused",
        reason: "Logins returned a username MiPi can't use for Forum",
      });
      expect(site.posted).toHaveLength(0);
    });
  });
});

describe("a login provider's item must be for the site", () => {
  it("matches the host itself, a parent that counts subdomains, and a www parent as the bare domain", () => {
    const sub = (host: string) => ({ host, subdomains: true });
    const only = (host: string) => ({ host, subdomains: false });
    expect(loginSiteMatches("Forum.Example.com.", [only("forum.example.com")])).toBe(true);
    expect(loginSiteMatches("forum.example.com", [sub("example.com")])).toBe(true);
    expect(loginSiteMatches("old.reddit.com", [sub("www.reddit.com")])).toBe(true);
    expect(loginSiteMatches("reddit.com", [sub("www.reddit.com")])).toBe(true);
    expect(loginSiteMatches("forum.example.com", [only("example.com")])).toBe(false);
    expect(loginSiteMatches("evil-example.com", [sub("example.com")])).toBe(false);
    expect(loginSiteMatches("example.com.evil.net", [sub("example.com")])).toBe(false);
    expect(loginSiteMatches("example.com", [sub("forum.example.com")])).toBe(false);
    // A parent must be a domain, not a bare top-level name.
    expect(loginSiteMatches("example.com", [sub("com")])).toBe(false);
    expect(loginSiteMatches("example.com", [sub("www.com")])).toBe(false);
    expect(loginSiteMatches("example.com", [])).toBe(false);
    // Siblings don't match without a public suffix list (MIPI-114 review): old.reddit.com isn't for www.reddit.com.
    expect(loginSiteMatches("www.reddit.com", [sub("old.reddit.com")])).toBe(false);
    expect(loginSiteMatches("www.example.co.uk", [sub("old.example.co.uk")])).toBe(false);
  });

  it("refuses to sign in when the item isn't for the site, and never sends the password", async () => {
    await withSql("login-provider-wrong-site", async (sql) => {
      const site = forum(() => ({ username: "alice", password: "alice-secret-pw" }));
      const store: VaultProvider = {
        provider: "logins",
        label: "Logins",
        resolveLogin: async () => ({
          username: "alice",
          password: "alice-secret-pw",
          sites: [{ host: "bank.example.net", subdomains: true }],
        }),
      };
      const vault = new Vault(sql, {
        fetch: site.fetch,
        providers: createVaultProviders([
          {
            owner: "logins",
            registration: { provider: "logins", label: "Logins", create: () => store },
          },
        ]),
      });
      await vault.open({ current: KEY, previous: undefined });
      enableProviders(vault);
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: "item-ref",
        provider: "logins",
      });
      if (!saved.ok) throw new Error(saved.reason);
      const result = await vault.fetchWithSecret(get(saved.id), caller());
      expect(result).toEqual({
        kind: "refused",
        reason: `Logins's login item for Forum isn't for ${HOST}: add https://${HOST} to the item's websites`,
      });
      expect(JSON.stringify(result)).not.toContain("alice-secret-pw");
      expect(site.posted).toHaveLength(0);
    });
  });
});

describe("Bitwarden in the vault", () => {
  /** A vault with the Bitwarden providers (no env), a forum and a fake Bitwarden behind its fetch. */
  async function bitwardenVault(sql: SqlStorage, account: () => Account, enable = true) {
    const bw = fakeBitwarden({ orgItem: account });
    const site = forum(account);
    const providers = createVaultProviders(
      (bitwardenExtension.vaultProviders ?? []).map((registration) => ({
        owner: bitwardenExtension.name,
        registration,
      })),
      () => undefined,
    );
    const vault = new Vault(sql, {
      providers,
      fetch: async (request) =>
        request.url.startsWith(`https://${HOST}/`)
          ? site.fetch(request)
          : bw.fetcher(request.url, request),
    });
    await vault.open({ current: KEY, previous: undefined });
    if (enable) enableProviders(vault);
    return { vault, bw, site };
  }

  const FIELDS = { email: EMAIL, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };

  /** What the web Vault does: begin, derive the key from the password in the browser, finish. */
  async function connect(vault: Vault, password = PASSWORD) {
    const begun = await vault.beginProviderSetup(BITWARDEN_PROVIDER, FIELDS);
    if (!begun.ok) throw new Error(begun.reason);
    const { kdf } = begun.data;
    if (kdf.kind !== "pbkdf2-sha256") throw new Error(`unexpected ${kdf.kind}`);
    const salt = new TextDecoder().decode(fromBase64(kdf.salt)!);
    return vault.finishProviderSetup(
      BITWARDEN_PROVIDER,
      FIELDS,
      await masterKeyFor(password, salt, kdf.iterations),
    );
  }

  it("keeps old login rows and credentials readable, and canonicalizes replacements and reconnects", async () => {
    await withSql("bitwarden-legacy-login", async (sql) => {
      writeMeta(sql, { vault_stores_migrated: undefined });
      const alias = "bitwarden-login";
      const old = new Vault(sql, {
        providers: createVaultProviders([
          {
            owner: "legacy",
            registration: {
              provider: alias,
              label: "Legacy",
              create: (readEnv) => ({ ...createBitwardenProvider(readEnv), provider: alias }),
            },
          },
        ]),
      });
      await old.open({ current: KEY, previous: undefined });
      old.setProviderEnabled(alias, true);
      const saved = await old.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        provider: alias,
        value: ORG_ITEM,
      });
      if (!saved.ok) throw new Error(saved.reason);
      const aliasKey = storeKeyId(alias);
      const canonicalKey = storeKeyId(BITWARDEN_PROVIDER);
      expect(await old.saveProviderKey(aliasKey, token())).toMatchObject({ ok: true });

      const storedProvider = () =>
        sql
          .exec<{ provider: string }>(
            `SELECT provider FROM ${VAULT_ITEMS_TABLE} WHERE id = ?`,
            saved.id,
          )
          .one().provider;
      const { vault } = await bitwardenVault(
        sql,
        () => ({
          username: "alice",
          password: "test-password",
        }),
        false,
      );
      expect(readMeta(sql).vault_stores_enabled).toBe('["bitwarden"]');
      expect(vault.installedProviders()[1]).toMatchObject({
        id: BITWARDEN_PROVIDER,
        enabled: true,
        setup: { connected: true },
      });
      expect(storedProvider()).toBe(alias);
      expect(vault.listBotSecrets()).toEqual([
        expect.objectContaining({ provider: BITWARDEN_PROVIDER }),
      ]);
      expect(await vault.providerChoices(BITWARDEN_PROVIDER, "login")).toMatchObject({ ok: true });
      expect(await vault.fetchWithSecret(get(saved.id), caller())).toMatchObject({
        kind: "response",
        body: `hello alice, your password is [REDACTED:${saved.id}]`,
      });
      expect(
        await vault.updateBotSecret(saved.id, { provider: BITWARDEN_PROVIDER, name: "Work" }),
      ).toMatchObject({ ok: true });
      expect(storedProvider()).toBe(alias);
      expect(await vault.updateBotSecret(saved.id, { value: ORG_ITEM })).toMatchObject({
        ok: true,
      });
      expect(storedProvider()).toBe(BITWARDEN_PROVIDER);

      expect(await vault.saveProviderKey(canonicalKey, token())).toMatchObject({ ok: true });
      expect(await vault.saveProviderKey(aliasKey, "unusable-legacy-credential")).toMatchObject({
        ok: true,
      });
      expect(await vault.providerChoices(BITWARDEN_PROVIDER, "login")).toMatchObject({ ok: true });
      expect(await connect(vault)).toMatchObject({ ok: true });
      expect(await vault.providerKey(canonicalKey)).toBe(token());
      expect(await vault.providerKey(aliasKey)).toBeUndefined();

      expect(await vault.saveProviderKey(aliasKey, token())).toMatchObject({ ok: true });
      expect(vault.disconnectProvider(BITWARDEN_PROVIDER)).toMatchObject({ ok: true });
      expect(await vault.providerKey(canonicalKey)).toBeUndefined();
      expect(await vault.providerKey(aliasKey)).toBeUndefined();
    });
  });

  it("clears a stale automatic enable once and refuses retired header secrets before fetching", async () => {
    await withSql("bitwarden-retired-header", async (sql) => {
      writeMeta(sql, { vault_stores_migrated: undefined });
      const legacy = new Vault(sql, {
        providers: createVaultProviders([
          {
            owner: "legacy",
            registration: {
              provider: BITWARDEN_PROVIDER,
              label: "Bitwarden",
              create: () => ({
                provider: BITWARDEN_PROVIDER,
                label: "Bitwarden",
                resolve: async () => "legacy-secret",
              }),
            },
          },
        ]),
      });
      await legacy.open({ current: KEY, previous: undefined });
      writeMeta(sql, { vault_stores_enabled: '["bitwarden","unrelated"]' });
      const { login: _login, ...basePolicy } = POLICY;
      const saved = await legacy.saveBotSecret({
        category: "token",
        name: "Legacy API key",
        policy: { ...basePolicy, inject: { header: "Authorization", template: "Bearer {}" } },
        provider: BITWARDEN_PROVIDER,
        value: NOTE_ITEM,
      });
      if (!saved.ok) throw new Error(saved.reason);
      let sent = 0;
      const open = async () => {
        const vault = new Vault(sql, {
          providers: composeMipi().vaultProviders,
          fetch: async () => {
            sent++;
            return new Response("unexpected request");
          },
        });
        await vault.open({ current: KEY, previous: undefined });
        return vault;
      };
      const vault = await open();
      expect(readMeta(sql).vault_stores_enabled).toBe('["unrelated"]');
      expect(vault.installedProviders()[1]).toMatchObject({
        enabled: false,
        setup: { connected: false },
      });
      expect(await vault.fetchWithSecret(get(saved.id), caller())).toEqual({
        kind: "refused",
        reason:
          "Legacy API key comes from Bitwarden, which is turned off. Turn it on or replace the item in Settings → Vault",
      });
      expect(await vault.updateBotSecret(saved.id, { name: "Old API key" })).toMatchObject({
        ok: true,
        data: { item: { name: "Old API key", provider: BITWARDEN_PROVIDER } },
      });
      const policy = vault.botSecret(saved.id)!.policy;
      expect(vault.updatePolicy(saved.id, { ...policy, methods: ["HEAD"] })).toEqual({ ok: true });
      expect(vault.setProviderEnabled(BITWARDEN_PROVIDER, true)).toMatchObject({ ok: true });
      const reopened = await open();
      expect(reopened.installedProviders()[1]).toMatchObject({
        enabled: true,
        setup: { connected: false },
      });
      expect(
        await reopened.fetchWithSecret({ ...get(saved.id), method: "HEAD" }, caller()),
      ).toEqual({
        kind: "refused",
        reason:
          "Bitwarden couldn't resolve Old API key: it isn't connected yet: in Settings → Vault, connect Bitwarden. Check or replace the item in Settings → Vault",
      });
      expect(sent).toBe(0);
    });
  });

  it("connects from the Vault, then signs in to a site with an organization item's login, read fresh each sign-in", async () => {
    await withSql("bitwarden-login-vault", async (sql) => {
      let account: Account = { username: "alice", password: "alice-pw-123456" };
      const { vault, bw, site } = await bitwardenVault(sql, () => account);
      const listed = () =>
        vault
          .installedProviders()
          .map(({ id, secrets, logins, setup }) => [id, secrets, logins, setup?.connected]);
      expect(listed()).toEqual([
        ["mipi", true, false, undefined],
        [BITWARDEN_PROVIDER, true, true, false],
      ]);
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Reddit (alice)",
        policy: POLICY,
        value: ORG_ITEM,
        provider: BITWARDEN_PROVIDER,
      });
      if (!saved.ok) throw new Error(saved.reason);
      const before = await vault.fetchWithSecret(get(saved.id), caller());
      expect(before).toMatchObject({ kind: "refused" });
      expect(JSON.stringify(before)).toMatch(/isn't connected yet/);

      expect(await connect(vault, "wrong horse")).toMatchObject({
        ok: false,
        reason: "the master password or email is wrong",
      });
      expect(await connect(vault)).toMatchObject({ ok: true });
      expect(listed()[1]).toEqual([BITWARDEN_PROVIDER, true, true, true]);
      expect(JSON.stringify(vault.readAudit())).not.toContain(CLIENT_SECRET);

      expect(await vault.fetchWithSecret(get(saved.id), caller())).toMatchObject({
        kind: "response",
        body: `hello alice, your password is [REDACTED:${saved.id}]`,
      });
      await vault.fetchWithSecret(get(saved.id), caller());
      // Read on every use, but the site's session is kept while nothing changed.
      expect(bw.calls).toMatchObject({ login: 3, profile: 1, item: 2 });
      expect(site.posted).toHaveLength(1);
      account = { username: "alice", password: "changed-in-bitwarden" };
      await vault.fetchWithSecret(get(saved.id), caller());
      expect(site.posted).toHaveLength(2);

      expect(vault.disconnectProvider(BITWARDEN_PROVIDER)).toMatchObject({ ok: true });
      expect(listed()[1]).toEqual([BITWARDEN_PROVIDER, true, true, false]);
      account = { username: "alice", password: "changed-again" };
      const after = await vault.fetchWithSecret(get(saved.id), caller());
      expect(after).toMatchObject({ kind: "refused" });
      expect(JSON.stringify(after)).toMatch(/isn't connected yet/);
    });
  });

  it("sends a Secure Note as a header secret, read fresh each time, through the same policy and scrubbing (MIPI-125)", async () => {
    await withSql("bitwarden-secret-vault", async (sql) => {
      let note = `${API_KEY}\n`;
      const sent: (string | null)[] = [];
      const bw = fakeBitwarden({ note: () => note });
      const vault = new Vault(sql, {
        providers: composeMipi().vaultProviders,
        fetch: async (request) => {
          if (!request.url.startsWith(`https://${HOST}/`)) return bw.fetcher(request.url, request);
          sent.push(request.headers.get("authorization"));
          return new Response(`you sent ${request.headers.get("authorization")}`);
        },
      });
      await vault.open({ current: KEY, previous: undefined });
      enableProviders(vault);
      expect(await connect(vault)).toMatchObject({ ok: true });
      const { login: _login, ...basePolicy } = POLICY;
      const save = async (name: string, value: string) => {
        const saved = await vault.saveBotSecret({
          category: "token",
          name,
          policy: { ...basePolicy, inject: { header: "Authorization", template: "Bearer {}" } },
          provider: BITWARDEN_PROVIDER,
          value,
        });
        if (!saved.ok) throw new Error(saved.reason);
        return saved.id;
      };
      const id = await save("Example API", ORG_NOTE);
      const first = await vault.fetchWithSecret(get(id), caller());
      expect(first).toMatchObject({ kind: "response" });
      expect(JSON.stringify(first)).toContain(`[REDACTED:${id}]`);
      expect(JSON.stringify(first)).not.toContain(API_KEY);
      note = "rotated-in-bitwarden";
      const rotated = await vault.fetchWithSecret(get(id), caller());
      expect(JSON.stringify(rotated)).not.toContain(note);
      expect(sent).toEqual([`Bearer ${API_KEY}`, "Bearer rotated-in-bitwarden"]);

      // MiPi's own policy still decides where it goes, before Bitwarden is asked.
      const reads = bw.calls.item;
      expect(
        await vault.fetchWithSecret({ ...get(id), url: "https://other.example.net/" }, caller()),
      ).toMatchObject({ kind: "refused" });
      expect(bw.calls.item).toBe(reads);

      for (const [text, reason] of [
        ["first-line-key\nsecond-line", /has more than one line/],
        ["short", /shorter than 8 characters/],
      ] as const) {
        note = text;
        const refused = await vault.fetchWithSecret(get(id), caller());
        expect(refused).toMatchObject({ kind: "refused", reason: expect.stringMatching(reason) });
        expect(JSON.stringify(refused)).not.toContain("first-line-key");
      }
      // A login item is never sent as a header.
      const wrong = await save("Wrong item", ORG_ITEM);
      expect(await vault.fetchWithSecret(get(wrong), caller())).toMatchObject({
        kind: "refused",
        reason: expect.stringMatching(/isn't a Secure Note/),
      });
      expect(sent).toHaveLength(2);
    });
  });

  it("refuses an item whose websites don't name the site, before signing in", async () => {
    await withSql("bitwarden-login-wrong-site", async (sql) => {
      const account = { username: "alice", password: "alice-pw-123456" };
      const bw = fakeBitwarden({
        orgItem: () => account,
        orgUris: [
          { uri: "https://www.reddit.com/", match: null },
          { uri: `https://${HOST}/.*`, match: 4 },
        ],
      });
      const site = forum(() => account);
      const vault = new Vault(sql, {
        providers: createVaultProviders(
          (bitwardenExtension.vaultProviders ?? []).map((registration) => ({
            owner: bitwardenExtension.name,
            registration,
          })),
          () => undefined,
        ),
        fetch: async (request) =>
          request.url.startsWith(`https://${HOST}/`)
            ? site.fetch(request)
            : bw.fetcher(request.url, request),
      });
      await vault.open({ current: KEY, previous: undefined });
      enableProviders(vault);
      vault.setProviderEnabled(BITWARDEN_PROVIDER, true);
      expect(await connect(vault)).toMatchObject({ ok: true });
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: ORG_ITEM,
        provider: BITWARDEN_PROVIDER,
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(await vault.fetchWithSecret(get(saved.id), caller())).toMatchObject({
        kind: "refused",
        reason: `Bitwarden's login item for Forum isn't for ${HOST}: add https://${HOST} to the item's websites`,
      });
      expect(site.posted).toHaveLength(0);
    });
  });

  it("forgets its login on Disconnect, so a later use logs in again", async () => {
    const provider = createBitwardenProvider(() => undefined);
    const bw = fakeBitwarden();
    await provider.resolveLogin!(OWN_ITEM, bw.fetcher, token());
    await provider.resolveLogin!(OWN_ITEM, bw.fetcher, token());
    expect(bw.calls.login).toBe(1);
    provider.setup?.forget?.();
    await provider.resolveLogin!(OWN_ITEM, bw.fetcher, token());
    expect(bw.calls.login).toBe(2);
    // No stored credential drops the cached login too.
    await expect(provider.resolveLogin!(OWN_ITEM, bw.fetcher)).rejects.toThrow(/isn't connected/);
    await provider.resolveLogin!(OWN_ITEM, bw.fetcher, token());
    expect(bw.calls.login).toBe(3);
  });

  it("refuses to connect with a missing field, an unknown provider, or while locked", async () => {
    await withSql("bitwarden-login-connect-refusals", async (sql) => {
      const { vault, bw } = await bitwardenVault(sql, () => ({ username: "a", password: "b" }));
      expect(
        await vault.beginProviderSetup(BITWARDEN_PROVIDER, {
          email: EMAIL,
          clientId: CLIENT_ID,
        }),
      ).toMatchObject({ ok: false, kind: "invalid" });
      expect(
        await vault.beginProviderSetup(BITWARDEN_PROVIDER, { ...FIELDS, password: PASSWORD }),
      ).toMatchObject({ ok: false, kind: "invalid" });
      expect(await vault.beginProviderSetup("mipi", {})).toMatchObject({ ok: false });
      expect(vault.disconnectProvider("nope")).toMatchObject({ ok: false, kind: "missing" });
      expect(bw.calls.prelogin).toBe(0);
      const locked = new Vault(sql, {});
      const key = new Uint8Array(32).fill(1);
      expect(await locked.finishProviderSetup(BITWARDEN_PROVIDER, FIELDS, key)).toMatchObject({
        ok: false,
        kind: "locked",
      });
      expect(key.every((byte) => byte === 0)).toBe(true);
    });
  });

  it("stays off until turned on in Settings, and refuses its rows while off", async () => {
    await withSql("bitwarden-login-switch", async (sql) => {
      const { vault, bw } = await bitwardenVault(sql, () => ({
        username: "alice",
        password: "alice-pw-123456",
      }));
      expect(await connect(vault)).toMatchObject({ ok: true });
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Reddit",
        policy: {
          ...POLICY,
          hosts: ["www.reddit.com"],
          login: { ...LOGIN, action: "https://www.reddit.com/login" },
        },
        value: ORG_ITEM,
        provider: BITWARDEN_PROVIDER,
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(vault.setProviderEnabled(BITWARDEN_PROVIDER, false)).toMatchObject({ ok: true });
      const info = () => {
        const provider = vault.installedProviders().find(({ id }) => id === BITWARDEN_PROVIDER);
        return { enabled: provider?.enabled, ...provider?.setup };
      };
      // Off keeps the stored connection, so turning it back on needs no new Connect.
      expect(info()).toMatchObject({ enabled: false, connected: true, choices: true });
      const refused = await vault.fetchWithSecret(
        { ...get(saved.id), url: "https://www.reddit.com/me" },
        caller(),
      );
      expect(refused).toMatchObject({ kind: "refused" });
      expect(JSON.stringify(refused)).toMatch(
        /turned off. Turn it on or replace the item in Settings/,
      );
      expect(await vault.beginProviderSetup(BITWARDEN_PROVIDER, FIELDS)).toMatchObject({
        ok: false,
        reason: "Turn Bitwarden on in Settings → Vault first",
      });
      expect(await vault.providerChoices(BITWARDEN_PROVIDER, "login")).toMatchObject({ ok: false });
      const logins = bw.calls.login;
      expect(vault.setProviderEnabled(BITWARDEN_PROVIDER, true)).toMatchObject({ ok: true });
      expect(info()).toMatchObject({ enabled: true, connected: true });
      // Turning it off dropped the login held in memory: the next use logs in again.
      await vault.providerChoices(BITWARDEN_PROVIDER, "login");
      expect(bw.calls.login).toBe(logins + 1);
      expect(vault.setProviderEnabled("mipi", true)).toMatchObject({ ok: false, kind: "missing" });
    });
  });

  it("lists the account's logins by name and username to pick from, never a password", async () => {
    await withSql("bitwarden-login-choices", async (sql) => {
      const { vault, bw } = await bitwardenVault(sql, () => ({
        username: "alice",
        password: "alice-pw-123456",
      }));
      expect(await vault.providerChoices(BITWARDEN_PROVIDER, "login")).toMatchObject({
        ok: false,
        reason: "Connect Bitwarden in Vault first",
      });
      expect(await connect(vault)).toMatchObject({ ok: true });
      const listed = await vault.providerChoices(BITWARDEN_PROVIDER, "login");
      expect(listed).toEqual({
        ok: true,
        data: {
          choices: [
            { reference: OWN_ITEM, label: "Forum", detail: "bob@example.com" },
            { reference: ORG_ITEM, label: "Reddit", detail: "alice", site: "www.reddit.com" },
          ],
        },
      });
      expect(JSON.stringify(listed)).not.toContain("alice-pw-123456");
      expect(bw.calls.list).toBe(1);
      expect(await vault.providerChoices("mipi", "secret")).toMatchObject({
        ok: false,
        kind: "missing",
      });
    });
  });
});
