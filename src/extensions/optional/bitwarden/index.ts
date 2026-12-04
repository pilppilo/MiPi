/**
 * Bitwarden Secrets Manager as a vault provider (MIPI-77): a bot secret whose provider is `bitwarden` stores only the
 * secret's UUID, and its value is read from Bitwarden for each request. The policy, the ask and the audit stay in
 * MiPi's vault. An optional extension with no Pi Durable part, like OpenCode Go's.
 *
 * Bindings: `BITWARDEN_ACCESS_TOKEN` (a machine account's access token; unset, blank or `off` turns the extension off),
 * and optionally `BITWARDEN_IDENTITY_URL` / `BITWARDEN_API_URL` for the EU cloud or a self-hosted server.
 */
import type { MipiExtension } from "../../../agent/extensions.ts";
import type { ReadEnv } from "../../../agent/pi/models.ts";
import {
  type VaultProvider,
  VaultProviderError,
  type VaultProviderRegistration,
} from "../../../agent/vault-connector.ts";
import {
  baseUrlRefusal,
  BitwardenClient,
  DEFAULT_API_URL,
  DEFAULT_IDENTITY_URL,
} from "./client.ts";
import { parseAccessToken } from "./crypto.ts";

export const BITWARDEN_PROVIDER = "bitwarden";
const LABEL = "Bitwarden";

/** A provider that refuses every call with one safe reason: a bad setting never stops the agent composing. */
const refusing = (reason: string): VaultProvider => ({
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
): VaultProvider | undefined {
  // An empty secret counts as unset, and so does `off`: the deploy writes it when the Environment has no token,
  // since a deploy only adds secrets and would otherwise keep a removed one.
  const setting = (name: string) => {
    const value = readEnv(name)?.trim();
    return value === undefined || value === "" || value === "off" ? undefined : value;
  };
  const raw = setting("BITWARDEN_ACCESS_TOKEN");
  if (raw === undefined) return undefined;
  const parsed = parseAccessToken(raw);
  if (parsed.kind === "bad")
    return refusing(`BITWARDEN_ACCESS_TOKEN is unusable: ${parsed.reason}`);
  const identityUrl = setting("BITWARDEN_IDENTITY_URL") ?? DEFAULT_IDENTITY_URL;
  const apiUrl = setting("BITWARDEN_API_URL") ?? DEFAULT_API_URL;
  for (const [name, url] of [
    ["BITWARDEN_IDENTITY_URL", identityUrl],
    ["BITWARDEN_API_URL", apiUrl],
  ] as const) {
    const refused = baseUrlRefusal(url);
    if (refused !== undefined) return refusing(`${name} is unusable: it ${refused}`);
  }
  const client = new BitwardenClient({
    token: parsed.token,
    identityUrl,
    apiUrl,
    ...(now === undefined ? {} : { now }),
  });
  return {
    provider: BITWARDEN_PROVIDER,
    label: LABEL,
    resolve: (reference, fetcher) => client.resolve(reference, fetcher),
  };
}

const registration: VaultProviderRegistration = {
  provider: BITWARDEN_PROVIDER,
  label: LABEL,
  create: (readEnv) => createBitwardenProvider(readEnv),
};

export const bitwardenExtension: MipiExtension = {
  name: "bitwarden",
  tier: "optional",
  vaultProviders: [registration],
};
