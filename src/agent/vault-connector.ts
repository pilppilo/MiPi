/**
 * The vault connector (COD-255): what composition, extensions and the Durable Object see of the vault, without its
 * storage or crypto (`vault.ts`), so modules that only compose an agent (and the scripts that import them) stay free
 * of Worker types. An extension registers vault providers here; the composition binds the agent's vault to its core
 * extension, where tools find it (`vaultOf` in `vault.ts`).
 *
 * Core code: it names no door, extension or provider.
 */
import type {
  BotAccess,
  PassphraseKdf,
  VaultChoice,
  VaultLock,
  VaultSetupField,
} from "../lib/vault.ts";
export type { VaultLock } from "../lib/vault.ts";
import type { Extension, RegistrySnapshot } from "./pi/durable.ts";
import type { ReadEnv } from "./pi/models.ts";
import type { FetchLike } from "./providers.ts";
import { CORE_EXTENSION_NAME } from "./untrusted.ts";

/** The built-in provider: the value is in the row itself. */
export const MIPI_PROVIDER = "mipi";

/**
 * A provider's refusal whose message is safe to show the owner and the model: the provider's own words, never a
 * token, a reference, a response body or a value. Any other error a provider throws is reported without its text.
 */
export class VaultProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultProviderError";
  }
}

/** A site login's account as a login provider resolves it (MIPI-112). The password is a secret; the username isn't. */
export interface ProviderLogin {
  readonly username: string;
  readonly password: string;
  /**
   * The websites the account is for, as the provider's item names them. MiPi signs in only when the site login's host
   * is one of them, so a wrong item reference can't send one site's password to another site.
   */
  readonly sites: readonly LoginSite[];
}

/**
 * A website a login provider's item is for: a host name, and whether its subdomains count too (a reddit.com item for
 * www.reddit.com). A provider leaves out what it can't express as a host (a pattern, or "never match").
 */
export interface LoginSite {
  readonly host: string;
  readonly subdomains: boolean;
}

/**
 * A running store for bot secrets' values. It only resolves a value: the policy, the ask and the audit stay in MiPi,
 * so removing a provider changes nothing about security. Values are never cached in storage.
 *
 * - A `secret` provider resolves one string: a header secret's value, or a site login's password.
 * - A `login` provider resolves a whole site login, username and password (MIPI-112). It backs site logins only, and
 *   a site login it backs needs no stored username: the one it resolves is used, fresh, on each sign-in.
 */
export type VaultProvider = SecretVaultProvider | LoginVaultProvider;

interface VaultProviderBase {
  /** The id a row names in `provider`; never `mipi`. */
  readonly provider: string;
  /** How a refusal names it. */
  readonly label: string;
  /**
   * A provider the owner connects in the web Vault instead of through a binding (MIPI-112). Its credential is kept in
   * MiPi's vault, encrypted under the lane key like a model provider's key, and handed to each resolve.
   */
  readonly setup?: VaultProviderSetup;
}

/**
 * Connecting a provider from the web Vault, in two steps, so a passphrase never leaves the browser (MIPI-112):
 * `begin` says how to derive a key from the `local` field, the browser derives it, and `finish` turns that key and the
 * other fields into the credential MiPi stores, checking first that it works. Both throw `VaultProviderError` with a
 * safe reason. `fields` holds only the non-local fields, already checked to be the ones `fields` names. `forget`, when
 * set, drops whatever the provider keeps in memory for a credential (a login, keys) once the owner disconnects it.
 */
export interface VaultProviderSetup {
  readonly fields: readonly VaultSetupField[];
  /** Plain-language steps the Connect form shows above its fields: what account to use, where to find each value. */
  readonly help?: readonly string[];
  begin(fields: Readonly<Record<string, string>>, fetcher: FetchLike): Promise<PassphraseKdf>;
  finish(
    fields: Readonly<Record<string, string>>,
    derivedKey: Uint8Array<ArrayBuffer>,
    fetcher: FetchLike,
  ): Promise<string>;
  forget?(): void;
  /**
   * The entries the connected credential can read, for the owner to pick one by name instead of typing a reference
   * (MIPI-114). Names and usernames only, never a password. Throws `VaultProviderError` with a safe reason.
   */
  choices?(fetcher: FetchLike, credential: string): Promise<readonly VaultChoice[]>;
}

export interface SecretVaultProvider extends VaultProviderBase {
  readonly kind: "secret";
  /**
   * The value for one request, from the reference the row holds, and the stored credential when the provider has a
   * `setup` (undefined until it is connected). Throws with a short reason.
   */
  resolve(reference: string, fetcher: FetchLike, credential?: string): Promise<string>;
}

