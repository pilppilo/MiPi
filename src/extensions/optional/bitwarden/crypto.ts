/**
 * Bitwarden Secrets Manager's client-side crypto (MIPI-77), in Web Crypto only, written from the protocol (Bitwarden's
 * SDK is GPL-3.0 or its own licence, so none of its code is used here):
 *
 * - A machine account's access token is `0.<access token id>.<client secret>:<base64 16-byte seed>`.
 * - The seed derives a 64-byte key with HKDF-SHA-256 (salt `bitwarden-accesstoken`, info `sm-access-token`): bytes
 *   0–32 are the AES key, 32–64 the HMAC key. The seed is never sent.
 * - The login answer's `encrypted_payload`, and each secret's `value`, are EncStrings of type 2:
 *   `2.<iv>|<ciphertext>|<mac>`, AES-256-CBC (PKCS7) with HMAC-SHA-256 over `iv ‖ ciphertext`, checked first.
 * - The payload is `{ "encryptionKey": <base64 64-byte organization key> }`, split the same way.
 *
 * No Pi imports and no core state: `client.ts` drives it. Errors say what was wrong, never with the bytes involved.
 */
import { fromBase64 } from "../../../lib/vault-key.ts";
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

/** An AES-256-CBC key and its HMAC-SHA-256 key. */
export interface EncKeys {
  readonly enc: CryptoKey;
  readonly mac: CryptoKey;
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
async function importKeys(raw: Uint8Array<ArrayBuffer>): Promise<EncKeys> {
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
    throw new VaultProviderError("Bitwarden's data didn't verify with this access token");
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
