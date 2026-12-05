/**
 * Bitwarden as vault providers. An optional extension with no Pi Durable part, like OpenCode Go's. The policy, the ask
 * and the audit stay in MiPi's vault; Bitwarden only holds values.
 *
 * - `bitwarden`, Secrets Manager (MIPI-77): a bot secret stores only the secret's UUID, and its value is read for each
 *   request. Binding `BITWARDEN_ACCESS_TOKEN`, a machine account's access token.
 * - `bitwarden-login`, Password Manager (MIPI-112): a site login stores only a login item's UUID, and its username and
 *   password are read for each sign-in. No binding: the owner connects a dedicated Bitwarden account in the web Vault
 *   (`setup.ts`), and MiPi keeps its credential encrypted in its own vault. Until then its rows refuse.
 *
 * `bitwarden` is off when its binding is unset, blank or `off`. Both share the optional `BITWARDEN_IDENTITY_URL` /
 * `BITWARDEN_API_URL` for the EU cloud or a self-hosted server.
 */
import type { MipiExtension } from "../../../agent/extensions.ts";
import type { ReadEnv } from "../../../agent/pi/models.ts";
import {
  type LoginVaultProvider,
  type SecretVaultProvider,
  VaultProviderError,
  type VaultProviderRegistration,
} from "../../../agent/vault-connector.ts";
import {
  baseUrlRefusal,
  BitwardenClient,
  DEFAULT_API_URL,
  DEFAULT_IDENTITY_URL,
} from "./client.ts";
import { parseAccessToken, parseLoginToken } from "./crypto.ts";
import { BitwardenLoginClient } from "./login-client.ts";
import { beginSetup, finishSetup, SETUP_FIELDS, SETUP_HELP } from "./setup.ts";

export const BITWARDEN_PROVIDER = "bitwarden";
const LABEL = "Bitwarden";
export const BITWARDEN_LOGIN_PROVIDER = "bitwarden-login";
const LOGIN_LABEL = "Bitwarden logins";

/** A binding's value; unset, blank and `off` all count as unset. */
function settingOf(readEnv: ReadEnv): (name: string) => string | undefined {
  // An empty secret counts as unset, and so does `off`: the deploy writes it when the Environment has no token,
  // since a deploy only adds secrets and would otherwise keep a removed one.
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

/** A provider that refuses every call with one safe reason: a bad setting never stops the agent composing. */
const refusing = (reason: string): SecretVaultProvider => ({
  kind: "secret",
  provider: BITWARDEN_PROVIDER,
  label: LABEL,
  resolve: async () => {
    throw new VaultProviderError(reason);
  },
});

/** The provider these bindings configure; undefined when the access token is unset, blank or `off`. */
export function createBitwardenProvider(
  readEnv: ReadEnv,
  now?: () => number,
): SecretVaultProvider | undefined {
  const setting = settingOf(readEnv);
  const raw = setting("BITWARDEN_ACCESS_TOKEN");
  if (raw === undefined) return undefined;
  const parsed = parseAccessToken(raw);
  if (parsed.kind === "bad")
    return refusing(`BITWARDEN_ACCESS_TOKEN is unusable: ${parsed.reason}`);
  const urls = baseUrls(setting);
  if (urls.kind === "bad") return refusing(urls.reason);
  const { identityUrl, apiUrl } = urls;
  const client = new BitwardenClient({
    token: parsed.token,
    identityUrl,
    apiUrl,
    ...(now === undefined ? {} : { now }),
  });
  return {
    kind: "secret",
    provider: BITWARDEN_PROVIDER,
    label: LABEL,
    resolve: (reference, fetcher) => client.resolve(reference, fetcher),
  };
}

/** A login provider whose every call, the Connect form's too, refuses with one safe reason (an unusable URL setting). */
const refusingLogin = (reason: string): LoginVaultProvider => {
  const refuse = async (): Promise<never> => {
    throw new VaultProviderError(reason);
  };
  return {
    kind: "login",
    provider: BITWARDEN_LOGIN_PROVIDER,
    label: LOGIN_LABEL,
    setup: {
      fields: SETUP_FIELDS,
      help: SETUP_HELP,
      begin: refuse,
      finish: refuse,
      choices: refuse,
    },
    resolveLogin: refuse,
  };
};

/**
 * The Password Manager provider. Always installed: the owner connects it in the web Vault, and each resolve gets the
 * stored credential (undefined until connected). The client, with its login, is kept per credential.
 */
export function createBitwardenLoginProvider(
  readEnv: ReadEnv,
  now?: () => number,
): LoginVaultProvider {
  const urls = baseUrls(settingOf(readEnv));
  if (urls.kind === "bad") return refusingLogin(urls.reason);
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
  return {
    kind: "login",
    provider: BITWARDEN_LOGIN_PROVIDER,
    label: LOGIN_LABEL,
    setup: {
      fields: SETUP_FIELDS,
      help: SETUP_HELP,
      begin: (fields, fetcher) => beginSetup(fields, identityUrl, fetcher),
      finish: (fields, derivedKey, fetcher) =>
        finishSetup(fields, derivedKey, identityUrl, fetcher),
      // Disconnecting drops the client, with its bearer token and keys, from memory (MIPI-112 review).
      forget: forgetClient,
      // The Add secret form's picker (MIPI-114): the logins the connected account can read, by name.
      choices: (fetcher, credential) => clientFor(credential).listLogins(fetcher),
    },
    resolveLogin: async (reference, fetcher, credential) => {
      if (credential === undefined) {
        // Nothing stored any more (disconnected elsewhere, or restored from a backup without it): keep nothing either.
        forgetClient();
        throw new VaultProviderError(
          "it isn't connected yet: in Vault → Bot secrets, connect Bitwarden logins",
        );
      }
      return clientFor(credential).resolveLogin(reference, fetcher);
    },
  };
}

const registration: VaultProviderRegistration = {
  provider: BITWARDEN_PROVIDER,
  label: LABEL,
  create: (readEnv) => createBitwardenProvider(readEnv),
};

const loginRegistration: VaultProviderRegistration = {
  provider: BITWARDEN_LOGIN_PROVIDER,
  label: LOGIN_LABEL,
  create: (readEnv) => createBitwardenLoginProvider(readEnv),
};

export const bitwardenExtension: MipiExtension = {
  name: "bitwarden",
  tier: "optional",
  vaultProviders: [registration, loginRegistration],
};
