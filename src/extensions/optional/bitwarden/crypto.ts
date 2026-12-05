/**
 * Bitwarden's client-side crypto, in Web Crypto only, written from the protocol (Bitwarden's SDK is GPL-3.0 or its own
 * licence, so none of its code is used here).
 *
 * Secrets Manager (MIPI-77):
 *
 * - A machine account's access token is `0.<access token id>.<client secret>:<base64 16-byte seed>`.
 * - The seed derives a 64-byte key with HKDF-SHA-256 (salt `bitwarden-accesstoken`, info `sm-access-token`): bytes
 *   0–32 are the AES key, 32–64 the HMAC key. The seed is never sent.
 * - The login answer's `encrypted_payload`, and each secret's `value`, are EncStrings of type 2:
 *   `2.<iv>|<ciphertext>|<mac>`, AES-256-CBC (PKCS7) with HMAC-SHA-256 over `iv ‖ ciphertext`, checked first.
 * - The payload is `{ "encryptionKey": <base64 64-byte organization key> }`, split the same way.
 *
 * Password Manager (MIPI-112):
 *
 * - The owner connects the account in the web Vault. The browser derives the master key from the master password
 *   (PBKDF2-SHA-256 or Argon2id, as the account's prelogin says), so the password never leaves it and the Worker runs
 *   no KDF (Web Crypto has no Argon2id, and PBKDF2 at Bitwarden's iteration counts costs too much CPU). The Worker
 *   stretches the master key with HKDF-Expand (info `enc` and `mac`, 32 bytes each) and opens the login answer's `Key`,
 *   the 64-byte user key as a type-2 EncString.
 * - The credential MiPi stores is `pm1:user.<uuid>:<client secret>:<base64 64-byte user key>`: the dedicated account's
 *   personal API key plus its user key.
 * - The account's RSA private key (PKCS#8) is a type-2 EncString under the user key. An organization's key is a type-4
 *   EncString (RSA-OAEP with SHA-1) under that private key, and opens to a 64-byte `enc ‖ mac` key.
 * - A login item's fields are type-2 EncStrings under its organization's key (or the user key for an item the account
 *   owns), or under the item's own key when it has one, itself a type-2 EncString under that key.
 *
 * No Pi imports and no core state: `client.ts` drives it. Errors say what was wrong, never with the bytes involved.
 */
import { fromBase64, toBase64 } from "../../../lib/vault-key.ts";
import { VaultProviderError } from "../../../agent/vault-connector.ts";

/** A parsed access token. `seed` is the 16-byte key material; it never leaves this extension. */
export interface AccessToken {
  readonly id: string;
  readonly secret: string;
  readonly seed: Uint8Array<ArrayBuffer>;
}

export type ParsedToken =
  | { readonly kind: "ok"; readonly token: AccessToken }
  | { readonly kind: "bad"; readonly reason: string };

/** A Web Crypto key, named through `crypto.subtle` so the type resolves under both the Worker's and Node's types. */
export type WebCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** An AES-256-CBC key and its HMAC-SHA-256 key. */
export interface EncKeys {
  readonly enc: WebCryptoKey;
  readonly mac: WebCryptoKey;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (text: string): boolean => UUID.test(text);

const te = new TextEncoder();

/** Standard base64 with or without padding (Bitwarden accepts both for the seed). */
function base64(text: string): Uint8Array<ArrayBuffer> | undefined {
  return fromBase64(text + "=".repeat((4 - (text.length % 4)) % 4));
}

/** Reads an access token. The reason never repeats any part of it. */
export function parseAccessToken(raw: string): ParsedToken {
  const bad = (reason: string): ParsedToken => ({ kind: "bad", reason });
  const text = raw.trim();
  const colon = text.indexOf(":");
  if (colon < 0) return bad("the access token has no key part");
  const parts = text.slice(0, colon).split(".");
  if (parts.length !== 3) return bad("the access token has the wrong number of parts");
  const [version, id, secret] = parts as [string, string, string];
  if (version !== "0") return bad("the access token is an unknown version");
  if (!isUuid(id)) return bad("the access token's id isn't a UUID");
  if (secret === "") return bad("the access token has no client secret");
  const seed = base64(text.slice(colon + 1));
  if (seed === undefined) return bad("the access token's key isn't base64");
  if (seed.length !== 16) {
    seed.fill(0);
    return bad("the access token's key isn't 16 bytes");
  }
  return { kind: "ok", token: { id: id.toLowerCase(), secret, seed } };
}

/** Imports a 64-byte `enc ‖ mac` key and zeroes the bytes (views, not copies, so the one fill wipes them all). */
export async function importKeys(raw: Uint8Array<ArrayBuffer>): Promise<EncKeys> {
  try {
    const [enc, mac] = await Promise.all([
      crypto.subtle.importKey("raw", raw.subarray(0, 32), "AES-CBC", false, ["decrypt"]),
      crypto.subtle.importKey(
        "raw",
        raw.subarray(32, 64),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      ),
    ]);
    return { enc, mac };
  } finally {
    raw.fill(0);
  }
}

/** The access token's own key, from its seed. */
export async function deriveAccessTokenKey(seed: Uint8Array<ArrayBuffer>): Promise<EncKeys> {
  const material = await crypto.subtle.importKey("raw", seed, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: te.encode("bitwarden-accesstoken"),
      info: te.encode("sm-access-token"),
    },
    material,
    512,
  );
  return importKeys(new Uint8Array(bits));
}

