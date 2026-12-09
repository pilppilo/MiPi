/**
 * Bitwarden is an optional source of site logins and secrets (a Secure Note's text, MIPI-125), through one connection.
 * MiPi stores an encrypted reference to the item and resolves it through the account connected in Settings → Vault.
 * Policy, approval, scrubbing and delivery stay in MiPi.
 */
import type { MipiExtension } from "../../../agent/extensions.ts";
import type { ReadEnv } from "../../../agent/pi/models.ts";
import {
  type VaultProvider,
  VaultProviderError,
  type VaultProviderRegistration,
} from "../../../agent/vault-connector.ts";
import { baseUrlRefusal, DEFAULT_API_URL, DEFAULT_IDENTITY_URL } from "./client.ts";
import { parseLoginToken } from "./crypto.ts";
import { BitwardenLoginClient } from "./login-client.ts";
import { beginSetup, finishSetup, SETUP_FIELDS, SETUP_HELP } from "./setup.ts";

export const BITWARDEN_PROVIDER = "bitwarden";
const LABEL = "Bitwarden";
/** A binding's value; unset, blank and `off` all count as unset. */
function settingOf(readEnv: ReadEnv): (name: string) => string | undefined {
  return (name) => {
    const value = readEnv(name)?.trim();
    return value === undefined || value === "" || value === "off" ? undefined : value;
  };
}

/** The identity and API base URLs, or why one can't be used. */
function baseUrls(
  setting: (name: string) => string | undefined,
):
  | { readonly kind: "ok"; readonly identityUrl: string; readonly apiUrl: string }
  | { readonly kind: "bad"; readonly reason: string } {
  const identityUrl = setting("BITWARDEN_IDENTITY_URL") ?? DEFAULT_IDENTITY_URL;
  const apiUrl = setting("BITWARDEN_API_URL") ?? DEFAULT_API_URL;
  for (const [name, url] of [
    ["BITWARDEN_IDENTITY_URL", identityUrl],
    ["BITWARDEN_API_URL", apiUrl],
  ] as const) {
    const refused = baseUrlRefusal(url);
    if (refused !== undefined) return { kind: "bad", reason: `${name} is unusable: ${refused}` };
  }
  return { kind: "ok", identityUrl, apiUrl };
}

/** A provider whose every call, the Connect form's too, refuses with one safe reason (an unusable URL setting). */
const refusingProvider = (reason: string): VaultProvider => {
  const refuse = async (): Promise<never> => {
    throw new VaultProviderError(reason);
  };
  return {
    provider: BITWARDEN_PROVIDER,
    label: LABEL,
    setup: {
      fields: SETUP_FIELDS,
      help: SETUP_HELP,
      begin: refuse,
      finish: refuse,
      choices: refuse,
    },
    resolve: refuse,
    resolveLogin: refuse,
  };
};

/**
 * The Password Manager provider. Always installed: the owner connects it in the web Vault, and each resolve gets the
 * stored credential (undefined until connected). The client, with its login, is kept per credential.
 */
export function createBitwardenProvider(readEnv: ReadEnv, now?: () => number): VaultProvider {
  const urls = baseUrls(settingOf(readEnv));
  if (urls.kind === "bad") return refusingProvider(urls.reason);
  const { identityUrl, apiUrl } = urls;
  let current: { readonly credential: string; readonly client: BitwardenLoginClient } | undefined;
  /** Drops the client, zeroing its user key and keys first (MIPI-114 review). */
  const forgetClient = (): void => {
    current?.client.dispose();
    current = undefined;
  };
  const clientFor = (credential: string): BitwardenLoginClient => {
    if (current?.credential === credential) return current.client;
    // A new connection replaces the old one: its key goes too.
    forgetClient();
    const parsed = parseLoginToken(credential);
    if (parsed.kind === "bad") {
      throw new VaultProviderError(
        `the stored connection is unusable (${parsed.reason}): connect it again`,
      );
    }
    const client = new BitwardenLoginClient({
      token: parsed.token,
      identityUrl,
      apiUrl,
      ...(now === undefined ? {} : { now }),
    });
    current = { credential, client };
    return client;
  };
  const connected = (credential: string | undefined): BitwardenLoginClient => {
    if (credential !== undefined) return clientFor(credential);
    // Nothing stored any more (disconnected elsewhere, or restored from a backup without it): keep nothing either.
    forgetClient();
    throw new VaultProviderError("it isn't connected yet: in Settings → Vault, connect Bitwarden");
  };
  return {
    provider: BITWARDEN_PROVIDER,
    label: LABEL,
    setup: {
      fields: SETUP_FIELDS,
      help: SETUP_HELP,
      begin: (fields, fetcher) => beginSetup(fields, identityUrl, fetcher),
      finish: (fields, derivedKey, fetcher) =>
        finishSetup(fields, derivedKey, identityUrl, fetcher),
      // Disconnecting drops the client, with its bearer token and keys, from memory (MIPI-112 review).
      forget: forgetClient,
      // The forms' pickers: the logins (MIPI-114) or Secure Notes (MIPI-125) the connected account can read, by name.
      choices: (kind, fetcher, credential) => clientFor(credential).list(kind, fetcher),
    },
    resolve: async (reference, fetcher, credential) =>
      connected(credential).resolveSecret(reference, fetcher),
    resolveLogin: async (reference, fetcher, credential) =>
      connected(credential).resolveLogin(reference, fetcher),
  };
}

const registration: VaultProviderRegistration = {
  provider: BITWARDEN_PROVIDER,
  label: LABEL,
  aliases: ["bitwarden-login"],
  create: (readEnv) => createBitwardenProvider(readEnv),
};

export const bitwardenExtension: MipiExtension = {
  name: "bitwarden",
  tier: "optional",
  vaultProviders: [registration],
};
