/**
 * Connecting the dedicated MiPi Bitwarden account from the web Vault (MIPI-112), in two steps so the master password
 * never leaves the browser:
 *
 * 1. `begin`: the account's KDF settings from `POST {identity}/accounts/prelogin` (email only), as the salt and
 *    parameters the browser derives the 32-byte master key with. PBKDF2's salt is the email; Argon2id's is its SHA-256.
 * 2. `finish`: the browser's master key, stretched; a personal API key login whose answer's `Key` it opens to the user
 *    key; and the account's private key opened with it, as proof the credential works. The credential is returned for
 *    MiPi's vault to store.
 *
 * Bitwarden's prelogin answers default settings for an email it doesn't know, so a typo shows only at `finish`, as a
 * wrong password or email. Errors are `VaultProviderError`s that never quote a field.
 */
import type { FetchLike } from "../../../agent/providers.ts";
import { VaultProviderError } from "../../../agent/vault-connector.ts";
import type { PassphraseKdf } from "../../../lib/vault.ts";
import { toBase64 } from "../../../lib/vault-key.ts";
import { readJson, refusalReason, send, under } from "./client.ts";
import {
  CLIENT_ID,
  importKeys,
  loginToken,
  openPrivateKey,
  stretchMasterKey,
  unwrapUserKey,
} from "./crypto.ts";
import { field, loginForm, wrappedPrivateKey } from "./login-client.ts";

/** The Connect form's fields: the password is `local`, so only the key derived from it reaches MiPi. */
export const SETUP_FIELDS = [
  { name: "email", label: "Account email", secret: false, local: false },
  { name: "password", label: "Master password", secret: true, local: true },
  { name: "clientId", label: "API key client_id", secret: false, local: false },
  { name: "clientSecret", label: "API key client_secret", secret: true, local: false },
] as const;

/** What the Connect form says above its fields (MIPI-114). */
export const SETUP_HELP = [
  "Use a Bitwarden account made just for MiPi, shared only the collection of logins and secrets MiPi may use. Its API key can read everything in the account it belongs to.",
  "Find client_id and client_secret by signing in to that account at vault.bitwarden.com, then Settings → Security → Keys → View API key.",
  "Your master password is turned into a key in this browser and never leaves it.",
] as const;

const normalEmail = (email: string): string => email.trim().toLowerCase();

const inRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

/** Step one: how the browser derives the master key for `fields.email`. */
export async function beginSetup(
  fields: Readonly<Record<string, string>>,
  identityUrl: string,
  fetcher: FetchLike,
): Promise<PassphraseKdf> {
  const email = normalEmail(fields.email ?? "");
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new VaultProviderError("that isn't an email address");
  const response = await send(
    fetcher,
    under(identityUrl, "accounts/prelogin"),
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ email }),
    },
    "prelogin",
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new VaultProviderError(`Bitwarden's prelogin failed (${response.status})`);
  }
  const body = await readJson(response, "prelogin");
  const kdf = field(body, "Kdf");
  const iterations = field(body, "KdfIterations");
  const encoder = new TextEncoder();
  switch (kdf) {
    case 0:
      if (!inRange(iterations, 5_000, 2_000_000)) {
        throw new VaultProviderError("Bitwarden's PBKDF2 settings are out of range");
      }
      return { kind: "pbkdf2-sha256", salt: toBase64(encoder.encode(email)), iterations };
    case 1: {
      const memory = field(body, "KdfMemory");
      const parallelism = field(body, "KdfParallelism");
      if (
        !inRange(iterations, 1, 10) ||
        !inRange(memory, 15, 1024) ||
        !inRange(parallelism, 1, 16)
      ) {
        throw new VaultProviderError("Bitwarden's Argon2id settings are out of range");
      }
      const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(email)));
      return {
        kind: "argon2id",
        salt: toBase64(salt),
        iterations,
        memoryKiB: memory * 1024,
        parallelism,
      };
    }
    default:
      throw new VaultProviderError("the account uses a KDF MiPi doesn't know");
  }
}

/**
 * What a refused API key says: Bitwarden's own reason, and the server it was refused by, since a key from an EU or
 * self-hosted account is refused by bitwarden.com as if it were wrong.
 */
export function refusedKey(identityUrl: string, reason: string | undefined): string {
  const host = new URL(identityUrl).host;
  return `Bitwarden (${host}) refused the API key${reason === undefined ? "" : ` (${reason})`}: check the client_id and client_secret, and that the account is on that server (an EU or self-hosted account needs BITWARDEN_IDENTITY_URL and BITWARDEN_API_URL)`;
}

/** Step two: the credential for these fields and the browser's master key, checked against Bitwarden. */
export async function finishSetup(
  fields: Readonly<Record<string, string>>,
  masterKey: Uint8Array<ArrayBuffer>,
  identityUrl: string,
  fetcher: FetchLike,
): Promise<string> {
  const clientId = (fields.clientId ?? "").trim().toLowerCase();
  const clientSecret = (fields.clientSecret ?? "").trim();
  if (!CLIENT_ID.test(clientId)) {
    masterKey.fill(0);
    throw new VaultProviderError("the client_id is user.<uuid>, as Bitwarden shows it");
  }
  // A colon would break the stored credential's format; a line break or NUL is never part of a real one.
  if (clientSecret === "" || /[:\r\n\0]/.test(clientSecret)) {
    masterKey.fill(0);
    throw new VaultProviderError("that isn't a client_secret");
  }
  const stretched = await stretchMasterKey(masterKey);
  const response = await send(
    fetcher,
    under(identityUrl, "connect/token"),
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        accept: "application/json",
      },
      body: await loginForm(clientId, clientSecret),
    },
    "login",
  );
  if (!response.ok) {
    if (response.status !== 400 && response.status !== 401) {
      await response.body?.cancel().catch(() => undefined);
      throw new VaultProviderError(`Bitwarden's login failed (${response.status})`);
    }
    masterKey.fill(0);
    throw new VaultProviderError(
      refusedKey(identityUrl, await refusalReason(response, [clientSecret, clientId])),
    );
  }
  const body = await readJson(response, "login");
  const wrapped = field(body, "Key");
  if (typeof wrapped !== "string" || wrapped === "") {
    throw new VaultProviderError("Bitwarden's login answer has no user key");
  }
  const userKey = await unwrapUserKey(wrapped, stretched);
  try {
    // Proof the key is the account's: its private key opens. A credential that can't is never stored.
    const privateKey = wrappedPrivateKey(body);
    if (privateKey !== undefined)
      await openPrivateKey(privateKey, await importKeys(userKey.slice()));
    return loginToken(clientId, clientSecret, userKey);
  } finally {
    userKey.fill(0);
  }
}