/**
 * The plaintext of a type-2 EncString. Every other type (0 has no MAC; 7 is COSE, which Web Crypto can't open) and
 * any wrong length refuse; the MAC is checked before anything is decrypted.
 */
export async function decryptEncString(
  encString: string,
  keys: EncKeys,
): Promise<Uint8Array<ArrayBuffer>> {
  const dot = encString.indexOf(".");
  const type = dot < 0 ? "" : encString.slice(0, dot);
  if (type !== "2") {
    throw new VaultProviderError(
      type === "7"
        ? "Bitwarden used a newer key type (COSE) MiPi can't read yet"
        : "Bitwarden sent data in a format MiPi doesn't accept",
    );
  }
  const parts = encString.slice(dot + 1).split("|");
  if (parts.length !== 3) throw new VaultProviderError("Bitwarden sent malformed encrypted data");
  const [iv, data, mac] = parts.map(base64);
  if (
    iv?.length !== 16 ||
    mac?.length !== 32 ||
    data === undefined ||
    data.length === 0 ||
    data.length % 16 !== 0
  ) {
    throw new VaultProviderError("Bitwarden sent malformed encrypted data");
  }
  const signed = new Uint8Array(iv.length + data.length);
  signed.set(iv);
  signed.set(data, iv.length);
  if (!(await crypto.subtle.verify("HMAC", keys.mac, mac, signed))) {
    throw new VaultProviderError("Bitwarden's data didn't verify with its key");
  }
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, keys.enc, data));
  } catch {
    throw new VaultProviderError("Bitwarden's data didn't decrypt");
  }
}

/** A type-2 EncString as UTF-8 text. */
export async function decryptText(encString: string, keys: EncKeys): Promise<string> {
  const bytes = await decryptEncString(encString, keys);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new VaultProviderError("Bitwarden's value isn't text");
  } finally {
    bytes.fill(0);
  }
}

/** The organization's key, from the login answer's `encrypted_payload`. Only a 64-byte AES-CBC-HMAC key is taken. */
export async function openEncryptedPayload(payload: string, keys: EncKeys): Promise<EncKeys> {
  const bytes = await decryptEncString(payload, keys);
  let encoded: unknown;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    encoded =
      typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>).encryptionKey
        : undefined;
  } catch {
    encoded = undefined;
  } finally {
    bytes.fill(0);
  }
  const raw = typeof encoded === "string" ? base64(encoded) : undefined;
  if (raw === undefined) throw new VaultProviderError("Bitwarden's login answer has no key");
  if (raw.length !== 64) {
    raw.fill(0);
    throw new VaultProviderError(
      raw.length > 64
        ? "Bitwarden used a newer key type (COSE) MiPi can't read yet"
        : "Bitwarden's organization key has an unexpected length",
    );
  }
  return importKeys(raw);
}

// ---- Password Manager (MIPI-112) ----

/** A parsed login token. `userKey` is the 64-byte user key; it never leaves this extension. */
export interface LoginToken {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly userKey: Uint8Array<ArrayBuffer>;
}

export type ParsedLoginToken =
  | { readonly kind: "ok"; readonly token: LoginToken }
  | { readonly kind: "bad"; readonly reason: string };

export const CLIENT_ID = /^user\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads a login token. The reason never repeats any part of it. */
export function parseLoginToken(raw: string): ParsedLoginToken {
  const bad = (reason: string): ParsedLoginToken => ({ kind: "bad", reason });
  const parts = raw.trim().split(":");
  if (parts[0] !== "pm1") return bad("the login token is an unknown version (expected pm1)");
  if (parts.length !== 4) return bad("the login token has the wrong number of parts");
  const [, clientId, clientSecret, key] = parts as [string, string, string, string];
  if (!CLIENT_ID.test(clientId)) return bad("the login token's client id isn't user.<uuid>");
  if (clientSecret === "") return bad("the login token has no client secret");
  const userKey = base64(key);
  if (userKey === undefined) return bad("the login token's key isn't base64");
  if (userKey.length !== 64) {
    userKey.fill(0);
    return bad("the login token's key isn't 64 bytes");
  }
  return { kind: "ok", token: { clientId: clientId.toLowerCase(), clientSecret, userKey } };
}

