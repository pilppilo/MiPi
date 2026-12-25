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
  OAuthCredentialInfo,
  OAuthPolicy,
  OAuthTokens,
  PassphraseKdf,
  VaultChoice,
  VaultChoiceKind,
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
 */
export interface VaultProvider {
  /** The id a row names in `provider`; never `mipi`. */
  readonly provider: string;
  /** How a refusal names it. */
  readonly label: string;
  /**
   * A provider the owner connects in the web Vault instead of through a binding (MIPI-112). Its credential is kept in
   * MiPi's vault, encrypted under the lane key like a model provider's key, and handed to each resolve.
   */
  readonly setup?: VaultProviderSetup;
  /** A header secret's value or a password for a site login that stores its own username. */
  resolve?(reference: string, fetcher: FetchLike, credential?: string): Promise<string>;
  /** A site login's username, password and approved sites, resolved together. */
  resolveLogin?(reference: string, fetcher: FetchLike, credential?: string): Promise<ProviderLogin>;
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
   * (MIPI-114): entries `resolveLogin` takes for `login`, entries `resolve` takes for `secret` (MIPI-125). Names and
   * usernames only, never a password or a value. Throws `VaultProviderError` with a safe reason.
   */
  choices?(
    kind: VaultChoiceKind,
    fetcher: FetchLike,
    credential: string,
  ): Promise<readonly VaultChoice[]>;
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
  /** Previous IDs still found in stored items or connection credentials. */
  readonly aliases?: readonly string[];
  create(readEnv: ReadEnv): VaultProvider | undefined;
}

/** The running vault providers, by id. */
export type RegisteredVaultProvider = VaultProvider & Pick<VaultProviderRegistration, "aliases">;
export type VaultProviders = ReadonlyMap<string, RegisteredVaultProvider>;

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
  const providers = new Map<string, RegisteredVaultProvider>();
  const owners = new Map<string, string>();
  for (const { owner, registration } of registrations) {
    for (const id of [registration.provider, ...(registration.aliases ?? [])]) {
      if (id === MIPI_PROVIDER) {
        throw new Error(
          `"${owner}" registers a vault provider named "${MIPI_PROVIDER}", which is built in`,
        );
      }
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) {
        throw new Error(`"${owner}" registers a vault provider with an invalid id "${id}"`);
      }
      const other = owners.get(id);
      if (other !== undefined) {
        throw new Error(`Vault provider "${id}" is registered by both "${other}" and "${owner}"`);
      }
      owners.set(id, owner);
    }
  }
  for (const { owner, registration } of registrations) {
    const provider = registration.create(readEnv);
    if (provider === undefined) continue;
    if (provider.provider !== registration.provider) {
      throw new Error(
        `"${owner}" registers vault provider "${registration.provider}" but creates "${provider.provider}"`,
      );
    }
    if (provider.resolve === undefined && provider.resolveLogin === undefined) {
      throw new Error(`Vault provider "${provider.provider}" has no resolver`);
    }
    providers.set(provider.provider, {
      ...provider,
      ...(registration.aliases === undefined ? {} : { aliases: registration.aliases }),
    });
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
  /** Writes the owner's no (or no answer in time) to a call that uses an item into its audit. */
  recordDenied(
    call: {
      readonly secretId: string;
      readonly intent: "read" | "change";
      readonly method: string;
      readonly url: string;
    },
    caller: { readonly conversationId: number; readonly tool: string },
    reason: string,
  ): Promise<void>;
  /** The header a secret's value is sent in, for the approval card (MIPI-116); undefined for a login. */
  secretHeader(id: string): string | undefined;
  /** Whether `host` is already approved for a first-use secret (MIPI-116). */
  secretHostApproved(id: string, host: string): boolean;
  /** Whether a secret lists no hosts, so any public host may get it once approved (MIPI-116). */
  secretHostless(id: string): boolean;
  /** Whether a login shares its name with another login for its site, so it always asks (MIPI-116 review). */
  loginNameShared(id: string): boolean;
  providerKey(provider: string): Promise<string | undefined>;
  /**
   * The owner's own use of a header secret from Settings (`Vault.fetchAsOwner`): an extension's route reaches a
   * service with it, every check but the ask applied, audited with no conversation.
   */
  fetchAsOwner(
    call: OwnerSecretCall,
    owner: { readonly action: string; readonly ownHosts: readonly string[] },
  ): Promise<OwnerFetchResult>;
  /** The header secrets, for a Settings picker: names, headers, hosts and bots, never a value. OAuth sign-ins aren't. */
  headerSecrets(): readonly HeaderSecretSummary[];

  // ---- OAuth sign-ins (MIPI-139) ----

  /**
   * Keeps a new OAuth sign-in an extension completed: its tokens and client secret encrypted, its settings checked as a
   * policy (one host, `auto`, `POST`). Returns its id. Fails closed while the vault is locked.
   */
  saveOAuthCredential(input: NewOAuthCredential): Promise<OAuthSaveResult>;
  /** Deletes an OAuth sign-in. False when there is none by that id. Its audit rows stay. */
  removeOAuthCredential(id: string): boolean;
  /** Sets the bots that may use an OAuth sign-in (the extension's own grants changed). */
  syncOAuthBots(id: string, bots: readonly number[]): boolean;
  /** Renames an OAuth sign-in (its connector's own name for it changed). */
  renameOAuthCredential(id: string, name: string): boolean;
  /** An OAuth sign-in's state for Settings: never a token or a client secret. Undefined when there is none. */
  oauthCredentialInfo(id: string): OAuthCredentialInfo | undefined;
  /**
   * Keeps an in-flight sign-in's state (PKCE verifier, client details) for `ttlMs`, encrypted under the vault's data
   * key and bound to `state`; never exported. False while the vault is locked.
   */
  putOAuthPending(state: string, payload: string, ttlMs: number, host: string): Promise<boolean>;
  /** Takes an in-flight sign-in's state back, once: the row goes whether it opens or not. */
  consumeOAuthPending(state: string): Promise<string | undefined>;
}

/** A new OAuth sign-in, as an extension hands it to the vault. */
export interface NewOAuthCredential {
  readonly name: string;
  /** The service's canonical address: its host is the one host the tokens go to. */
  readonly oauth: OAuthPolicy;
  readonly bots: readonly number[];
  readonly tokens: OAuthTokens;
}

export type OAuthSaveResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly kind: "invalid" | "locked"; readonly reason: string };

/** A call `fetchAsOwner` sends (`vault.ts`). */
export interface OwnerSecretCall {
  readonly secretId: string;
  readonly method: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** The caller connected this sign-in with OAuth and expects one (`SecretCall.oauth`). */
  readonly oauth?: boolean;
}

/** What came of an owner's call: no ask, since the owner is the one acting. Nothing in it holds the value. */
export type OwnerFetchResult =
  | { readonly kind: "refused"; readonly reason: string }
  | {
      readonly kind: "response";
      readonly url: string;
      readonly status: number;
      readonly statusText: string;
      readonly headers: readonly (readonly [string, string])[];
      readonly body: string;
      readonly cut: boolean;
    }
  | { readonly kind: "failed"; readonly reason: string };

/** A header secret as a Settings picker shows it. */
export interface HeaderSecretSummary {
  readonly id: string;
  readonly name: string;
  readonly header: string;
  readonly hosts: readonly string[];
  readonly bots: readonly number[];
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