export interface LoginVaultProvider extends VaultProviderBase {
  readonly kind: "login";
  /**
   * The username, password and websites for one sign-in, as `resolve` reads a value. Throws with a short reason. The
   * vault refuses the sign-in unless the site login's host is among the websites.
   */
  resolveLogin(reference: string, fetcher: FetchLike, credential?: string): Promise<ProviderLogin>;
}

/**
 * Another store for bot secrets' values, as an extension registers it (`MipiExtension.vaultProviders`). The id and
 * label are checked when the agent composes, whatever the bindings say; `create` reads the lane's bindings (a Worker
 * has no `process.env`, ledger L1) and returns `undefined` when the store isn't configured, so it is off: not listed,
 * and rows that name it refuse. `create` must not throw: a bad setting is a provider whose `resolve` refuses.
 */
export interface VaultProviderRegistration {
  readonly provider: string;
  readonly label: string;
  create(readEnv: ReadEnv): VaultProvider | undefined;
}

/** The running vault providers, by id. */
export type VaultProviders = ReadonlyMap<string, VaultProvider>;

/**
 * The registered vault providers that are configured. One registered twice, one named `mipi`, an invalid id, or a
 * created provider that names another id is a wiring mistake and throws, configured or not.
 */
export function createVaultProviders(
  registrations: readonly {
    readonly owner: string;
    readonly registration: VaultProviderRegistration;
  }[],
  readEnv: ReadEnv = () => undefined,
): VaultProviders {
  const providers = new Map<string, VaultProvider>();
  const owners = new Map<string, string>();
  for (const { owner, registration } of registrations) {
    if (registration.provider === MIPI_PROVIDER) {
      throw new Error(
        `"${owner}" registers a vault provider named "${MIPI_PROVIDER}", which is built in`,
      );
    }
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(registration.provider)) {
      throw new Error(
        `"${owner}" registers a vault provider with an invalid id "${registration.provider}"`,
      );
    }
    const other = owners.get(registration.provider);
    if (other !== undefined) {
      throw new Error(
        `Vault provider "${registration.provider}" is registered by both "${other}" and "${owner}"`,
      );
    }
    owners.set(registration.provider, owner);
  }
  for (const { owner, registration } of registrations) {
    const provider = registration.create(readEnv);
    if (provider === undefined) continue;
    if (provider.provider !== registration.provider) {
      throw new Error(
        `"${owner}" registers vault provider "${registration.provider}" but creates "${provider.provider}"`,
      );
    }
    providers.set(provider.provider, provider);
  }
  return providers;
}

/** The vault as the admin status shows it: never a key, a value or a name. */
export interface VaultStatus {
  readonly state: VaultLock["state"];
  readonly reason?: string;
  /** The fingerprint of the lane key the data key is wrapped with: the deploy checks its key against it. */
  readonly keyFingerprint?: string;
  readonly rows: {
    readonly personal: number;
    readonly bot: number;
    readonly provider: number;
    readonly audit: number;
  };
}

/** The lane's keys, as the Worker's bindings hold them. */
export interface VaultKeys {
  readonly current: string | undefined;
  readonly previous: string | undefined;
}

/** The vault as the Durable Object drives it: open with the lane's keys, report its status. */
export interface AgentVault {
  open(keys: VaultKeys): Promise<void>;
  status(): VaultStatus;
  secretName(id: string): string | undefined;
  /** A site login's username, display metadata like the name (MIPI-111); undefined for a header secret. */
  secretAccount(id: string): string | undefined;
  /** A secret's access mode, so an approval card can say what approving allows later (MIPI-116). */
  secretAccess(id: string): BotAccess | undefined;
  /** The header a secret's value is sent in, for the approval card (MIPI-116); undefined for a login. */
  secretHeader(id: string): string | undefined;
  /** Whether `host` is already approved for a first-use secret (MIPI-116). */
  secretHostApproved(id: string, host: string): boolean;
  /** Whether a secret lists no hosts, so any public host may get it once approved (MIPI-116). */
  secretHostless(id: string): boolean;
  /** Whether a login shares its name with another login for its site, so it always asks (MIPI-116 review). */
  loginNameShared(id: string): boolean;
  providerKey(provider: string): Promise<string | undefined>;
}

const bound = new WeakMap<Extension, AgentVault>();

/** Records the agent's vault on its core extension (`composeAgent`). */
export function bindVault(core: Extension, vault: AgentVault): void {
  bound.set(core, vault);
}

/** The vault bound to the agent a registry belongs to, if any. */
export function boundVault(registry: Pick<RegistrySnapshot, "extension">): AgentVault | undefined {
  const core = registry.extension(CORE_EXTENSION_NAME);
  return core === undefined ? undefined : bound.get(core);
}