/** A 64-byte `enc ‖ mac` key wrapped as a type-2 EncString under `keys` (an item's own key). */
export async function openWrappedKey(encString: string, keys: EncKeys): Promise<EncKeys> {
  const raw = await decryptEncString(encString, keys);
  if (raw.length !== 64) {
    raw.fill(0);
    throw new VaultProviderError("Bitwarden's item key has an unexpected length");
  }
  return importKeys(raw);
}

/** The account's RSA private key, from its type-2 EncString under the user key. */
export async function openPrivateKey(encString: string, userKeys: EncKeys): Promise<WebCryptoKey> {
  const der = await decryptEncString(encString, userKeys);
  try {
    return await crypto.subtle.importKey("pkcs8", der, { name: "RSA-OAEP", hash: "SHA-1" }, false, [
      "decrypt",
    ]);
  } catch {
    throw new VaultProviderError("Bitwarden's account private key didn't import");
  } finally {
    der.fill(0);
  }
}

/**
 * An organization's 64-byte key, from its type-4 EncString (`4.<base64>`, RSA-2048-OAEP with SHA-1) under the
 * account's private key. Other types refuse.
 */
export async function openOrganizationKey(
  encString: string,
  privateKey: WebCryptoKey,
): Promise<EncKeys> {
  const dot = encString.indexOf(".");
  const type = dot < 0 ? "" : encString.slice(0, dot);
  if (type !== "4") {
    throw new VaultProviderError(
      "Bitwarden sent an organization key in a format MiPi doesn't accept",
    );
  }
  const data = base64(encString.slice(dot + 1));
  if (data === undefined || data.length === 0) {
    throw new VaultProviderError("Bitwarden sent a malformed organization key");
  }
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = new Uint8Array(await crypto.subtle.decrypt({ name: "RSA-OAEP" }, privateKey, data));
  } catch {
    throw new VaultProviderError("Bitwarden's organization key didn't decrypt");
  }
  if (raw.length !== 64) {
    raw.fill(0);
    throw new VaultProviderError(
      raw.length > 64
        ? "Bitwarden used a newer key type (COSE) MiPi can't read yet"
        : "Bitwarden's organization key has an unexpected length",
    );
  }
  return importKeys(raw);
}

/** The stretched master key (`enc ‖ mac`): HKDF-Expand of the 32-byte master key, one block each. Zeroes the input. */
export async function stretchMasterKey(masterKey: Uint8Array<ArrayBuffer>): Promise<EncKeys> {
  try {
    if (masterKey.length !== 32) throw new VaultProviderError("the derived key isn't 32 bytes");
    const prk = await crypto.subtle.importKey(
      "raw",
      masterKey,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const block = async (info: string) =>
      new Uint8Array(
        await crypto.subtle.sign("HMAC", prk, new Uint8Array([...te.encode(info), 1])),
      );
    const raw = new Uint8Array(64);
    const enc = await block("enc");
    const mac = await block("mac");
    raw.set(enc);
    raw.set(mac, 32);
    // The two blocks are copies: wipe them, as `importKeys` wipes `raw`.
    enc.fill(0);
    mac.fill(0);
    return importKeys(raw);
  } finally {
    masterKey.fill(0);
  }
}

/** The 64-byte user key from the login answer's `Key`, under the stretched master key. A wrong password fails the MAC. */
export async function unwrapUserKey(
  encString: string,
  stretched: EncKeys,
): Promise<Uint8Array<ArrayBuffer>> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await decryptEncString(encString, stretched);
  } catch (error) {
    throw error instanceof VaultProviderError && /verify/.test(error.message)
      ? new VaultProviderError("the master password or email is wrong")
      : error;
  }
  if (raw.length !== 64) {
    raw.fill(0);
    throw new VaultProviderError("the account's user key is a newer type MiPi can't use yet");
  }
  return raw;
}

/** The stored credential, in the form `parseLoginToken` reads. */
export function loginToken(clientId: string, clientSecret: string, userKey: Uint8Array): string {
  return `pm1:${clientId}:${clientSecret}:${toBase64(userKey)}`;
}
