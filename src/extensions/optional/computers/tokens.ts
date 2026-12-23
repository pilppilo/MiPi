/**
 * The relay's credentials (MIPI-153). Plain Web Crypto, so the Worker's edge and the agent share them.
 *
 * - **Access token:** `mpa1.<payload>.<signature>`, HMAC-SHA256 over the first two parts with a key derived from the
 *   lane's `MIPI_VAULT_KEY` (HKDF-SHA256, info `mipi-pc-token:v1`), so the relay needs no secret of its own. The
 *   payload names the machine (`s`), its grant (`g`) and the expiry (`e`, seconds). The edge checks the signature and
 *   expiry before it wakes the agent; the agent checks again and that the grant is still current, so a revoke takes
 *   effect at once.
 * - **Refresh token:** 32 random bytes, stored only as a SHA-256 hash. Rotated on each use. Not signed, so rotating the
 *   key only makes machines refresh, never re-pair.
 * - **Pairing code:** 20 random base32 characters (100 bits), stored only as a hash, single use, 15 minutes.
 */
import { parseVaultKey } from "../../../lib/vault-key.ts";
import type { ReadEnv } from "../../../agent/pi/models.ts";

/** The lane's key the signing key is derived from: the vault's, so turning computers on needs no secret of its own. */
export const TOKEN_KEY_BINDING = "MIPI_VAULT_KEY";
/** HKDF's info for the signing key: a key derived for nothing else. */
const TOKEN_KEY_INFO = "mipi-pc-token:v1";
/** An access token lasts an hour; pi-env refreshes it 5 minutes before. */
export const ACCESS_TTL_SECONDS = 3600;
/** A refresh token lasts 90 days from its last use. */
export const REFRESH_TTL_MS = 90 * 24 * 3600_000;
/** A pairing code lasts 15 minutes. */
export const CODE_TTL_MS = 15 * 60_000;

const ACCESS_PREFIX = "mpa1";
const encoder = new TextEncoder();

/** The relay's key: unset (the relay is off), invalid (refused, never used), or the HMAC key. */
export type TokenKey =
  | { readonly kind: "off" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "key"; readonly key: CryptoKey };

export function relayKeyProblem(key: TokenKey): string | undefined {
  switch (key.kind) {
    case "key":
      return undefined;
    case "invalid":
      return `${key.reason}: the relay is off`;
    case "off":
      return `The relay is off: computers need ${TOKEN_KEY_BINDING} set on this lane (docs/computers.md)`;
    default: {
      const _: never = key;
      return _;
    }
  }
}

/**
 * The HMAC key, derived from the lane's vault key. A vault key rotation changes it: tokens signed with the old one are
 * refused with `401`, and pi-env refreshes with its refresh token, which is no signature (a hash in the store).
 */
async function deriveTokenKey(bytes: Uint8Array): Promise<CryptoKey> {
  // A copy for importKey, zeroed once imported, as the vault and the browser profile do.
  const copy = new Uint8Array(bytes);
  let material: CryptoKey;
  try {
    material = await crypto.subtle.importKey("raw", copy, "HKDF", false, ["deriveKey"]);
  } finally {
    copy.fill(0);
  }
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: encoder.encode(TOKEN_KEY_INFO),
    },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** Reads the lane's vault key and derives the relay's signing key from it. */
export async function tokenKey(readEnv: ReadEnv): Promise<TokenKey> {
  const parsed = parseVaultKey(readEnv(TOKEN_KEY_BINDING), TOKEN_KEY_BINDING);
  switch (parsed.kind) {
    case "unset":
      return { kind: "off" };
    case "invalid":
      return { kind: "invalid", reason: parsed.reason };
    case "key":
      return { kind: "key", key: await deriveTokenKey(parsed.bytes) };
    default: {
      const _: never = parsed;
      throw new Error("Unknown key state");
    }
  }
}

