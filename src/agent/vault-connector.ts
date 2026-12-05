/**
 * The vault connector (COD-255): what composition, extensions and the Durable Object see of the vault, without its
 * storage or crypto (`vault.ts`), so modules that only compose an agent (and the scripts that import them) stay free
 * of Worker types. An extension registers vault providers here; the composition binds the agent's vault to its core
 * extension, where tools find it (`vaultOf` in `vault.ts`).
 *
 * Core code: it names no door, extension or provider.
 */
import type { VaultLock } from "../lib/vault.ts";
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

/**
 * A running store for bot secrets' values. It only resolves a value: the policy, the ask and the audit stay in MiPi,
 * so removing a provider changes nothing about security. Values are never cached in storage.
 */
export interface VaultProvider {
  /** The id a row names in `provider`; never `mipi`. */
  readonly provider: string;
  /** How a refusal names it. */
  readonly label: string;
  /** The value for one request, from the reference the row holds. Throws with a short reason. */
  resolve(reference: string, fetcher: FetchLike): Promise<string>;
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