/** What an access token says. */
export interface AccessClaims {
  /** The machine's server id. */
  readonly serverId: string;
  /** The grant it was issued under: revoking the grant ends it. */
  readonly grantId: string;
  /** Expiry, seconds since the epoch. */
  readonly expiresAt: number;
}

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const padded = text.replaceAll("-", "+").replaceAll("_", "/");
  try {
    const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return undefined;
  }
}

/** Signs an access token. */
export async function signAccess(key: CryptoKey, claims: AccessClaims): Promise<string> {
  const payload = base64url(
    encoder.encode(JSON.stringify({ s: claims.serverId, g: claims.grantId, e: claims.expiresAt })),
  );
  const signed = `${ACCESS_PREFIX}.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signed)));
  return `${signed}.${base64url(signature)}`;
}

/**
 * The claims of an access token whose signature is the lane's and which hasn't expired at `now` (ms); undefined for
 * anything else. The signature is checked before the payload is read.
 */
export async function verifyAccess(
  key: CryptoKey,
  token: string,
  now: number = Date.now(),
): Promise<AccessClaims | undefined> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== ACCESS_PREFIX) return undefined;
  const signature = fromBase64url(parts[2]!);
  if (signature === undefined) return undefined;
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    encoder.encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) return undefined;
  const payload = fromBase64url(parts[1]!);
  if (payload === undefined) return undefined;
  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return undefined;
  }
  // Signed by this lane, so well-formed; still checked, since a key may outlive a format.
  if (typeof claims !== "object" || claims === null) return undefined;
  const { s, g, e } = claims as Record<string, unknown>;
  if (typeof s !== "string" || typeof g !== "string" || typeof e !== "number") return undefined;
  if (e * 1000 <= now) return undefined;
  return { serverId: s, grantId: g, expiresAt: e };
}

/** The bearer token of a request, or undefined. */
export function bearer(request: Request): string | undefined {
  const header = request.headers.get("Authorization");
  if (header === null || !header.startsWith("Bearer ")) return undefined;
  const token = header.slice("Bearer ".length).trim();
  return token.length === 0 || token.length > 1024 ? undefined : token;
}

/** `bytes` random bytes. */
const random = (bytes: number): Uint8Array<ArrayBuffer> =>
  crypto.getRandomValues(new Uint8Array(bytes));

/** A new refresh token. */
export const newRefreshToken = (): string => `mpr1_${base64url(random(32))}`;

/** What `newRefreshToken` makes, so the edge can tell any other text was never one of MiPi's. */
export const REFRESH_TOKEN = /^mpr1_[A-Za-z0-9_-]{43}$/;

/** The device code is private to the waiting daemon. Its shorter user code is typed by the owner. */
export const newDeviceCode = (): string => base64url(random(32));

export function newUserCode(): string {
  const characters = [...random(8)].map((byte) => CODE_ALPHABET[byte & 31]!);
  return [characters.slice(0, 4).join(""), characters.slice(4).join("")].join("-");
}

/** A new grant id. */
export const newGrantId = (): string => base64url(random(16));

/** Crockford's base32: no I, L, O or U, so a code read aloud or typed is unambiguous. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new pairing code: 20 characters in groups of four, such as `7K2M-…`. */
export function newPairingCode(): string {
  const characters = [...random(20)].map((byte) => CODE_ALPHABET[byte & 31]!);
  return [0, 4, 8, 12, 16].map((start) => characters.slice(start, start + 4).join("")).join("-");
}

/**
 * A code as typed: upper case, without the dashes and spaces between groups. `\s` also drops the byte order mark that
 * Windows PowerShell 5.1 can put before what it pipes to pi-env (`install.ts`).
 */
export const normalizeCode = (code: string): string => code.toUpperCase().replace(/[\s-]/g, "");

/** SHA-256 of a secret, as hex: what is stored in place of a token or code. */
export async function hashSecret(secret: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(secret)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
