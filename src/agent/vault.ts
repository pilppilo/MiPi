/**
 * The vault (COD-254, COD-255): a core connector for secrets. It keeps three tiers of items in raw Durable Object SQLite,
 * outside Pi Durable, as ciphertext only:
 *
 * - **personal** items, encrypted and decrypted in the owner's browser. Core stores and serves their rows and never
 *   holds their key (COD-258).
 * - **bot** secrets, which tools use only through `fetchWithSecret`. A bot secret is decrypted in memory for one
 *   request, after every policy check passed, and its value leaves that function only in the outgoing request's header.
 *   Nothing the model reads ever holds it: the result is scrubbed, errors included.
 *
 * Keys are envelope keys: the lane's `MIPI_VAULT_KEY` (a Worker secret, never in the database) wraps one random data
 * key, and the data key encrypts the bot and provider rows (AES-256-GCM, a fresh IV per write, AAD binding the row's id, tier,
 * provider and key version). Rotating the lane key rewraps that one row (`MIPI_VAULT_KEY_PREVIOUS` for one deploy). A
 * missing or wrong key locks the vault alone: every secret call refuses with the reason, and the rest of MiPi runs.
 *
 * Every use or refusal is an audit row, hash-chained to the one before it, kept for good.
 *
 * Another store can hold a bot secret's value (`VaultProvider`, registered by an extension): the row's
 * ciphertext then holds only the provider's reference, and the policy, approvals and audit stay here.
 *
 * Tools reach the agent's vault from their registry snapshot (`vaultOf(api.registry)`), bound on the agent's own core
 * extension, as connectors are (`vault-connector.ts`). Core code: it names no door, extension or provider.
 */
import {
  SECRET_ID,
  PERSONAL_CATEGORIES,
  type PersonalCounts,
  type PersonalStatus,
  type PersonalKeys,
  type PersonalItem,
  MAX_SECRET_AUDIT_ROWS,
  MAX_HINT,
  MAX_NAME,
  MIN_SECRET_LENGTH,
  TEMPORARY_LOGIN_TTL_MS,
  type AuditDecision,
  type BotAccess,
  type AuditRow,
  type BotSecretInfo,
  type BotSecretPatch,
  type NewBotSecret,
  type SecretAuditQuery,
  type VaultItem,
  type PassphraseKdf,
  type VaultChoice,
  type VaultChoiceKind,
  type VaultLoginResult,
  type VaultProviderInfo,
  type VaultResult,
  type OAuthCredentialInfo,
  type OAuthPolicy,
  type OAuthTokens,
  type FormSiteLogin,
  type SiteLogin,
} from "../lib/vault.ts";
import { KeyedSerialQueue } from "../lib/serial.ts";
import { oauthTokenRequest } from "./oauth-token.ts";
import { readMeta, writeMeta } from "./maintenance.ts";
import { BrowserError, type BrowserDriver, type BrowserPage } from "./browser.ts";
export type { AuditDecision, AuditRow, BotSecretInfo, NewBotSecret } from "../lib/vault.ts";
import {
  type ConversationId,
  type EntryId,
  LiveDoc,
  type RegistrySnapshot,
  type Tx,
} from "./pi/durable.ts";
import {
  type AgentVault,
  type HeaderSecretSummary,
  type NewOAuthCredential,
  type OAuthSaveResult,
  type OwnerFetchResult,
  type OwnerSecretCall,
  boundVault,
  MIPI_PROVIDER,
  type ProviderLogin,
  type VaultKeys,
  type VaultLock,
  type VaultProvider,
  VaultProviderError,
  type VaultProviderSetup,
  type RegisteredVaultProvider,
  type VaultProviders,
  type VaultStatus,
} from "./vault-connector.ts";
import { ConversationMeta } from "./conversations.ts";
import { connectorsOf } from "./connectors.ts";
import { type Origins, ownersOwn, ownersRun } from "./origin.ts";
import { contextTouched, runTouched, untrustedToolNames } from "./untrusted.ts";
import { type PrivateOriginEntry, readOriginEntries } from "./egress-lock.ts";
import {
  clampRawBytes,
  FETCH_TIMEOUT_MS,
  MAX_REDIRECTS,
  readCapped,
  type SendWatch,
} from "./outbound.ts";
import { normalHost } from "./settings.ts";
import { type DiagSink, NOOP_DIAG } from "./diag.ts";
import {
  addressRefusal,
  type AskFacts,
  askReason,
  checkLoginReadPaths,
  crossHost,
  inReadPaths,
  categoryRefusal,
  checkPolicy,
  defaultSiteLogin,
  LOGIN_INJECT,
  OAUTH_INJECT,
  keptApprovals,
  headerRefusal,
  methodRefusal,
  rawPathOf,
  type SharePolicy,
  type VaultAskReason,
  rawPathRefusal,
  READ_METHODS,
  type HttpMethod,
  type SecretIntent,
  type SecretPolicy,
  loginSiteMatches,
  sameLoginSite,
  urlRefusal,
  usernameRefusal,
  valueRefusal,
  withApprovedHost,
} from "./vault-policy.ts";
import { scrub, scrubPattern } from "./vault-scrub.ts";
import { SiteSignIns } from "./site-signin.ts";
import { type EphemeralRows, type EphemeralRun, VAULT_EPHEMERAL_TABLE } from "./vault-ephemeral.ts";
import type { FetchLike } from "./providers.ts";
import {
  applySetCookies,
  BROWSER_ROUTE,
  cookieHeader,
  type LoginSession,
  LoginSessions,
  remember,
  setCookieValues,
  signedOut,
  signIn,
} from "./vault-login.ts";
import { parseVaultKey, toBase64, vaultKeyFingerprint } from "../lib/vault-key.ts";
import { isPersonalCategory, newPersonalKeys } from "../lib/vault-personal.ts";
import { MIPI_VERSION } from "../version.ts";

/**
 * Where a provider connected in the web Vault keeps its credential (MIPI-112): a provider-tier row like a model
 * provider's key. The `store:` prefix can't be a model provider's id (`PROVIDER_ID` has no colon).
 */
export const storeKeyId = (provider: string): string => `store:${provider}`;

/** At most this many entries are offered to pick from (MIPI-114). */
const MAX_CHOICES = 500;

export const VAULT_ITEMS_TABLE = "app_vault_items";
export const VAULT_KEYS_TABLE = "app_vault_keys";
export const VAULT_AUDIT_TABLE = "app_vault_audit";
export const VAULT_TABLES = [VAULT_ITEMS_TABLE, VAULT_KEYS_TABLE, VAULT_AUDIT_TABLE] as const;

/** The bot data key's row in `app_vault_keys`. */
const BOT_KEY_ID = "bot";
const PERSONAL_PASSPHRASE = "personal:passphrase";
const PERSONAL_RECOVERY = "personal:recovery";

const missingPersonal = () =>
  ({ ok: false, kind: "missing", reason: "No such personal item" }) as const;

/** The previous hash of the first audit row. */
export const AUDIT_GENESIS = "0".repeat(64);

/** The most of a request body sent. */
export const MAX_REQUEST_BODY = 64 * 1024;

export type VaultTier = "personal" | "bot" | "provider";

export {
  createVaultProviders,
  MIPI_PROVIDER,
  type VaultKeys,
  type VaultLock,
  type VaultProvider,
  VaultProviderError,
  type VaultProviderRegistration,
  type VaultProviders,
  type VaultStatus,
} from "./vault-connector.ts";

// ---- Status ----

const tableExists = (sql: SqlStorage, name: string): boolean =>
  sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length >
  0;

/**
 * The vault's row counts and stored key fingerprint, read without writing (no table is made), so it works in every
 * state: refused, maintenance, before the vault opened.
 */
export function readVaultRows(sql: SqlStorage): {
  readonly rows: VaultStatus["rows"];
  readonly keyFingerprint?: string;
} {
  const count = (table: string, where = ""): number =>
    tableExists(sql, table)
      ? sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table} ${where}`).one().n
      : 0;
  const fingerprint = tableExists(sql, VAULT_KEYS_TABLE)
    ? (sql
        .exec<{ fingerprint: string | null }>(
          `SELECT fingerprint FROM ${VAULT_KEYS_TABLE} WHERE id = ?`,
          BOT_KEY_ID,
        )
        .toArray()[0]?.fingerprint ?? undefined)
    : undefined;
  return {
    rows: {
      personal: count(VAULT_ITEMS_TABLE, "WHERE tier = 'personal'"),
      bot: count(VAULT_ITEMS_TABLE, "WHERE tier = 'bot'"),
      provider: count(VAULT_ITEMS_TABLE, "WHERE tier = 'provider'"),
      audit: count(VAULT_AUDIT_TABLE),
    },
    ...(fingerprint === undefined ? {} : { keyFingerprint: fingerprint }),
  };
}

// ---- Items ----

/** A personal item's row: encrypted in the browser, opaque here (COD-258). */
export interface PersonalRow {
  readonly category: string;
  readonly ciphertext: Uint8Array;
  readonly iv: Uint8Array;
  readonly keyVersion: number;
}

type ItemRow = {
  id: string;
  tier: string;
  category: string;
  name: string | null;
  hint: string | null;
  policy: string | null;
  provider: string;
  ciphertext: ArrayBuffer;
  iv: ArrayBuffer;
  key_version: number;
  created_at: number;
  updated_at: number;
};

function personalItem(row: ItemRow): PersonalItem {
  if (!isPersonalCategory(row.category) || row.provider !== MIPI_PROVIDER)
    throw new Error("Invalid stored personal item");
  return {
    id: row.id,
    category: row.category,
    ciphertext: toBase64(new Uint8Array(row.ciphertext)),
    iv: toBase64(new Uint8Array(row.iv)),
    keyVersion: row.key_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The AAD of an item: its id, tier, provider and key version, so ciphertext can't move between rows. */
const itemAad = (id: string, tier: VaultTier, provider: string, keyVersion: number): Uint8Array =>
  new TextEncoder().encode(`mipi-vault:item:v1\0${id}\0${tier}\0${provider}\0${keyVersion}`);

const dataKeyAad = (keyVersion: number): Uint8Array =>
  new TextEncoder().encode(`mipi-vault:data-key:v1\0${BOT_KEY_ID}\0${keyVersion}`);

const randomBytes = (length: number): Uint8Array => crypto.getRandomValues(new Uint8Array(length));
const hex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** A new item id: the handle the model sees (`sec_…`). */
export const newSecretId = (): string => `sec_${hex(randomBytes(12))}`;

// ---- signInInBrowser (MIPI-118 PR 3d) ----

/** A sign-in on the page open in the browser: which login, and the page the owner is asked about or approved. */
export interface BrowserSignInCall {
  readonly secretId: string;
  /** The tab's address as the browser reports it now, never the model's words. */
  readonly url: string;
  /** The page, run and tab the owner approved: the browser refuses before typing if it moved on since. */
  readonly expected?: {
    readonly pathname?: string;
    readonly runId?: string;
    readonly tabId?: string;
  };
}

/** What came of a browser sign-in. Nothing in it holds the password. */
export type BrowserSignInResult =
  | { readonly kind: "refused"; readonly reason: string }
  /** The owner must say yes first. Call again with `approved` after the yes: every check runs again. */
  | {
      readonly kind: "ask";
      readonly secretName: string;
      /** The login's account (its username or display label), so the owner can tell two accounts apart (MIPI-111). */
      readonly account?: string;
      readonly host: string;
      readonly path: string;
      /** Why it asks, for the log (MIPI-206). */
      readonly reason: VaultAskReason;
    }
  | {
      readonly kind: "signed-in";
      /** Where the tab is now, scrubbed of the password. */
      readonly page: BrowserPage;
      readonly stage: "filled" | "username-only";
      readonly next?: "code";
    }
  /** The browser couldn't type it in (the page changed, the fields went): scrubbed. */
  | { readonly kind: "failed"; readonly reason: string };

// ---- fetchWithSecret ----

/** A refusal from the shared steps, as a browser sign-in's result: they only ever refuse. */
function refusedOf(result: SecretFetchResult): BrowserSignInResult {
  return result.kind === "refused"
    ? result
    : { kind: "refused", reason: "the vault could not check this sign-in" };
}

/** What a use of a bot secret needs once every check passed (`Vault.#gate`): nothing decrypted yet. */
interface GatePassed {
  readonly kind: "go";
  readonly info: BotSecretInfo;
  readonly policy: SecretPolicy;
  readonly row: ItemRow | undefined;
  readonly temporary: EphemeralLoginRow | undefined;
  readonly provider: RegisteredVaultProvider | undefined;
  /** The call's address, parsed and checked against the policy. */
  readonly url: URL;
  /** Its host, normalized. */
  readonly target: string;
  /** The policy, bound to `target` when it lists no hosts (MIPI-116). */
  readonly bound: SecretPolicy;
  readonly ownHosts: readonly string[];
  readonly sharedName: boolean;
  /** How the audit records the use: asked and approved, or allowed outright. */
  readonly allowed: AuditDecision;
  readonly signInGrant?: CardRun;
  /** The card's read paths a covered read stays inside (MIPI-119). */
  readonly readScope: readonly string[] | undefined;
}

/** The stored value, decrypted, and the username a temporary login carries in it. */
interface Decrypted {
  readonly kind: "ok";
  readonly stored: string;
  readonly username: string | undefined;
}

/** One request a tool asks to send with a bot secret. */
export interface SecretCall {
  readonly secretId: string;
  /** `read` for `secret_get` (GET, HEAD), `change` for `secret_request` (every other method). */
  readonly intent: SecretIntent;
  readonly method: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly maxRawBytes?: number;
  /**
   * The owner allowed this change (a `POST`) outright in the calling extension's settings, as a tool set to Allow, so
   * it goes without a card. Only for a change: a read follows the secret's access as always. The vault still checks
   * everything else, asks under "Always ask" (`approve`), or when an external turn (the relay, also through a bot) would carry
   * private data to another host (MIPI-119, MIPI-233), and audits it under the caller's tool name.
   *
   * The contract a caller takes on by setting this: the owner's own setting in that extension already pinned both the
   * destination (an address the owner typed, such as a plug's URL) and the action (one named tool). So it stands in
   * for "first-use" host approval, which a change can never earn (only a clean read remembers a site): a secret with
   * no fixed hosts under "first-use" goes unasked to that destination. Set it only from a setting the owner made for
   * this exact destination and action, never from anything the model or a server chose.
   */
  readonly allowlisted?: boolean;
  /**
   * The call only reads, though it is a `POST` (MIPI-199): set only when core's decider let it run (`permissionOf`),
   * never from what a server or the model says. It goes without a card, also while the chat holds private data; "Always
   * ask" still asks, every other check still applies, and it is audited. As with `allowlisted`, the owner already
   * approved the destination.
   */
  readonly reads?: boolean;
  /**
   * The caller connected this secret as an OAuth sign-in and expects one (MIPI-139). An OAuth item refuses any call
   * without it, so the generic secret tools (which never set it) can't use one; and a call with it refuses any other
   * item, so a caller can't send a header secret where it expected a sign-in it renews itself.
   */
  readonly oauth?: boolean;
  /**
   * The caller's id for the destination (one connection of its, MIPI-154): then only data recorded from that same
   * source counts as the destination's own, never a vault secret's on the same host.
   */
  readonly targetSourceId?: string;
  /** Held data from other sources the destination may take, as the caller counts them now (MIPI-154). */
  readonly sharePolicy?: SharePolicy;
}

/** Who is calling, and what the turn is: the policy and the ask read these. */
export interface SecretCaller {
  readonly conversationId: number;
  /** The calling bot's id (`resolveBotId`): a cobot's parent, none for a side chat or a chat from before bots. */
  readonly botId: number | undefined;
  /** The tool's name, for the audit. */
  readonly tool: string;
  readonly facts: AskFacts;
  /** MiPi's own hostnames (`AgentSettings.ownHosts`): never sent a secret. */
  readonly ownHosts?: readonly string[];
  /**
   * The login card this call follows, when one is on for this secret in this conversation (`Vault.cardGrant`,
   * MIPI-117), as the tool read it in its commit: whether the run is still the one that asked, and whether nothing
   * untrusted was read since the owner answered.
   */
  readonly card?: { readonly sameRun: boolean; readonly cleanSinceCard: boolean };
}

/** What came of a call. Nothing in it holds the value. */
export type SecretFetchResult =
  | { readonly kind: "refused"; readonly reason: string }
  /** The owner must say yes first: what the card shows. Call again with `approved` after the yes. */
  | {
      readonly kind: "ask";
      readonly secretName: string;
      readonly method: string;
      readonly host: string;
      readonly path: string;
      /** Why it asks (MIPI-154), for a caller's card. */
      readonly reason: VaultAskReason;
    }
  | {
      readonly kind: "response";
      readonly url: string;
      readonly status: number;
      readonly statusText: string;
      readonly headers: readonly (readonly [string, string])[];
      readonly body: string;
      /** The body was longer than `MAX_RAW_BYTES` and was cut. */
      readonly cut: boolean;
    }
  /** Sent, but no answer came (a timeout, a network error, a refused redirect): scrubbed. */
  | { readonly kind: "failed"; readonly reason: string };

type StoredAuditRow = {
  id: number;
  at: number;
  secret_id: string;
  conversation_id: number | null;
  tool: string;
  method: string;
  host: string;
  path: string;
  decision: string;
  status: number | null;
  reason: string | null;
  prev_hash: string;
  hash: string;
};

const auditRow = (row: StoredAuditRow): AuditRow => ({
  id: row.id,
  at: row.at,
  secretId: row.secret_id,
  conversationId: row.conversation_id,
  tool: row.tool,
  method: row.method,
  host: row.host,
  path: row.path,
  decision: row.decision as AuditDecision,
  status: row.status,
  reason: row.reason,
  prevHash: row.prev_hash,
  hash: row.hash,
});

type AuditInput = Omit<AuditRow, "id" | "at" | "prevHash" | "hash">;

async function auditHash(
  prevHash: string,
  row: Omit<AuditRow, "prevHash" | "hash">,
): Promise<string> {
  const canonical = JSON.stringify([
    prevHash,
    row.id,
    row.at,
    row.secretId,
    row.conversationId,
    row.tool,
    row.method,
    row.host,
    row.path,
    row.decision,
    row.status,
    row.reason,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return hex(new Uint8Array(digest));
}

/** What a URL shows in the audit and on a card: its host and path, never its query. */
function where(address: string): { readonly host: string; readonly path: string } {
  try {
    const url = new URL(address);
    return { host: normalHost(url.hostname), path: url.pathname };
  } catch {
    return { host: "", path: "" };
  }
}

const clipText = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

export interface VaultOptions {
  readonly providers?: VaultProviders;
  readonly diag?: DiagSink;
  /** The outbound fetch: the Worker's own. */
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly now?: () => number;
  /** Tests only: a shorter deadline. */
  readonly timeoutMs?: number;
}

export class Vault implements AgentVault, EphemeralRows {
  readonly #sql: SqlStorage;
  readonly #providers: VaultProviders;
  readonly #aliases = new Map<string, string>();
  readonly #diag: DiagSink;
  readonly #fetch: (request: Request) => Promise<Response>;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  #lock: VaultLock = { state: "locked", reason: "the vault hasn't opened yet" };
  #dataKey: { readonly key: CryptoKey; readonly version: number } | undefined;
  /** Site logins' sessions (MIPI-106): in memory only, lost on restart. */
  readonly #sessions = new LoginSessions();
  /** What MiPi learned about signing in to each site (MIPI-118): kept outside the items, and exported. */
  readonly #siteSignIns: SiteSignIns;
  /** Audit appends, one at a time, so each reads the hash the one before it wrote. */
  #auditTail: Promise<unknown> = Promise.resolve();
  /** OAuth renewals, one at a time per sign-in, so concurrent calls never race a rotating refresh token (MIPI-139). */
  readonly #oauthRenewals = new KeyedSerialQueue<string>();
  /** Told when a row is added to `app_vault_ephemeral`, so the alarm wakes for its expiry. */
  #ephemeralWritten: () => void = () => {};

  constructor(sql: SqlStorage, options: VaultOptions = {}) {
    this.#sql = sql;
    this.#providers = options.providers ?? new Map();
    for (const { provider, aliases = [] } of this.#providers.values()) {
      for (const alias of aliases) this.#aliases.set(alias, provider);
    }
    this.#diag = options.diag ?? NOOP_DIAG;
    this.#fetch = options.fetch ?? ((request) => fetch(request));
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.#siteSignIns = new SiteSignIns(sql, this.#now);
  }

  get lock(): VaultLock {
    return this.#lock;
  }

  /** Site sign-in memory (MIPI-118), for Settings → Browser and, later, the browser's method picking. */
  get siteSignIns(): SiteSignIns {
    return this.#siteSignIns;
  }

  status(): VaultStatus {
    const { rows, keyFingerprint } = readVaultRows(this.#sql);
    return {
      state: this.#lock.state,
      ...(this.#lock.state === "locked" ? { reason: this.#lock.reason } : {}),
      ...(keyFingerprint === undefined ? {} : { keyFingerprint }),
      rows,
    };
  }

  /** Makes the tables (when the agent opens: never while maintenance runs, since an export fingerprints the schema). */
  #ensureTables(): void {
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${VAULT_ITEMS_TABLE} (
         id TEXT PRIMARY KEY,
         tier TEXT NOT NULL,
         category TEXT NOT NULL,
         name TEXT,
         hint TEXT,
         policy TEXT,
         provider TEXT NOT NULL,
         ciphertext BLOB NOT NULL,
         iv BLOB NOT NULL,
         key_version INTEGER NOT NULL,
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${VAULT_KEYS_TABLE} (
         id TEXT PRIMARY KEY,
         wrapped BLOB NOT NULL,
         iv BLOB NOT NULL,
         fingerprint TEXT,
         params TEXT,
         key_version INTEGER NOT NULL,
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${VAULT_AUDIT_TABLE} (
         id INTEGER PRIMARY KEY,
         at INTEGER NOT NULL,
         secret_id TEXT NOT NULL,
         conversation_id INTEGER,
         tool TEXT NOT NULL,
         method TEXT NOT NULL,
         host TEXT NOT NULL,
         path TEXT NOT NULL,
         decision TEXT NOT NULL,
         status INTEGER,
         reason TEXT,
         prev_hash TEXT NOT NULL,
         hash TEXT NOT NULL
       )`,
    );
    // The login card's temporary logins and grants (MIPI-117): one task each, never exported (`vault-ephemeral.ts`).
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${VAULT_EPHEMERAL_TABLE} (
         id TEXT PRIMARY KEY,
         kind TEXT NOT NULL,
         secret_id TEXT NOT NULL,
         conversation_id INTEGER NOT NULL,
         bot_id INTEGER NOT NULL,
         host TEXT NOT NULL,
         run_first INTEGER,
         since_entry INTEGER,
         name TEXT,
         methods TEXT,
         ciphertext BLOB,
         iv BLOB,
         key_version INTEGER,
         covers_first_read INTEGER NOT NULL DEFAULT 1,
         covers_sign_in INTEGER NOT NULL DEFAULT 0,
         sign_in_used INTEGER NOT NULL DEFAULT 0,
         created_at INTEGER NOT NULL,
         expires_at INTEGER NOT NULL,
         read_paths TEXT
       )`,
    );
    // A table an older build made has no `read_paths` (MIPI-119): added once. An older build reading it again ignores
    // the column, and its rows last one task.
    try {
      this.#sql.exec(`SELECT read_paths FROM ${VAULT_EPHEMERAL_TABLE} LIMIT 0`);
    } catch {
      this.#sql.exec(`ALTER TABLE ${VAULT_EPHEMERAL_TABLE} ADD COLUMN read_paths TEXT`);
    }
    // Old task rows never authorize a browser sign-in. A reopened table may already have either column.
    for (const column of ["covers_sign_in", "sign_in_used"]) {
      try {
        this.#sql.exec(`SELECT ${column} FROM ${VAULT_EPHEMERAL_TABLE} LIMIT 0`);
      } catch {
        this.#sql.exec(
          `ALTER TABLE ${VAULT_EPHEMERAL_TABLE} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`,
        );
      }
    }
    this.#siteSignIns.ensureTable();
  }

  #locked(reason: string): void {
    this.#lock = { state: "locked", reason };
    this.#dataKey = undefined;
    const { bot: botRows, provider: providerRows } = readVaultRows(this.#sql).rows;
    this.#diag.emit({
      level: "warn",
      source: "vault",
      kind: "vault.locked",
      outcome: "refused",
      summary: `The vault is locked: ${reason}`,
      detail: { botRows, providerRows },
    });
  }

  /**
   * Opens the vault with the lane's keys: makes the tables, then unwraps the data key. A first open makes the data key.
   * A key that matches `previous` is rotated: the data key is rewrapped with `current`. With no lane-encrypted items stored, a
   * new key simply replaces the data key, since nothing is lost. Anything else locks the vault alone, with a reason.
   * Never throws: a failure is a lock.
   */
  async open(keys: VaultKeys): Promise<void> {
    try {
      await this.#open(keys);
    } catch (error) {
      this.#locked(`opening failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async #open(keys: VaultKeys): Promise<void> {
    this.#ensureTables();
    // Opening is one of the times expired temporary logins go (MIPI-117), whatever the key.
    this.purgeExpiredEphemeral();
    this.#migrateEnabledStores();
    this.#seedEnabledStores();
    const current = parseVaultKey(keys.current, "MIPI_VAULT_KEY");
    const previous = parseVaultKey(keys.previous, "MIPI_VAULT_KEY_PREVIOUS");
    if (current.kind === "invalid") return this.#locked(current.reason);
    if (previous.kind === "invalid") return this.#locked(previous.reason);
    if (current.kind === "unset") return this.#locked("MIPI_VAULT_KEY is not set");
    const fingerprint = await vaultKeyFingerprint(current.bytes);
    const stored = this.#sql
      .exec<{
        wrapped: ArrayBuffer;
        iv: ArrayBuffer;
        fingerprint: string | null;
        key_version: number;
      }>(
        `SELECT wrapped, iv, fingerprint, key_version FROM ${VAULT_KEYS_TABLE} WHERE id = ?`,
        BOT_KEY_ID,
      )
      .toArray()[0];
    const kek = await importAesKey(current.bytes, ["encrypt", "decrypt"]);
    const { bot, provider } = readVaultRows(this.#sql).rows;
    const hasEncryptedItems = bot + provider > 0;
    if (stored === undefined) {
      if (hasEncryptedItems) return this.#locked("the data key for the stored items is missing");
      await this.#newDataKey(kek, fingerprint, 1, "insert");
      return this.#opened("made the data key");
    }
    if (stored.fingerprint === fingerprint) {
      const dataKey = await unwrapDataKey(kek, stored);
      if (dataKey === undefined) {
        return !hasEncryptedItems
          ? this.#replaceEmpty(kek, fingerprint, stored.key_version)
          : this.#locked("the stored data key doesn't open with MIPI_VAULT_KEY");
      }
      dataKey.raw.fill(0);
      this.#dataKey = { key: dataKey.key, version: stored.key_version };
      return this.#opened();
    }
    if (
      previous.kind === "key" &&
      stored.fingerprint === (await vaultKeyFingerprint(previous.bytes))
    ) {
      const oldKek = await importAesKey(previous.bytes, ["decrypt"]);
      const dataKey = await unwrapDataKey(oldKek, stored);
      if (dataKey === undefined) {
        return this.#locked("the stored data key doesn't open with MIPI_VAULT_KEY_PREVIOUS");
      }
      const iv = randomBytes(12);
      const wrapped = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: dataKeyAad(stored.key_version) },
        kek,
        dataKey.raw,
      );
      this.#sql.exec(
        `UPDATE ${VAULT_KEYS_TABLE} SET wrapped = ?, iv = ?, fingerprint = ?, updated_at = ? WHERE id = ?`,
        wrapped,
        iv,
        fingerprint,
        this.#now(),
        BOT_KEY_ID,
      );
      dataKey.raw.fill(0);
      this.#dataKey = { key: dataKey.key, version: stored.key_version };
      return this.#opened("rewrapped the data key with the new MIPI_VAULT_KEY");
    }
    if (!hasEncryptedItems) return this.#replaceEmpty(kek, fingerprint, stored.key_version);
    return this.#locked(
      "MIPI_VAULT_KEY doesn't match the key this lane's encrypted items were saved with",
    );
  }

  /** No lane-encrypted item depends on the stored data key: a new one replaces it. */
  async #replaceEmpty(kek: CryptoKey, fingerprint: string, version: number): Promise<void> {
    await this.#newDataKey(kek, fingerprint, version + 1, "update");
    this.#opened("replaced the data key: no lane-encrypted items were stored");
  }

  async #newDataKey(
    kek: CryptoKey,
    fingerprint: string,
    version: number,
    write: "insert" | "update",
  ): Promise<void> {
    const raw = randomBytes(32);
    const iv = randomBytes(12);
    const wrapped = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: dataKeyAad(version) },
      kek,
      raw,
    );
    const now = this.#now();
    if (write === "insert") {
      this.#sql.exec(
        `INSERT INTO ${VAULT_KEYS_TABLE} (id, wrapped, iv, fingerprint, params, key_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
        BOT_KEY_ID,
        wrapped,
        iv,
        fingerprint,
        version,
        now,
        now,
      );
    } else {
      this.#sql.exec(
        `UPDATE ${VAULT_KEYS_TABLE} SET wrapped = ?, iv = ?, fingerprint = ?, key_version = ?, updated_at = ?
         WHERE id = ?`,
        wrapped,
        iv,
        fingerprint,
        version,
        now,
        BOT_KEY_ID,
      );
    }
    this.#dataKey = { key: await importAesKey(raw, ["encrypt", "decrypt"]), version };
    raw.fill(0);
    // Temporary logins and in-flight OAuth sign-ins were encrypted under the old data key: they can't open any more
    // (MIPI-117, MIPI-139).
    if (write === "update") {
      this.#deleteEphemeral(this.#ephemeralRows("WHERE kind IN ('login', 'oauth-state')"));
    }
  }

  #opened(change?: string): void {
    this.#lock = { state: "open" };
    const { bot: botRows, provider: providerRows } = readVaultRows(this.#sql).rows;
    this.#diag.emit({
      level: "info",
      source: "vault",
      kind: "vault.open",
      outcome: "ok",
      summary: change === undefined ? "The vault opened" : `The vault opened and ${change}`,
      detail: { botRows, providerRows },
    });
  }

  // ---- Provider credentials ----

  async saveProviderKey(provider: string, value: string): Promise<VaultResult<null>> {
    if (this.#lock.state === "locked")
      return { ok: false, kind: "locked", reason: this.#lockReason() };
    const invalid = valueRefusal(value);
    if (invalid !== undefined) return { ok: false, kind: "invalid", reason: invalid };
    const id = `provider:${provider}`;
    const encrypted = await this.#encryptValue(id, "provider", provider, value);
    if (encrypted === undefined) return { ok: false, kind: "locked", reason: this.#lockReason() };
    const now = this.#now();
    const saved = this.#sql.exec(
      `INSERT INTO ${VAULT_ITEMS_TABLE}
         (id, tier, category, provider, ciphertext, iv, key_version, created_at, updated_at)
       VALUES (?, 'provider', 'api-key', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv,
         key_version = excluded.key_version, updated_at = excluded.updated_at
       WHERE tier = 'provider' AND provider = excluded.provider`,
      id,
      provider,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.version,
      now,
      now,
    ).rowsWritten;
    return saved > 0
      ? { ok: true, data: null }
      : { ok: false, kind: "unavailable", reason: "Could not store the provider key" };
  }

  async providerKey(provider: string): Promise<string | undefined> {
    const dataKey = this.#dataKey;
    if (this.#lock.state !== "open" || dataKey === undefined) return undefined;
    const row = this.#row(`provider:${provider}`);
    if (
      row?.tier !== "provider" ||
      row.provider !== provider ||
      row.key_version !== dataKey.version
    )
      return undefined;
    try {
      const plain = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: row.iv,
          additionalData: itemAad(row.id, "provider", provider, row.key_version),
        },
        dataKey.key,
        row.ciphertext,
      );
      return new TextDecoder().decode(plain);
    } catch {
      return undefined;
    }
  }

  /** Owner recovery can remove an unreadable credential without opening the Vault. */
  removeProviderKey(provider: string): VaultResult<null> {
    this.#sql.exec(
      `DELETE FROM ${VAULT_ITEMS_TABLE} WHERE id = ? AND tier = 'provider' AND provider = ?`,
      `provider:${provider}`,
      provider,
    );
    return { ok: true, data: null };
  }

  // ---- Items ----

  /** Saves a new bot secret, checked: its category, name, policy, provider and value. Returns its id. */
  async saveBotSecret(
    input: NewBotSecret,
    personalId?: string,
  ): Promise<
    | { readonly ok: true; readonly id: string }
    | { readonly ok: false; readonly kind: "invalid" | "locked"; readonly reason: string }
  > {
    const refusedMetadata = secretMetadataRefusal(input);
    if (refusedMetadata !== undefined)
      return { ok: false, kind: "invalid", reason: refusedMetadata };
    // The policy first: whether it is a site login decides how short the value may be.
    const checkedInput = checkPolicy(input.policy);
    if (!checkedInput.ok) return { ok: false, kind: "invalid", reason: checkedInput.reason };
    // A new secret has no approved hosts, whatever was sent (MIPI-116).
    // An OAuth sign-in comes only from the extension that completed it (`saveOAuthCredential`, MIPI-139).
    if (checkedInput.policy.oauth !== undefined) {
      return { ok: false, kind: "invalid", reason: CONNECTED_SIGN_IN };
    }
    const checked = {
      ok: true as const,
      policy: keptApprovals(undefined, checkedInput.policy, input.policy),
    };
    const provider = this.#canonicalProvider(input.provider ?? MIPI_PROVIDER);
    if (
      personalId !== undefined &&
      (input.category !== "site-login" ||
        provider !== MIPI_PROVIDER ||
        checked.policy.login?.mode === "browser" ||
        checked.policy.login?.username === undefined ||
        checked.policy.bots.length === 0)
    ) {
      return { ok: false, kind: "invalid", reason: "A move requires a login for MiPi." };
    }
    const refusedValue = this.#secretValueRefusal(provider, input.value, checked.policy.login);
    if (refusedValue !== undefined) return { ok: false, kind: "invalid", reason: refusedValue };
    const refusedFit = this.#providerFitRefusal(provider, checked.policy);
    if (refusedFit !== undefined) return { ok: false, kind: "invalid", reason: refusedFit };
    const clash = this.#loginNameClash(undefined, input.name, checked.policy);
    if (clash !== undefined) return { ok: false, kind: "invalid", reason: clash };
    const id = personalId ?? newSecretId();
    const encrypted = await this.#encryptValue(id, "bot", provider, input.value);
    if (encrypted === undefined) return { ok: false, kind: "locked", reason: this.#lockReason() };
    const { ciphertext, iv, version } = encrypted;
    const now = this.#now();
    const fields = [
      input.category,
      input.name.trim(),
      input.hint?.trim() || null,
      JSON.stringify(checked.policy),
      provider,
      ciphertext,
      iv,
      version,
      now,
    ] as const;
    if (personalId !== undefined) {
      const changed = this.#sql.exec(
        `UPDATE ${VAULT_ITEMS_TABLE}
         SET tier = 'bot', category = ?, name = ?, hint = ?, policy = ?, provider = ?,
             ciphertext = ?, iv = ?, key_version = ?, updated_at = ?
         WHERE id = ? AND tier = 'personal' AND category = 'login'`,
        ...fields,
        id,
      ).rowsWritten;
      return changed === 0
        ? { ok: false, kind: "invalid", reason: "The personal login is no longer available." }
        : { ok: true, id };
    }
    this.#sql.exec(
      `INSERT INTO ${VAULT_ITEMS_TABLE}
         (id, tier, category, name, hint, policy, provider, ciphertext, iv, key_version, created_at, updated_at)
       VALUES (?, 'bot', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ...fields,
      now,
    );
    return { ok: true, id };
  }

  async #encryptValue(id: string, tier: "bot" | "provider", provider: string, value: string) {
    if (this.#dataKey === undefined || this.#lock.state !== "open") return undefined;
    const { key, version } = this.#dataKey;
    const iv = randomBytes(12);
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: itemAad(id, tier, provider, version) },
      key,
      new TextEncoder().encode(value),
    );
    return { ciphertext, iv, version };
  }

  /**
   * Why a login can't take `name` (MIPI-116): another login for the same site already has it. Bots see a login's name,
   * never its username, so the name is what tells two accounts on one site apart, for the assistant and for the owner
   * it asks. Names compare without case or surrounding spaces.
   */
  #loginNameClash(id: string | undefined, name: string, policy: SecretPolicy): string | undefined {
    if (policy.login === undefined) return undefined;
    const site = policy.hosts[0] ?? "";
    return this.#loginNameShared(id, name, site)
      ? `another login for ${site} is already named "${name.trim()}": give this one a name that tells the accounts apart, such as "${name.trim()} (work)"`
      : undefined;
  }

  /**
   * Whether another login for the same site (variants such as www. and old. count as one, `sameLoginSite`) has `name`.
   * Logins saved before MIPI-116 may share one, since bots used to see the username: such a login is marked in
   * vault_list and always asks, so the owner sees the account on the card (MIPI-116 review).
   */
  #loginNameShared(id: string | undefined, name: string, site: string): boolean {
    const wanted = name.trim().toLowerCase();
    return this.listBotSecrets().some(
      (other) =>
        other.id !== id &&
        other.policy.login !== undefined &&
        sameLoginSite(other.policy.hosts[0] ?? "", site) &&
        other.name.trim().toLowerCase() === wanted,
    );
  }

  /** Whether login `id` shares its name with another login for the same site (see `#loginNameShared`). */
  loginNameShared(id: string): boolean {
    const row = this.#row(id);
    if (row === undefined) return false;
    const read = botInfo(row);
    if (read.kind === "bad" || read.info.policy.login === undefined) return false;
    return this.#loginNameShared(id, read.info.name, read.info.policy.hosts[0] ?? "");
  }

  #canonicalProvider(id: string): string {
    return this.#aliases.get(id) ?? id;
  }

  #provider(id: string): RegisteredVaultProvider | undefined {
    return this.#providers.get(this.#canonicalProvider(id));
  }

  /**
   * Why a value can't be stored for a source: a local value and an external reference have different rules. A browser
   * login (MIPI-118) holds no password: MiPi's own, with an empty value, which is all it ever stores for one.
   */
  #secretValueRefusal(id: string, value: string, login: SiteLogin | undefined): string | undefined {
    if (login?.mode === "browser") {
      if (id !== MIPI_PROVIDER) return "a browser login is MiPi's own: it has no provider item";
      return value === ""
        ? undefined
        : "a browser login has no password: the owner signs in in the browser";
    }
    if (id === MIPI_PROVIDER) return valueRefusal(value, { login: login !== undefined });
    const provider = this.#provider(id);
    if (provider === undefined) return `the provider "${id}" isn't installed`;
    if (!this.#enabledStores().has(provider.provider)) {
      return `${provider.label} is turned off: turn it on in Settings → Vault, or choose Typed here`;
    }
    return value.length === 0 ? "a provider reference can't be empty" : undefined;
  }

  #providerFitRefusal(id: string, policy: SecretPolicy): string | undefined {
    const provider = this.#provider(id);
    if (policy.login === undefined) {
      if (provider !== undefined && provider.resolve === undefined) {
        return `${provider.label} doesn't support secrets. Replace or delete this secret in Settings → Vault`;
      }
    } else if (
      // A browser login's username is only a label: nothing is typed (MIPI-118).
      policy.login.mode !== "browser" &&
      policy.login.username === undefined &&
      (id === MIPI_PROVIDER || (provider !== undefined && provider.resolveLogin === undefined))
    ) {
      return "a site login needs a username unless its provider supplies one";
    }
    return undefined;
  }

  /** Canonical first. Keep the original key ID for decryption, since it is bound into the AAD. */
  #storedStoreKey(provider: RegisteredVaultProvider): string | undefined {
    for (const id of [provider.provider, ...(provider.aliases ?? [])]) {
      const key = storeKeyId(id);
      const row = this.#row(`provider:${key}`);
      if (row?.tier === "provider" && row.provider === key) return key;
    }
    return undefined;
  }

  async #storeCredential(provider: RegisteredVaultProvider): Promise<string | undefined> {
    if (provider.setup === undefined) return undefined;
    const key = this.#storedStoreKey(provider);
    return key === undefined ? undefined : this.providerKey(key);
  }

  installedProviders(): VaultProviderInfo[] {
    const enabled = this.#enabledStores();
    return [
      { id: MIPI_PROVIDER, label: "MiPi", secrets: true, logins: false },
      ...[...this.#providers.values()].map((provider) => {
        const { label, setup } = provider;
        return {
          id: provider.provider,
          label,
          secrets: provider.resolve !== undefined,
          logins: provider.resolveLogin !== undefined,
          enabled: enabled.has(provider.provider),
          ...(setup === undefined
            ? {}
            : {
                setup: {
                  fields: setup.fields,
                  ...(setup.help === undefined ? {} : { help: setup.help }),
                  connected: this.#storedStoreKey(provider) !== undefined,
                  choices: setup.choices !== undefined,
                },
              }),
        };
      }),
    ];
  }

  botSecret(id: string): BotSecretInfo | undefined {
    const row = this.#row(id);
    if (row?.tier !== "bot") return undefined;
    const read = botInfo(row);
    return read.kind === "ok" ? this.#canonicalBotInfo(read.info) : undefined;
  }

  /** Edits metadata while locked, or replaces the value in place under the current data key. */
  async updateBotSecret(id: string, patch: BotSecretPatch): Promise<VaultResult<VaultItem>> {
    const row = this.#row(id);
    if (row?.tier !== "bot") return { ok: false, kind: "missing", reason: "No such bot secret" };
    if (storedOAuth(row)) return { ok: false, kind: "invalid", reason: CONNECTED_SIGN_IN };
    const refused = secretMetadataRefusal(patch);
    if (refused !== undefined) return { ok: false, kind: "invalid", reason: refused };

    let policy: string | null = null;
    // Whether the secret is a site login after this edit. A Login stays a Login and a Secret a Secret (MIPI-116), so
    // nothing stored crosses between a header and a login form.
    let login: boolean;
    // The policy after this edit, to check it against the provider after this edit (MIPI-112).
    let finalPolicy: SecretPolicy;
    if (patch.policy !== undefined) {
      const checked = checkPolicy(patch.policy);
      if (!checked.ok) return { ok: false, kind: "invalid", reason: checked.reason };
      const kindChange = loginKindChange(row, checked.policy);
      if (kindChange !== undefined) return { ok: false, kind: "invalid", reason: kindChange };
      const before = botInfo(row);
      const next = keptApprovals(
        before.kind === "ok" ? before.info.policy : undefined,
        checked.policy,
        patch.policy,
      );
      policy = JSON.stringify(next);
      login = next.login !== undefined;
      finalPolicy = next;
    } else {
      const stored = botInfo(row);
      if (stored.kind === "bad") {
        return { ok: false, kind: "invalid", reason: "Replace the invalid policy before saving" };
      }
      login = stored.info.policy.login !== undefined;
      finalPolicy = stored.info.policy;
    }
    // Only when the name or the site changes: an older duplicate stays editable until the owner renames it.
    const storedPolicy = botInfo(row);
    if (
      (patch.name !== undefined && patch.name.trim() !== row.name) ||
      (storedPolicy.kind === "ok" && storedPolicy.info.policy.hosts[0] !== finalPolicy.hosts[0])
    ) {
      const clash = this.#loginNameClash(id, patch.name ?? row.name ?? "", finalPolicy);
      if (clash !== undefined) return { ok: false, kind: "invalid", reason: clash };
    }
    let encrypted:
      | { provider: string; ciphertext: ArrayBuffer; iv: Uint8Array; version: number }
      | undefined;
    if (patch.value === undefined) {
      if (
        patch.provider !== undefined &&
        this.#canonicalProvider(patch.provider) !== this.#canonicalProvider(row.provider)
      ) {
        return { ok: false, kind: "invalid", reason: "Changing provider requires a new value" };
      }
      // Header secrets from a retired source stay editable; sending still checks the provider's capabilities.
      if (login) {
        const refusedFit = this.#providerFitRefusal(row.provider, finalPolicy);
        if (refusedFit !== undefined) return { ok: false, kind: "invalid", reason: refusedFit };
      }
    } else {
      const provider = this.#canonicalProvider(patch.provider ?? row.provider);
      // The value first, so a provider that isn't installed is named as such (MIPI-112).
      const refusedValue = this.#secretValueRefusal(provider, patch.value, finalPolicy.login);
      if (refusedValue !== undefined) return { ok: false, kind: "invalid", reason: refusedValue };
      const refusedFit = this.#providerFitRefusal(provider, finalPolicy);
      if (refusedFit !== undefined) return { ok: false, kind: "invalid", reason: refusedFit };
      const value = await this.#encryptValue(id, "bot", provider, patch.value);
      if (value === undefined) return { ok: false, kind: "locked", reason: this.#lockReason() };
      encrypted = { provider, ...value };
    }

    // The DO serializes owner writes against each other and maintenance while encryption is in flight.
    const changed = this.#sql.exec(
      `UPDATE ${VAULT_ITEMS_TABLE}
       SET category = COALESCE(?, category), name = COALESCE(?, name),
           hint = CASE WHEN ? THEN ? ELSE hint END, policy = COALESCE(?, policy),
           provider = COALESCE(?, provider), ciphertext = COALESCE(?, ciphertext),
           iv = COALESCE(?, iv), key_version = COALESCE(?, key_version), updated_at = ?
       WHERE id = ? AND tier = 'bot'`,
      patch.category ?? null,
      patch.name?.trim() ?? null,
      patch.hint === undefined ? 0 : 1,
      patch.hint?.trim() || null,
      policy,
      encrypted?.provider ?? null,
      encrypted?.ciphertext ?? null,
      encrypted?.iv ?? null,
      encrypted?.version ?? null,
      this.#now(),
      id,
    ).rowsWritten;
    if (changed === 0) return { ok: false, kind: "missing", reason: "No such bot secret" };
    this.#sessions.drop(id);
    const item = this.botSecret(id);
    if (item === undefined)
      return { ok: false, kind: "invalid", reason: "The secret metadata is invalid" };
    const lastUsedAt =
      this.#sql
        .exec<{ at: number | null }>(
          `SELECT MAX(at) AS at FROM ${VAULT_AUDIT_TABLE} WHERE secret_id = ?`,
          id,
        )
        .one().at ?? undefined;
    return {
      ok: true,
      data: { item: { ...item, ...(lastUsedAt === undefined ? {} : { lastUsedAt }) } },
    };
  }

  /**
   * Deletes only bot secrets. Their audit rows stay, and a site login's session goes. An OAuth sign-in isn't one: it
   * goes with `removeOAuthCredential`, from where it was connected (MIPI-139).
   */
  removeBotSecret(id: string): boolean {
    this.#sessions.drop(id);
    if (!tableExists(this.#sql, VAULT_ITEMS_TABLE)) return false;
    const row = this.#row(id);
    if (row !== undefined && storedOAuth(row)) return false;
    return (
      this.#sql.exec(`DELETE FROM ${VAULT_ITEMS_TABLE} WHERE id = ? AND tier = 'bot'`, id)
        .rowsWritten > 0
    );
  }

  /** Replaces a bot secret's policy, checked. */
  updatePolicy(
    id: string,
    policy: unknown,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const checked = checkPolicy(policy);
    if (!checked.ok) return { ok: false, reason: checked.reason };
    const row = this.#row(id);
    if (row?.tier !== "bot") return { ok: false, reason: "no such bot secret" };
    if (storedOAuth(row)) return { ok: false, reason: CONNECTED_SIGN_IN };
    const kindChange = loginKindChange(row, checked.policy);
    if (kindChange !== undefined) return { ok: false, reason: kindChange };
    if (checked.policy.login !== undefined) {
      const refusedFit = this.#providerFitRefusal(row.provider, checked.policy);
      if (refusedFit !== undefined) return { ok: false, reason: refusedFit };
    }
    const before = botInfo(row);
    if (before.kind === "ok" && before.info.policy.hosts[0] !== checked.policy.hosts[0]) {
      const clash = this.#loginNameClash(id, row.name ?? "", checked.policy);
      if (clash !== undefined) return { ok: false, reason: clash };
    }
    const next = keptApprovals(
      before.kind === "ok" ? before.info.policy : undefined,
      checked.policy,
      policy,
    );
    this.#sessions.drop(id);
    const changed = this.#sql.exec(
      `UPDATE ${VAULT_ITEMS_TABLE} SET policy = ?, updated_at = ? WHERE id = ? AND tier = 'bot'`,
      JSON.stringify(next),
      this.#now(),
      id,
    ).rowsWritten;
    return changed > 0 ? { ok: true } : { ok: false, reason: "no such bot secret" };
  }

  /** Deletes a bot secret or a personal item. Its audit rows stay, and a site login's session goes. */
  remove(id: string): boolean {
    this.#sessions.drop(id);
    return (
      this.#sql.exec(
        `DELETE FROM ${VAULT_ITEMS_TABLE} WHERE id = ? AND tier IN ('bot', 'personal')`,
        id,
      ).rowsWritten > 0
    );
  }

  /** Stores a personal item's row as the browser encrypted it: no name, hint or policy here (COD-258). */
  putPersonal(row: PersonalRow, id: string = newSecretId()): string {
    const now = this.#now();
    this.#sql.exec(
      `INSERT INTO ${VAULT_ITEMS_TABLE}
         (id, tier, category, name, hint, policy, provider, ciphertext, iv, key_version, created_at, updated_at)
       VALUES (?, 'personal', ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
      id,
      row.category,
      MIPI_PROVIDER,
      row.ciphertext,
      row.iv,
      row.keyVersion,
      now,
      now,
    );
    return id;
  }

  #personalKeys(): PersonalKeys | undefined {
    const rows = this.#sql
      .exec<{
        id: string;
        wrapped: ArrayBuffer;
        iv: ArrayBuffer;
        params: string | null;
        key_version: number;
      }>(
        `SELECT id, wrapped, iv, params, key_version FROM ${VAULT_KEYS_TABLE} WHERE id IN (?, ?)`,
        PERSONAL_PASSPHRASE,
        PERSONAL_RECOVERY,
      )
      .toArray();
    if (rows.length === 0) return undefined;
    const passphrase = rows.find(({ id }) => id === PERSONAL_PASSPHRASE);
    const recovery = rows.find(({ id }) => id === PERSONAL_RECOVERY);
    if (
      passphrase === undefined ||
      recovery === undefined ||
      passphrase.params === null ||
      passphrase.key_version !== recovery.key_version
    )
      throw new Error("Incomplete personal vault keys");
    const encode = (row: typeof passphrase) => ({
      wrapped: toBase64(new Uint8Array(row.wrapped)),
      iv: toBase64(new Uint8Array(row.iv)),
      keyVersion: row.key_version,
    });
    const keys = {
      passphrase: { ...encode(passphrase), params: JSON.parse(passphrase.params) as unknown },
      recovery: encode(recovery),
    };
    if (!newPersonalKeys(keys)) throw new Error("Invalid stored personal vault keys");
    return keys;
  }

  personalStatus(): PersonalStatus {
    const counts = Object.fromEntries(
      PERSONAL_CATEGORIES.map((category) => [category, 0]),
    ) as PersonalCounts;
    for (const { category, count } of this.#sql.exec<{ category: string; count: number }>(
      `SELECT category, count(*) AS count FROM ${VAULT_ITEMS_TABLE} WHERE tier = 'personal' GROUP BY category`,
    )) {
      if (isPersonalCategory(category)) counts[category] = count;
    }
    const keys = this.#personalKeys();
    return keys === undefined ? { configured: false, counts } : { configured: true, counts, keys };
  }

  listPersonalItems(): PersonalItem[] {
    return this.#sql
      .exec<ItemRow>(
        `SELECT * FROM ${VAULT_ITEMS_TABLE} WHERE tier = 'personal' ORDER BY created_at, id`,
      )
      .toArray()
      .map(personalItem);
  }

  wipePersonalKeys(): VaultResult<null> {
    const row = this.#sql
      .exec("SELECT 1 FROM " + VAULT_ITEMS_TABLE + " WHERE tier = 'personal' LIMIT 1")
      .toArray()[0];
    if (row !== undefined)
      return { ok: false, kind: "locked", reason: "Old personal items still remain." };
    this.#sql.exec(
      "DELETE FROM " + VAULT_KEYS_TABLE + " WHERE id IN (?, ?)",
      PERSONAL_PASSPHRASE,
      PERSONAL_RECOVERY,
    );
    return { ok: true, data: null };
  }

  /** Re-encrypts a personal login into the bot tier in one SQLite update. The same id makes a retry safe. */
  async movePersonalLogin(id: string, input: NewBotSecret): Promise<VaultResult<VaultItem>> {
    const row = this.#row(id);
    if (row?.tier === "personal" && row.category === "login") {
      const saved = await this.saveBotSecret(input, id);
      const item = this.botSecret(id);
      // Another move can commit while encryption is in flight. Return that login on a retry.
      if (item?.policy.login !== undefined) return { ok: true, data: { item } };
      if (!saved.ok) return saved;
      return { ok: false, kind: "unavailable", reason: "The saved login could not be read." };
    }
    const item = this.botSecret(id);
    return item?.policy.login === undefined ? missingPersonal() : { ok: true, data: { item } };
  }

  removePersonalItem(id: string): VaultResult<null> {
    return this.#sql.exec(`DELETE FROM ${VAULT_ITEMS_TABLE} WHERE id = ? AND tier = 'personal'`, id)
      .rowsWritten
      ? { ok: true, data: null }
      : missingPersonal();
  }

  /** The owner-facing name of a bot secret, for approval notices and cards. */
  secretName(id: string): string | undefined {
    if (!tableExists(this.#sql, VAULT_ITEMS_TABLE)) return undefined;
    const row = this.#sql
      .exec<{ name: string | null }>(
        `SELECT name FROM ${VAULT_ITEMS_TABLE} WHERE id = ? AND tier = 'bot'`,
        id,
      )
      .toArray()[0];
    if (row !== undefined) return row.name ?? undefined;
    // A temporary login from a login card (MIPI-117): named as such on the owner's cards.
    const temporary = this.#temporary(id);
    return temporary === undefined
      ? undefined
      : `${temporary.name ?? temporary.host} (temporary login)`;
  }

  /** A site login's username, for approval cards; undefined for a header secret or no such secret (MIPI-111). */
  secretAccount(id: string): string | undefined {
    return this.botSecret(id)?.policy.login?.username;
  }

  secretAccess(id: string): BotAccess | undefined {
    // A temporary login is never remembered for a site, so its card never offers to (MIPI-117).
    return this.botSecret(id)?.policy.botAccess ?? (this.#temporary(id) ? "approve" : undefined);
  }

  /** Whether `host` is already approved for a `first-use` secret, so the card doesn't promise it again (MIPI-116). */
  secretHostApproved(id: string, host: string): boolean {
    return this.botSecret(id)?.policy.approvedHosts?.includes(normalHost(host)) === true;
  }

  /** Whether a secret lists no hosts (MIPI-116): the card flags a host the owner hasn't approved for it. */
  secretHostless(id: string): boolean {
    return this.botSecret(id)?.policy.hosts.length === 0;
  }

  secretHeader(id: string): string | undefined {
    const policy = this.botSecret(id)?.policy;
    return policy === undefined || policy.login !== undefined ? undefined : policy.inject.header;
  }

  /** The bot secrets, metadata only. A row that doesn't read back is left out (and refused when used). */
  listBotSecrets(): BotSecretInfo[] {
    if (!tableExists(this.#sql, VAULT_ITEMS_TABLE)) return [];
    return this.#sql
      .exec<ItemRow>(
        `SELECT * FROM ${VAULT_ITEMS_TABLE} WHERE tier = 'bot' ORDER BY created_at, id`,
      )
      .toArray()
      .flatMap((row) => {
        const read = botInfo(row);
        return read.kind === "ok" ? [this.#canonicalBotInfo(read.info)] : [];
      });
  }

  #canonicalBotInfo(info: BotSecretInfo): BotSecretInfo {
    return { ...info, provider: this.#canonicalProvider(info.provider) };
  }

  #row(id: string): ItemRow | undefined {
    if (!tableExists(this.#sql, VAULT_ITEMS_TABLE)) return undefined;
    return this.#sql
      .exec<ItemRow>(`SELECT * FROM ${VAULT_ITEMS_TABLE} WHERE id = ?`, id)
      .toArray()[0];
  }

  #lockReason(): string {
    return this.#lock.state === "locked" ? `locked: ${this.#lock.reason}` : "locked";
  }

  // ---- The login card (MIPI-117) ----

  /**
   * Keeps a login the owner entered on a login card without "Save to vault": encrypted under the lane's data key (the
   * username and the password together, AAD binding the row's id, conversation, bot and site), for the run that asked
   * and at most `TEMPORARY_LOGIN_TTL_MS`. Its id is a secret id, so the bot uses it like a saved login. Fails closed
   * while the vault is locked: nothing is ever stored in the clear.
   */
  async putTemporaryLogin(input: {
    readonly conversationId: number;
    readonly botId: number;
    readonly host: string;
    readonly name: string;
    readonly methods: readonly HttpMethod[];
    readonly username: string;
    readonly password: string;
    readonly run: CardRun;
    /** Whether the card approves the first read (MIPI-117): not when it warned the owner. */
    readonly coversFirstRead: boolean;
    readonly coversSignIn?: boolean;
    /** The read paths the card showed (MIPI-119), checked. */
    readonly readPaths?: readonly string[] | undefined;
  }): Promise<
    | { readonly ok: true; readonly id: string; readonly expiresAt: number }
    | { readonly ok: false; readonly kind: "invalid" | "locked"; readonly reason: string }
  > {
    const dataKey = this.#dataKey;
    if (this.#lock.state !== "open" || dataKey === undefined) {
      return { ok: false, kind: "locked", reason: this.#lockReason() };
    }
    const refused =
      usernameRefusal(input.username) ?? valueRefusal(input.password, { login: true });
    if (refused !== undefined) return { ok: false, kind: "invalid", reason: refused };
    const name = input.name.trim();
    if (name.length === 0 || name.length > MAX_NAME) {
      return { ok: false, kind: "invalid", reason: `a name is 1–${MAX_NAME} characters` };
    }
    const id = newSecretId();
    const iv = randomBytes(12);
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: ephemeralAad(
          id,
          input.conversationId,
          input.botId,
          input.host,
          dataKey.version,
        ),
      },
      dataKey.key,
      new TextEncoder().encode(
        JSON.stringify({ username: input.username, password: input.password }),
      ),
    );
    const now = this.#now();
    const expiresAt = now + TEMPORARY_LOGIN_TTL_MS;
    this.#sql.exec(
      `INSERT INTO ${VAULT_EPHEMERAL_TABLE}
         (id, kind, secret_id, conversation_id, bot_id, host, run_first, since_entry, name, methods, ciphertext, iv,
          key_version, covers_first_read, covers_sign_in, created_at, expires_at, read_paths)
       VALUES (?, 'login', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      id,
      input.conversationId,
      input.botId,
      input.host,
      input.run.runFirst,
      input.run.sinceEntry,
      name,
      JSON.stringify(input.methods),
      ciphertext,
      iv,
      dataKey.version,
      input.coversFirstRead ? 1 : 0,
      input.coversSignIn ? 1 : 0,
      now,
      expiresAt,
      input.readPaths === undefined ? null : JSON.stringify(input.readPaths),
    );
    this.#ephemeralWritten();
    this.#diag.emit({
      level: "info",
      source: "vault",
      kind: "vault.temporary_login",
      outcome: "ok",
      summary: `The owner entered a temporary login for ${input.host}`,
      detail: { secretId: id, host: input.host },
    });
    return { ok: true, id, expiresAt };
  }

  /**
   * Records that the owner answered a login card with a saved login: the card is the first-use approval of its site
   * for the run that asked. Read scope and the one browser sign-in are independent.
   */
  putCardGrant(input: {
    readonly secretId: string;
    readonly conversationId: number;
    readonly botId: number;
    readonly host: string;
    readonly run: CardRun;
    readonly coversFirstRead: boolean;
    readonly coversSignIn: boolean;
    /** The read paths the card showed (MIPI-119), checked: kept for the task only, never on the saved login. */
    readonly readPaths?: readonly string[] | undefined;
  }): void {
    const now = this.#now();
    this.#sql.exec(
      `INSERT INTO ${VAULT_EPHEMERAL_TABLE}
         (id, kind, secret_id, conversation_id, bot_id, host, run_first, since_entry, covers_first_read, covers_sign_in, created_at, expires_at, read_paths)
       VALUES (?, 'grant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET host = excluded.host, run_first = excluded.run_first,
         since_entry = excluded.since_entry, created_at = excluded.created_at, expires_at = excluded.expires_at,
         covers_first_read = excluded.covers_first_read, covers_sign_in = excluded.covers_sign_in,
         sign_in_used = 0, bot_id = excluded.bot_id, read_paths = excluded.read_paths`,
      `grant:${input.secretId}:${input.conversationId}`,
      input.secretId,
      input.conversationId,
      input.botId,
      input.host,
      input.run.runFirst,
      input.run.sinceEntry,
      input.coversFirstRead ? 1 : 0,
      input.coversSignIn ? 1 : 0,
      now,
      now + TEMPORARY_LOGIN_TTL_MS,
      input.readPaths === undefined ? null : JSON.stringify(input.readPaths),
    );
    this.#ephemeralWritten();
  }

  /**
   * The login card a call to `secretId` in this conversation answers, if any is still on (MIPI-117): its site and run,
   * and the entry from which untrusted content counts. The tool checks the run against the live one.
   */
  cardGrant(secretId: string, conversationId: number): CardGrant | undefined {
    if (!tableExists(this.#sql, VAULT_EPHEMERAL_TABLE)) return undefined;
    const row = this.#sql
      .exec<{
        kind: string;
        host: string;
        run_first: number | null;
        since_entry: number | null;
        covers_first_read: number;
        covers_sign_in: number;
        sign_in_used: number;
        read_paths: string | null;
      }>(
        `SELECT kind, host, run_first, since_entry, covers_first_read, covers_sign_in, sign_in_used, read_paths FROM ${VAULT_EPHEMERAL_TABLE}
         WHERE secret_id = ? AND conversation_id = ? AND expires_at > ? LIMIT 1`,
        secretId,
        conversationId,
        this.#now(),
      )
      .toArray()[0];
    if (row === undefined) return undefined;
    return {
      host: row.host,
      temporary: row.kind === "login",
      coversFirstRead: row.covers_first_read === 1,
      coversSignIn: row.covers_sign_in === 1,
      signInUsed: row.sign_in_used === 1,
      run: { runFirst: row.run_first, sinceEntry: row.since_entry },
      ...readPathsOf(row.read_paths),
    };
  }

  /** What a bot is told about the login a card made (MIPI-117): its id, name and site, never the username. */
  cardLogin(id: string): VaultLoginResult | undefined {
    const saved = this.botSecret(id);
    if (saved?.policy.login !== undefined) {
      return { id, name: saved.name, site: saved.policy.hosts[0] ?? "", saved: true };
    }
    const temporary = this.#temporary(id);
    return temporary === undefined
      ? undefined
      : {
          id,
          name: temporary.name ?? temporary.host,
          site: temporary.host,
          saved: false,
          expiresAt: temporary.expires_at,
        };
  }

  /** A temporary login's row, still on; never its value. */
  #temporary(id: string): EphemeralLoginRow | undefined {
    if (!tableExists(this.#sql, VAULT_EPHEMERAL_TABLE)) return undefined;
    return this.#sql
      .exec<EphemeralLoginRow>(
        `SELECT * FROM ${VAULT_EPHEMERAL_TABLE} WHERE id = ? AND kind = 'login' AND expires_at > ?`,
        id,
        this.#now(),
      )
      .toArray()[0];
  }

  #ephemeralRows(where: string, ...bindings: SqlStorageValue[]): EphemeralKey[] {
    if (!tableExists(this.#sql, VAULT_EPHEMERAL_TABLE)) return [];
    return this.#sql
      .exec<EphemeralKey>(
        `SELECT id, kind, secret_id FROM ${VAULT_EPHEMERAL_TABLE} ${where}`,
        ...bindings,
      )
      .toArray();
  }

  /** Deletes rows, and the sign-in sessions of the temporary logins among them. */
  #deleteEphemeral(rows: readonly EphemeralKey[]): number {
    for (const row of rows) {
      this.#sql.exec(`DELETE FROM ${VAULT_EPHEMERAL_TABLE} WHERE id = ?`, row.id);
      if (row.kind === "login") this.#sessions.drop(row.secret_id);
    }
    return rows.length;
  }

  nextEphemeralExpiry(): number | undefined {
    if (!tableExists(this.#sql, VAULT_EPHEMERAL_TABLE)) return undefined;
    return (
      this.#sql
        .exec<{ at: number | null }>(`SELECT MIN(expires_at) AS at FROM ${VAULT_EPHEMERAL_TABLE}`)
        .one().at ?? undefined
    );
  }

  purgeExpiredEphemeral(): number {
    return this.#deleteEphemeral(this.#ephemeralRows("WHERE expires_at <= ?", this.#now()));
  }

  /**
   * Run-scoped rows only (a temporary login, a card grant): an in-flight OAuth sign-in (MIPI-139) belongs to no run,
   * and must outlive every chat and reminder that commits while the owner signs in. It goes with its time.
   */
  ephemeralRuns(): readonly EphemeralRun[] {
    if (!tableExists(this.#sql, VAULT_EPHEMERAL_TABLE)) return [];
    return this.#sql
      .exec<{ conversation_id: number; run_first: number | null }>(
        `SELECT DISTINCT conversation_id, run_first FROM ${VAULT_EPHEMERAL_TABLE} WHERE ${RUN_KINDS}`,
      )
      .toArray()
      .map((row) => ({ conversationId: row.conversation_id, runFirst: row.run_first }));
  }

  endEphemeral(conversationId: number, ended: readonly (number | null)[]): number {
    // Only the runs named: a row a card wrote for a newer run while the sweeper looked stays.
    return ended.reduce<number>(
      (removed, runFirst) =>
        removed +
        this.#deleteEphemeral(
          this.#ephemeralRows(
            `WHERE conversation_id = ? AND run_first IS ? AND ${RUN_KINDS}`,
            conversationId,
            runFirst,
          ),
        ),
      0,
    );
  }

  /** Ends one temporary login or grant now, with its session (a run that ended, a card answer that didn't land). */
  removeEphemeral(secretId: string, conversationId?: number): void {
    this.#deleteEphemeral(
      conversationId === undefined
        ? this.#ephemeralRows("WHERE secret_id = ?", secretId)
        : this.#ephemeralRows(
            "WHERE secret_id = ? AND conversation_id = ?",
            secretId,
            conversationId,
          ),
    );
  }

  /** What a temporary login looks like to the policy: the card's site, bot and methods, with the default sign-in. */
  #temporaryInfo(row: EphemeralLoginRow): BotSecretInfo | undefined {
    let methods: unknown;
    try {
      methods = JSON.parse(row.methods ?? "null");
    } catch {
      return undefined;
    }
    const checked = checkPolicy({
      botAccess: "first-use",
      bots: [row.bot_id],
      hosts: [row.host],
      methods,
      inject: LOGIN_INJECT,
      login: defaultSiteLogin(row.host),
    });
    if (!checked.ok) return undefined;
    return {
      id: row.id,
      category: "site-login",
      name: row.name ?? row.host,
      provider: MIPI_PROVIDER,
      policy: checked.policy,
      createdAt: row.created_at,
      updatedAt: row.created_at,
    };
  }

  // ---- fetchWithSecret ----

  /**
   * Sends one request with a bot secret, by the policy. Every check runs before the value is decrypted: the lock, the
   * row, the bot, the expiry, the provider, the method, the URL (as written and parsed), the caller's headers. Then
   * the ask: a call that must ask returns `ask` unless `approved` (the owner said yes; the tool calls again, and every
   * check runs again). Then the value is decrypted, put in the policy's header, and sent with redirects followed by
   * hand, each hop checked again; a hop to another host refuses and the secret goes nowhere else. The response, its
   * headers and any error are scrubbed. Every outcome but `ask` writes an audit row. `watch` hears when the request
   * itself goes out, after all of that.
   */
  fetchWithSecret(
    call: SecretCall,
    caller: SecretCaller,
    options: { readonly approved?: boolean; readonly watch?: SendWatch } = {},
  ): Promise<SecretFetchResult> {
    return this.#fetchWithSecret(call, { kind: "bot", ...caller }, options);
  }

  /**
   * The owner's own use of a header secret, from Settings (an extension's route: listing a service's tools with it).
   * No bot and no turn, so nothing asks: the owner is the one acting. Every other check runs as for a bot: the lock,
   * the row, the expiry, the provider, the method, the URL against the secret's hosts and paths and MiPi's own hosts,
   * the headers. The response and errors are scrubbed, and one audit row is written with no conversation and the
   * tool `settings:<action>`. A site login or a temporary login is refused: those are for a bot's task.
   */
  async fetchAsOwner(
    call: OwnerSecretCall,
    owner: { readonly action: string; readonly ownHosts: readonly string[] },
  ): Promise<OwnerFetchResult> {
    const method = call.method.toUpperCase();
    const result = await this.#fetchWithSecret(
      { ...call, intent: READ_METHODS.includes(method as HttpMethod) ? "read" : "change" },
      { kind: "owner", tool: `settings:${owner.action}`, ownHosts: owner.ownHosts },
      {},
    );
    // The owner's own call never asks (`#fetchWithSecret` decides "allow" for it); fail closed should that change.
    return result.kind === "ask"
      ? { kind: "refused", reason: "the owner's own call can't ask" }
      : result;
  }

  /**
   * Signs in on the page open in the browser with a site login (MIPI-118 PR 3d): the same checks, ask, decryption,
   * provider resolution and audit as a request (`#gate`, `#decryptValue`, `#resolveValue`), then the login is typed into
   * the page by the browser (`driver.fillLogin`) instead of sent. The password never leaves the vault but into that
   * call: not to the tool, the model or an error. The live page must be the login's own site, exactly, over https.
   *
   * It is a read in the ask: under "first-use" it goes unasked only on a site the owner approved, in a turn that read
   * nothing untrusted. Opening or reading the page with the browser tools is untrusted, so a sign-in on a page MiPi
   * opened itself always asks and never remembers its site; only a page the owner put the browser on themselves can go
   * unasked (MIPI-118 Spec v3). A clean owner approval remembers the site only once both fields went in.
   */
  async signInInBrowser(
    call: BrowserSignInCall,
    caller: SecretCaller,
    driver: Pick<BrowserDriver, "fillLogin">,
    options: { readonly approved?: boolean } = {},
  ): Promise<BrowserSignInResult> {
    const secretCall: SecretCall = {
      secretId: call.secretId,
      intent: "read",
      method: "BROWSER",
      url: call.url,
    };
    const { host, path } = where(call.url);
    const audit = (decision: AuditDecision, reason: string | null) =>
      this.#appendAudit({
        secretId: clipText(call.secretId, 64),
        conversationId: caller.conversationId,
        tool: clipText(caller.tool, 64),
        method: "BROWSER",
        host: clipText(host, 253),
        path: clipText(path, 512),
        decision,
        status: null,
        reason: reason === null ? null : clipText(reason, 300),
      });
    const refuse = async (reason: string): Promise<SecretFetchResult> => {
      await audit("refused", reason);
      return { kind: "refused", reason };
    };
    const bot = { kind: "bot" as const, ...caller };
    const passed = await this.#gate(secretCall, bot, options, "browser", refuse);
    switch (passed.kind) {
      case "go":
        break;
      case "refused":
        return passed;
      case "ask": {
        const account = this.secretAccount(call.secretId);
        return {
          kind: "ask",
          secretName: passed.secretName,
          ...(account === undefined ? {} : { account }),
          host: passed.host,
          path: passed.path,
          reason: passed.reason,
        };
      }
      // A gate never sends: fail closed should that change.
      case "response":
      case "failed":
        return { kind: "refused", reason: "the vault could not check this sign-in" };
      default: {
        const _: never = passed;
        return { kind: "refused", reason: "the vault could not check this sign-in" };
      }
    }
    const { info, policy, temporary, allowed } = passed;
    const login = policy.login;
    // Refused in the gate already (a header secret, a browser-only login): fail closed should that change.
    if (login === undefined || login.mode === "browser") {
      return refusedOf(await refuse(`${info.name} has no password to sign in with`));
    }
    const decrypted = await this.#decryptValue(passed, refuse);
    if (decrypted.kind !== "ok") return refusedOf(decrypted);
    const resolved = await this.#resolveValue(passed, decrypted, refuse);
    if (resolved.kind !== "ok") return refusedOf(resolved);
    const { value, username } = resolved;
    if (username === undefined) return refusedOf(await refuse(`${info.name} has no username`));
    const pattern = scrubPattern(value);
    const clean = (text: string) => scrub(text, pattern, info.id);
    // Resolution may yield. Claim the same live grant atomically immediately before delivery.
    const grant = passed.signInGrant;
    if (
      grant &&
      this.#sql.exec(
        `UPDATE ${VAULT_EPHEMERAL_TABLE} SET sign_in_used = 1
       WHERE secret_id = ? AND conversation_id = ? AND bot_id = ? AND host = ? AND run_first IS ? AND since_entry IS ?
       AND covers_sign_in = 1 AND sign_in_used = 0 AND expires_at > ?`,
        call.secretId,
        caller.conversationId,
        caller.botId ?? null,
        passed.target,
        grant.runFirst,
        grant.sinceEntry,
        this.#now(),
      ).rowsWritten !== 1
    )
      return refusedOf(
        await refuse("The login card is no longer available. Ask for approval again."),
      );
    let filled: Awaited<ReturnType<BrowserDriver["fillLogin"]>>;
    try {
      filled = await driver.fillLogin({
        origin: passed.url.origin,
        username,
        password: value,
        ...(call.expected?.pathname === undefined
          ? {}
          : { expectedPathname: call.expected.pathname }),
        ...(call.expected?.runId === undefined ? {} : { expectedRunId: call.expected.runId }),
        ...(call.expected?.tabId === undefined ? {} : { expectedTabId: call.expected.tabId }),
        // A saved form login's field names (stored without `mode`, MIPI-118): hints for finding the fields. A
        // temporary login has none.
        ...(temporary === undefined
          ? { fields: { username: login.usernameField, password: login.passwordField } }
          : {}),
      });
    } catch (error) {
      // Only the browser's own plain reason (`BrowserError`), scrubbed all the same; anything else is named only.
      const reason =
        error instanceof BrowserError ? clean(error.message) : "the browser failed; try again";
      await audit(allowed, reason);
      return { kind: "failed", reason };
    }
    if (filled.stage === "filled" && this.#remembersSite(bot, passed)) {
      this.approveHost(info.id, passed.target);
    }
    await audit(
      allowed,
      [
        grant ? "covered by the login card" : null,
        filled.stage === "filled" ? null : "only the username went in",
      ]
        .filter((part) => part !== null)
        .join("; ") || null,
    );
    return {
      kind: "signed-in",
      page: {
        url: clean(filled.url),
        title: clean(filled.title),
        ...(filled.newTab === true ? { newTab: true } : {}),
      },
      stage: filled.stage,
      ...(filled.next === "code" ? { next: "code" as const } : {}),
    };
  }

  headerSecrets(): readonly HeaderSecretSummary[] {
    return this.listBotSecrets().flatMap(({ id, name, policy }) =>
      // A site login signs in through a form, and an OAuth sign-in is its connector's own (MIPI-139): neither is a
      // header secret to pick.
      policy.login === undefined && policy.oauth === undefined
        ? [
            {
              id,
              name,
              header: policy.inject.header,
              hosts: [...policy.hosts],
              bots: [...policy.bots],
            },
          ]
        : [],
    );
  }

  /**
   * Every check a bot secret's use passes before its value is decrypted, shared by a request (`#fetchWithSecret`) and a
   * browser sign-in (`signInInBrowser`, MIPI-118 PR 3d), so the two can never drift: the lock, the row, the bot, the
   * expiry, the provider, the URL, the ask. A refusal or an ask comes back as the call's result; otherwise what the
   * use needs next. A browser sign-in skips only the rules about a request's own method, body and headers.
   */
  async #gate(
    call: SecretCall,
    caller:
      | ({ readonly kind: "bot" } & SecretCaller)
      | {
          readonly kind: "owner";
          readonly tool: string;
          readonly ownHosts: readonly string[];
        },
    options: { readonly approved?: boolean },
    delivery: "request" | "browser",
    refuse: (reason: string) => Promise<SecretFetchResult>,
  ): Promise<SecretFetchResult | GatePassed> {
    const method = call.method.toUpperCase();
    const bot = caller.kind === "bot" ? caller : undefined;
    if (this.#lock.state !== "open" || this.#dataKey === undefined)
      return refuse(this.#lockReason());
    // Every use is one of the times expired temporary logins go (MIPI-117).
    this.purgeExpiredEphemeral();
    if (!SECRET_ID.test(call.secretId)) return refuse("no such secret");
    const row = this.#row(call.secretId);
    const temporary = row === undefined ? this.#temporary(call.secretId) : undefined;
    // A login card on this secret, for this conversation: on only for the run that asked (MIPI-117).
    const grant = bot === undefined ? undefined : this.cardGrant(call.secretId, bot.conversationId);
    if (
      bot !== undefined &&
      grant !== undefined &&
      bot.card?.sameRun !== true &&
      !grant.temporary
    ) {
      this.removeEphemeral(call.secretId, bot.conversationId);
    }
    let info: BotSecretInfo;
    if (row !== undefined) {
      if (row.tier !== "bot")
        return refuse("that item is personal; the assistant can never use it");
      const read = botInfo(row);
      if (read.kind === "bad") return refuse(`the stored secret is unreadable: ${read.reason}`);
      info = read.info;
    } else if (temporary !== undefined) {
      // A temporary login is for the chat and the run it was entered in, and nothing else (MIPI-117).
      if (bot === undefined || temporary.conversation_id !== bot.conversationId) {
        return refuse("that temporary login was entered for another chat");
      }
      if (bot.card?.sameRun !== true) {
        this.removeEphemeral(call.secretId);
        return refuse(
          `the temporary login for ${temporary.host} ended with the task it was entered for: ask the owner again with vault_request_login`,
        );
      }
      const made = this.#temporaryInfo(temporary);
      if (made === undefined) return refuse("the temporary login is unreadable");
      info = made;
    } else {
      return refuse("no such secret");
    }
    const { policy } = info;
    // A browser sign-in (MIPI-118 PR 3d) types a site login's username and password into a page: a header secret has
    // no form to fill, and a browser-only login stores no password.
    if (delivery === "browser") {
      if (policy.login === undefined) {
        return refuse(`${info.name} isn't a site login: only a site login signs in in the browser`);
      }
      if (policy.login.mode === "browser") {
        return refuse(
          `${info.name} has no password stored; use browser_ask_owner so the owner can sign in`,
        );
      }
    }
    // An OAuth sign-in is used only by the extension path that connected it, which says so (MIPI-139): never by the
    // generic secret tools, and that path never sends any other item.
    if ((policy.oauth !== undefined) !== (call.oauth === true)) {
      return refuse(
        policy.oauth !== undefined
          ? `${info.name} is a connected OAuth sign-in: only the service it was connected for uses it`
          : `${info.name} isn't a connected OAuth sign-in`,
      );
    }
    if (policy.oauth?.reconnect === true) {
      return refuse(`${info.name} needs the owner to sign in again where it was connected`);
    }
    if (bot !== undefined) {
      if (policy.botAccess === "none") return refuse(`${info.name} is not usable by the assistant`);
      if (bot.botId === undefined || !policy.bots.includes(bot.botId)) {
        return refuse(`this bot may not use ${info.name}`);
      }
    } else if (policy.login !== undefined) {
      // Signing in is a bot's task, with its own card and session (MIPI-117): Settings sends header secrets only.
      return refuse(`${info.name} is a site login: Settings can only use a header secret`);
    }
    if (policy.expiresAt !== undefined && this.#now() >= policy.expiresAt) {
      return refuse(`${info.name} has expired`);
    }
    const provider = info.provider === MIPI_PROVIDER ? undefined : this.#provider(info.provider);
    if (info.provider !== MIPI_PROVIDER && provider === undefined) {
      return refuse(`${info.name}'s provider "${info.provider}" isn't installed`);
    }
    // Reject unsupported uses before asking, decrypting or calling the provider.
    // A temporary login carries its username in its ciphertext, not its policy: nothing to fit.
    const misfit =
      temporary === undefined ? this.#providerFitRefusal(info.provider, policy) : undefined;
    if (misfit !== undefined) return refuse(`${info.name}: ${misfit}`);
    // Off in Settings: refused before anything is asked, approved or decrypted (MIPI-116).
    if (provider !== undefined && !this.#enabledStores().has(provider.provider)) {
      return refuse(
        `${info.name} comes from ${provider.label}, which is turned off. Turn it on or replace the item in Settings → Vault`,
      );
    }
    // A browser sign-in sends no request of MiPi's own: the method, body and headers rules are for one.
    const methodRefused =
      delivery === "browser" ? undefined : methodRefusal(method, call.intent, policy);
    if (methodRefused !== undefined) return refuse(methodRefused);
    if (call.body !== undefined && READ_METHODS.includes(method as HttpMethod)) {
      return refuse(`${method} sends no body`);
    }
    if (call.body !== undefined && new TextEncoder().encode(call.body).length > MAX_REQUEST_BODY) {
      return refuse(`the body is longer than ${MAX_REQUEST_BODY / 1024} KB`);
    }
    const ownHosts = caller.ownHosts ?? [];
    const checked = urlRefusal(call.url, policy, ownHosts);
    if (checked.kind === "refused") return refuse(checked.reason);
    const target = normalHost(checked.url.hostname);
    // A secret with no listed hosts (MIPI-116) is bound to this call's host from here: every redirect hop and sign-in
    // address is checked against it, so a redirect can never carry the secret to a host nobody approved.
    const bound: SecretPolicy = policy.hosts.length === 0 ? { ...policy, hosts: [target] } : policy;
    const headerRefused = headerRefusal(call.headers ?? {}, bound);
    if (headerRefused !== undefined) return refuse(headerRefused);
    // A browser-only login stores no password: the owner signs in to it themselves in the browser (MIPI-118), so a
    // plain request refuses before anything is asked or decrypted, and the owner never approves a use that can't
    // happen. A form login signs in in the browser through `signInInBrowser` (PR 3d).
    if (policy.login?.mode === "browser") return refuse(`${info.name}: ${BROWSER_ROUTE}`);

    // A login sharing its name with another for the same site always asks: the assistant can't tell the accounts
    // apart, and the card names the account (MIPI-116 review). A temporary login is never listed, so never shares.
    const sharedName =
      row !== undefined &&
      policy.login !== undefined &&
      this.#loginNameShared(row.id, info.name, policy.hosts[0] ?? "");
    // The owner, from Settings, is the one acting: nothing to ask (`fetchAsOwner`).
    const reason: VaultAskReason | undefined =
      bot === undefined
        ? undefined
        : // "none" was refused above; asking is the closed answer should it get here.
          policy.botAccess === "none"
          ? "always-ask"
          : sharedName
            ? "shared-name"
            : askReason(
                policy.botAccess,
                call.intent,
                bot.facts,
                policy.approvedHosts?.includes(target) === true,
                target,
                // An owner's Allow covers changes sent as POST only: the one method a caller marks this way.
                call.allowlisted === true && method === "POST",
                {
                  ...(call.targetSourceId === undefined
                    ? {}
                    : { targetSourceId: call.targetSourceId }),
                  ...(call.sharePolicy === undefined ? {} : { sharePolicy: call.sharePolicy }),
                },
                call.reads === true && method === "POST",
              );
    const decision = reason === undefined ? "allow" : "ask";
    // The login card is the owner's first-use approval of its site for the run that asked (MIPI-117): reads there go
    // without a second card, unless something untrusted was read after the owner answered. Changes still ask. A card
    // that warned the owner (the run read outside content, or didn't start with them) approves no read: signing in on
    // it is not consent to what the bot does next. Nor is it consent to input that joined the run after it: a relay
    // or bot message, or a reminder (MIPI-117 review).
    // A card with read paths (MIPI-119) covers every read inside them for its run, not just the first, while nothing
    // else untrusted was read since (`cardFacts` leaves those reads out); a read outside them asks.
    const sameTask =
      bot !== undefined &&
      !sharedName &&
      grant !== undefined &&
      bot.card?.sameRun === true &&
      !bot.facts.nonOwnerInput &&
      !bot.facts.automated &&
      grant.host === target &&
      !crossHost(bot.facts, target);
    const coversRead =
      delivery === "request" &&
      sameTask &&
      grant.coversFirstRead &&
      (grant.readPaths === undefined || inReadPaths(checked.url.pathname, grant.readPaths)) &&
      bot.card.cleanSinceCard &&
      call.intent === "read";
    // An owner-entered login authorizes one browser handoff even after reading the page.
    // A retry in this task asks again, including when a clean first use remembered the host.
    const signInGrant =
      delivery === "browser" &&
      sameTask &&
      grant.coversSignIn &&
      !grant.signInUsed &&
      options.approved !== true
        ? grant.run
        : undefined;
    const retry =
      delivery === "browser" && bot?.card?.sameRun === true && grant?.signInUsed === true;
    if ((decision === "ask" || retry) && options.approved !== true && !coversRead && !signInGrant) {
      return {
        kind: "ask",
        secretName: info.name,
        method,
        host: target,
        path: checked.url.pathname,
        reason: reason ?? "always-ask",
      };
    }
    const allowed: AuditDecision =
      signInGrant !== undefined || retry || decision === "ask" || bot === undefined
        ? "approved"
        : "allowed";
    // A read that goes only because the card's read paths cover it (MIPI-119) stays inside them on every redirect hop.
    const readScope =
      coversRead &&
      decision === "ask" &&
      options.approved !== true &&
      grant?.readPaths !== undefined
        ? grant.readPaths
        : undefined;

    return {
      kind: "go",
      info,
      policy,
      row,
      temporary,
      provider,
      url: checked.url,
      target,
      bound,
      ownHosts,
      sharedName,
      allowed,
      ...(signInGrant ? { signInGrant } : {}),
      readScope,
    };
  }

  /**
   * The stored value, decrypted only now that every check passed: an item's, or a temporary login's with its username
   * (MIPI-117). A site login's username otherwise is the stored one, or a provider's resolved later.
   */
  async #decryptValue(
    passed: GatePassed,
    refuse: (reason: string) => Promise<SecretFetchResult>,
  ): Promise<SecretFetchResult | Decrypted> {
    const { row, temporary, policy } = passed;
    const dataKey = this.#dataKey;
    if (dataKey === undefined) return refuse(this.#lockReason());
    let stored: string;
    // A site login's username: the stored one, or a login provider's, resolved now with the password (MIPI-112), or a
    // temporary login's, decrypted with its password (MIPI-117).
    let username = policy.login?.username;
    try {
      if (row !== undefined) {
        const plain = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: row.iv,
            additionalData: itemAad(row.id, "bot", row.provider, row.key_version),
          },
          dataKey.key,
          row.ciphertext,
        );
        stored = new TextDecoder().decode(plain);
      } else {
        const entry = temporary!;
        const plain = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: entry.iv,
            additionalData: ephemeralAad(
              entry.id,
              entry.conversation_id,
              entry.bot_id,
              entry.host,
              entry.key_version,
            ),
          },
          dataKey.key,
          entry.ciphertext,
        );
        // Written by `putTemporaryLogin` under this AAD: read back as data all the same.
        const login: unknown = JSON.parse(new TextDecoder().decode(plain));
        if (
          typeof login !== "object" ||
          login === null ||
          !("username" in login) ||
          !("password" in login) ||
          typeof login.username !== "string" ||
          typeof login.password !== "string"
        ) {
          return refuse("the temporary login is unreadable");
        }
        stored = login.password;
        username = login.username;
      }
    } catch {
      return refuse("the stored secret doesn't decrypt");
    }
    return { kind: "ok", stored, username };
  }

  /**
   * A provider's value and username for the item, resolved now (MIPI-112), checked as MiPi would check its own: the
   * item must be for this site, the value usable, a login's username one line.
   */
  async #resolveValue(
    passed: GatePassed,
    decrypted: Decrypted,
    refuse: (reason: string) => Promise<SecretFetchResult>,
  ): Promise<
    | SecretFetchResult
    | { readonly kind: "ok"; readonly value: string; readonly username: string | undefined }
  > {
    const { info, policy, provider } = passed;
    const { stored } = decrypted;
    let username = decrypted.username;
    let value = stored;
    if (provider !== undefined) {
      try {
        const resolved = await this.#resolve(provider, stored, policy.login !== undefined);
        value = resolved.password;
        if (resolved.kind === "login") {
          // The item must be for this site, or a wrong reference sends its password elsewhere (MIPI-112 review).
          const site = policy.hosts[0] ?? "";
          if (policy.login === undefined || !loginSiteMatches(site, resolved.sites)) {
            return refuse(
              `${provider.label}'s login item for ${info.name} isn't for ${site}: add https://${site} to the item's websites`,
            );
          }
          username = resolved.username;
        }
      } catch (error) {
        // Only a provider's own safe reason (`VaultProviderError`), never other error text: it could hold what it
        // resolved, or the reference.
        const said = error instanceof VaultProviderError ? error.message.trim() : "";
        const reason = said === "" ? undefined : clipText(said, 200);
        this.#diag.emit({
          level: "warn",
          source: "vault",
          kind: "vault.provider_failed",
          outcome: "refused",
          summary: `${provider.label} couldn't resolve a bot secret${reason === undefined ? "" : `: ${reason}`}`,
          detail: { provider: provider.provider, secretId: info.id },
        });
        return refuse(
          `${provider.label} couldn't resolve ${info.name}${reason === undefined ? "" : `: ${reason}`}. Check or replace the item in Settings → Vault`,
        );
      }
    }
    if (provider !== undefined) {
      const unsafe = valueRefusal(value, { login: policy.login !== undefined });
      // The rule it broke, never the value or its length.
      if (unsafe !== undefined) {
        // A header secret's value is a whole token or cookie. A short one is most likely a password kept under a header
        // secret: say how to fix it, so the assistant doesn't invent a workaround (a sign-in needs a site login).
        const hint =
          policy.login === undefined && value.length > 0 && value.length < MIN_SECRET_LENGTH
            ? `. ${info.name} sends its value in a header, so it must be a whole token or cookie. If it holds a password, the owner can add it in Vault as a Login instead`
            : "";
        return refuse(
          `${provider.label} returned a value MiPi can't use for ${info.name}: ${unsafe}${hint}`,
        );
      }
    }
    // A login provider's username goes into the site's form: one line, at most 256 characters (MIPI-112).
    if (policy.login !== undefined && usernameRefusal(username) !== undefined) {
      return refuse(
        provider === undefined
          ? `${info.name} has no username`
          : `${provider.label} returned a username MiPi can't use for ${info.name}`,
      );
    }
    return { kind: "ok", value, username };
  }

  /**
   * Whether the owner's approval of this use remembers its site for later clean reads (MIPI-116): a clean owner read under
   * "first-use", once it worked. Not for a login sharing its name, nor a tainted, relayed or automated turn.
   */
  #remembersSite(
    caller: ({ readonly kind: "bot" } & SecretCaller) | { readonly kind: "owner" },
    passed: GatePassed,
  ): boolean {
    const bot = caller.kind === "bot" ? caller : undefined;
    const { allowed, sharedName, target } = passed;
    // The owner approved a clean owner read under "first-use": once the value resolved, any sign-in worked and the site
    // answered below 400, later clean reads on this host go without asking (MIPI-116). An approval on a tainted, relayed
    // or automated turn, or one whose value never resolved, sign-in failed or site refused, is for that one call only.
    // Nor for a login sharing its name: it asks every time until renamed, so remembering its site would promise a
    // later read that never goes unasked (MIPI-116 review).
    return (
      bot !== undefined &&
      allowed === "approved" &&
      !sharedName &&
      !bot.facts.untrustedRun &&
      !bot.facts.nonOwnerInput &&
      !bot.facts.automated &&
      !crossHost(bot.facts, target)
    );
  }

  async #fetchWithSecret(
    call: SecretCall,
    caller:
      | ({ readonly kind: "bot" } & SecretCaller)
      | {
          readonly kind: "owner";
          readonly tool: string;
          readonly ownHosts: readonly string[];
        },
    options: { readonly approved?: boolean; readonly watch?: SendWatch },
  ): Promise<SecretFetchResult> {
    const method = call.method.toUpperCase();
    const { host, path } = where(call.url);
    const bot = caller.kind === "bot" ? caller : undefined;
    const audit = (decision: AuditDecision, status: number | null, reason: string | null) =>
      this.#appendAudit({
        secretId: clipText(call.secretId, 64),
        conversationId: bot === undefined ? null : bot.conversationId,
        tool: clipText(caller.tool, 64),
        method: clipText(method, 16),
        host: clipText(host, 253),
        path: clipText(path, 512),
        decision,
        status,
        reason: reason === null ? null : clipText(reason, 300),
      });
    const refuse = async (reason: string): Promise<SecretFetchResult> => {
      await audit("refused", null, reason);
      return { kind: "refused", reason };
    };

    const passed = await this.#gate(call, caller, options, "request", refuse);
    if (passed.kind !== "go") return passed;
    const {
      info,
      policy,
      provider,
      url: checkedUrl,
      target,
      bound,
      ownHosts,
      allowed,
      readScope,
    } = passed;
    const decrypted = await this.#decryptValue(passed, refuse);
    if (decrypted.kind !== "ok") return decrypted;
    const { stored } = decrypted;
    // An OAuth sign-in (MIPI-139): its token bundle, renewed when due, its access token as a bearer token.
    if (policy.oauth !== undefined) {
      if (provider !== undefined) {
        return refuse(`${info.name}: an OAuth sign-in is kept in MiPi's own vault only`);
      }
      return this.#sendOAuth(
        call,
        method,
        checkedUrl,
        bound,
        ownHosts,
        info,
        stored,
        refuse,
        (result) => this.#settle(result, allowed, audit),
        options.watch,
      );
    }
    const resolved = await this.#resolveValue(passed, decrypted, refuse);
    if (resolved.kind !== "ok") return resolved;
    const { value, username } = resolved;
    const rememberSite = this.#remembersSite(caller, passed);
    // A successful read can confirm both first-use access and the form sign-in method. Only first-use access
    // depends on the owner's approval above.
    const settle = async (
      result: Extract<SecretFetchResult, { kind: "response" | "failed" }>,
      formLogin?: FormSiteLogin,
    ): Promise<SecretFetchResult> => {
      if (call.intent === "read" && result.kind === "response" && result.status < 400) {
        if (rememberSite) this.approveHost(info.id, target);
        if (formLogin !== undefined) {
          const page = formLogin.page;
          const loginPage =
            page !== undefined && normalHost(new URL(page).hostname) === target ? page : undefined;
          const known = this.#siteSignIns.get(target);
          if (
            known?.method !== "form" ||
            (loginPage !== undefined && known.loginPage !== loginPage)
          ) {
            this.#siteSignIns.record(target, {
              method: "form",
              ...(loginPage === undefined ? {} : { loginPage }),
            });
          }
        }
      }
      return this.#settle(result, allowed, audit);
    };
    const pattern = scrubPattern(value);
    if (policy.login === undefined) {
      const result = await this.#send(
        call,
        method,
        checkedUrl,
        bound,
        ownHosts,
        value,
        (text) => scrub(text, pattern, info.id),
        undefined,
        readScope,
        options.watch,
      );
      // Only a login's session can be signed out; a header secret never gets here.
      return settle(
        result.kind === "signed-out" ? { kind: "failed", reason: "signed out" } : result,
      );
    }

    // A site login: the value is the password. Send the session, signing in when there is none or it ended.
    // The username as resolved now (checked above): a login provider's replaces any stored display label (MIPI-112).
    // A browser-only login was refused in the gate; fail closed should that change.
    if (policy.login.mode === "browser") return refuse(`${info.name}: ${BROWSER_ROUTE}`);
    const login = { ...policy.login, username: username as string };
    // What the session was made from: the login settings, the username and the password as resolved now (a
    // provider's too, so a username or password changed in Bitwarden signs in again). Held in memory only, as a hash.
    const fingerprint = hex(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(`${JSON.stringify(login)}\0${value}`),
        ),
      ),
    );
    const forLogin = { ...policy, paths: undefined };
    const userAgent = `mipi/${MIPI_VERSION}`;
    let session: LoginSession = { cookies: new Map(), seen: new Set() };
    // The password, and every cookie value the session has seen: a value the site rotated or cleared during this call
    // is hidden too, should the site echo it.
    // Longest first, so a value that starts with another (a rotated session id) is replaced whole.
    const clean = (text: string): string =>
      [...new Set([value, ...session.seen, ...session.cookies.values()])]
        // Cookies keep the full floor, so a short one (`theme=dark`) never blanks ordinary text.
        .filter((secret) => secret === value || valueRefusal(secret) === undefined)
        .sort((a, b) => b.length - a.length)
        .reduce(
          (cleaned, secret) =>
            scrub(cleaned, secret === value ? pattern : scrubPattern(secret), info.id),
          text,
        );
    const loginFailed = (): void =>
      this.#diag.emit({
        level: "warn",
        source: "vault",
        kind: "vault.login_failed",
        outcome: "refused",
        summary: `Signing in for ${info.name} failed`,
        detail: { secretId: info.id },
      });
    for (let attempt = 0; ; attempt++) {
      const kept = attempt === 0 ? this.#sessions.get(info.id, fingerprint) : undefined;
      if (kept === undefined) {
        let signed: Awaited<ReturnType<typeof signIn>>;
        // The sign-in gets the same deadline as a request: a site that doesn't answer refuses.
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(new Error("timeout")), this.#timeoutMs);
        try {
          signed = await signIn(login, value, {
            send: (request) => this.#fetch(new Request(request, { signal: deadline.signal })),
            now: this.#now,
            userAgent,
            allowed: (url) => {
              const checkedUrl = urlRefusal(url.toString(), forLogin, ownHosts);
              return checkedUrl.kind === "refused" ? checkedUrl.reason : undefined;
            },
            ownHosts,
          });
        } catch (error) {
          const said = deadline.signal.aborted
            ? `no answer within ${Math.round(this.#timeoutMs / 1000)} seconds`
            : error instanceof Error
              ? error.message
              : String(error);
          loginFailed();
          // Scrubbed before it is cut, so a value across the cut can't slip through.
          return refuse(`couldn't sign in to ${info.name}: ${clipText(clean(said), 200)}`);
        } finally {
          clearTimeout(timer);
        }
        if (signed.kind === "refused") {
          loginFailed();
          return refuse(`couldn't sign in to ${info.name}: ${clean(signed.reason)}`);
        }
        const seen = new Set(session.seen);
        remember(seen, signed.seen);
        session = { cookies: signed.cookies, seen };
        this.#sessions.set(info.id, fingerprint, session);
      } else {
        session = kept;
      }
      const result = await this.#send(
        call,
        method,
        checkedUrl,
        bound,
        ownHosts,
        value,
        clean,
        {
          login,
          session,
          // A 401 (or a read's 403) on a kept session may mean it ended; after a fresh sign-in, on a cold start or a
          // retry, it is the site's answer, and is returned as it is (a change is never sent twice for it).
          statusMeansSignedOut: kept !== undefined,
        },
        readScope,
        options.watch,
      );
      if (result.kind !== "signed-out") return settle(result, login);
      this.#sessions.drop(info.id);
      // Sent back to the login page by a session just made: signing in again would only repeat it.
      if (kept === undefined) {
        return settle({
          kind: "failed",
          reason: `${info.name}'s site signed MiPi out right after it signed in`,
        });
      }
    }
  }

  /**
   * Sends one request with an OAuth sign-in (MIPI-139), every check already passed. The access token goes in
   * `Authorization: Bearer`; one due to end within a minute is renewed first, and a `401` renews it once and sends
   * again. Renewals are serialized per sign-in, so concurrent calls never race a rotating refresh token. Every token
   * the call saw (the stored ones and any renewal's) is scrubbed from the response and errors, longest first.
   */
  async #sendOAuth(
    call: SecretCall,
    method: string,
    url: URL,
    policy: SecretPolicy,
    ownHosts: readonly string[],
    info: BotSecretInfo,
    stored: string,
    refuse: (reason: string) => Promise<SecretFetchResult>,
    settle: (
      result: Extract<SecretFetchResult, { kind: "response" | "failed" }>,
    ) => Promise<SecretFetchResult>,
    watch?: SendWatch,
  ): Promise<SecretFetchResult> {
    let tokens = readOAuthTokens(stored);
    if (tokens === undefined) return refuse(`${info.name}'s stored sign-in is unreadable`);
    const seen = new Set<string>(tokenStrings(tokens));
    const clean = (text: string): string =>
      [...seen]
        .filter((secret) => valueRefusal(secret, { login: true }) === undefined)
        .sort((a, b) => b.length - a.length)
        .reduce((cleaned, secret) => scrub(cleaned, scrubPattern(secret), info.id), text);
    const renew = async (force: boolean) => {
      const renewed = await this.#renewOAuth(info.id, tokens!, ownHosts, force);
      if (renewed.kind === "renewed") {
        for (const secret of tokenStrings(renewed.tokens)) seen.add(secret);
      }
      return renewed;
    };
    if (
      tokens.refreshToken !== undefined &&
      tokens.expiresAt !== undefined &&
      this.#now() >= tokens.expiresAt - OAUTH_RENEW_SKEW_MS
    ) {
      const renewed = await renew(false);
      if (renewed.kind === "refused") return refuse(clean(`${info.name}: ${renewed.reason}`));
      tokens = renewed.tokens;
    }
    // The bearer form, for this call only: the stored policy keeps `OAUTH_INJECT`, which older builds refuse.
    const bearer: SecretPolicy = {
      ...policy,
      inject: { header: "Authorization", template: "Bearer {}" },
    };
    const send = async (token: string) => {
      const result = await this.#send(
        call,
        method,
        url,
        bearer,
        ownHosts,
        token,
        clean,
        undefined,
        undefined,
        watch,
      );
      // Only a login's session can be signed out; a bearer token never gets here.
      return result.kind === "signed-out"
        ? { kind: "failed" as const, reason: "signed out" }
        : result;
    };
    let result = await send(tokens.accessToken);
    // A 401 may mean the token ended early or was revoked: renew once and send again. A request the server refused
    // for its sign-in was never carried out, so sending it again does nothing twice.
    if (result.kind === "response" && result.status === 401 && tokens.refreshToken !== undefined) {
      await watch?.turnedAway();
      const renewed = await renew(true);
      if (renewed.kind === "refused") return refuse(clean(`${info.name}: ${renewed.reason}`));
      result = await send(renewed.tokens.accessToken);
    }
    return settle(result);
  }

  /**
   * Renews an OAuth sign-in's access token with its refresh token (MIPI-139), one renewal at a time per sign-in. A call
   * that waited behind another's renewal takes the tokens it stored instead of renewing again. A refusal the server
   * gives for good (`invalid_grant` and the like) marks the sign-in for the owner to reconnect; any other failure
   * leaves it as it is. No reason quotes a token or the server's own text.
   */
  #renewOAuth(
    id: string,
    had: OAuthTokens,
    ownHosts: readonly string[],
    force: boolean,
  ): Promise<
    | { readonly kind: "renewed"; readonly tokens: OAuthTokens }
    | { readonly kind: "refused"; readonly reason: string }
  > {
    return this.#oauthRenewals.run(id, async () => {
      const current = await this.#oauthState(id);
      if (current === undefined) return { kind: "refused", reason: "the sign-in is gone" };
      const { oauth, tokens } = current;
      if (oauth.reconnect === true) {
        return {
          kind: "refused",
          reason: "the owner needs to sign in again where it was connected",
        };
      }
      // Another call renewed it while this one waited: its tokens are new enough.
      if (tokens.accessToken !== had.accessToken) return { kind: "renewed", tokens };
      if (
        !force &&
        tokens.expiresAt !== undefined &&
        this.#now() < tokens.expiresAt - OAUTH_RENEW_SKEW_MS
      ) {
        return { kind: "renewed", tokens };
      }
      if (tokens.refreshToken === undefined) {
        return { kind: "refused", reason: "the sign-in can't be renewed: sign in again" };
      }
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        resource: oauth.resource,
      });
      const answer = await oauthTokenRequest(
        oauth,
        form,
        tokens.clientSecret,
        ownHosts,
        (request) => this.#fetch(request),
        this.#timeoutMs,
        this.#now(),
      );
      switch (answer.kind) {
        case "tokens": {
          const next: OAuthTokens = {
            accessToken: answer.accessToken,
            // A server that doesn't rotate keeps the old refresh token in force.
            ...((answer.refreshToken ?? tokens.refreshToken) === undefined
              ? {}
              : { refreshToken: answer.refreshToken ?? tokens.refreshToken }),
            ...(answer.expiresAt === undefined ? {} : { expiresAt: answer.expiresAt }),
            ...(tokens.clientSecret === undefined ? {} : { clientSecret: tokens.clientSecret }),
          };
          const saved = await this.#storeOAuthTokens(id, next, answer.scopes);
          if (!saved) return { kind: "refused", reason: "the renewed sign-in couldn't be kept" };
          this.#diag.emit({
            level: "info",
            source: "vault",
            kind: "vault.oauth_renewed",
            outcome: "ok",
            summary: "An OAuth sign-in was renewed",
            detail: { secretId: id },
          });
          return { kind: "renewed", tokens: next };
        }
        case "refused": {
          if (answer.permanent) this.#markOAuthReconnect(id);
          this.#diag.emit({
            level: "warn",
            source: "vault",
            kind: "vault.oauth_renew_failed",
            outcome: "refused",
            summary: `Renewing an OAuth sign-in failed: ${answer.reason}`,
            detail: { secretId: id, permanent: answer.permanent },
          });
          return {
            kind: "refused",
            reason: answer.permanent
              ? "the service no longer accepts this sign-in: the owner needs to sign in again where it was connected"
              : `renewing the sign-in failed (${answer.reason}): try again later`,
          };
        }
        default: {
          const _: never = answer;
          return { kind: "refused", reason: "unknown renewal" };
        }
      }
    });
  }

  /** An OAuth sign-in's settings and tokens, decrypted; undefined when it isn't one or doesn't open. */
  async #oauthState(
    id: string,
  ): Promise<{ readonly oauth: OAuthPolicy; readonly tokens: OAuthTokens } | undefined> {
    const dataKey = this.#dataKey;
    if (this.#lock.state !== "open" || dataKey === undefined) return undefined;
    const row = this.#row(id);
    if (row?.tier !== "bot" || row.provider !== MIPI_PROVIDER) return undefined;
    const read = botInfo(row);
    if (read.kind === "bad" || read.info.policy.oauth === undefined) return undefined;
    try {
      const plain = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: row.iv,
          additionalData: itemAad(row.id, "bot", row.provider, row.key_version),
        },
        dataKey.key,
        row.ciphertext,
      );
      const tokens = readOAuthTokens(new TextDecoder().decode(plain));
      return tokens === undefined ? undefined : { oauth: read.info.policy.oauth, tokens };
    } catch {
      return undefined;
    }
  }

  /** Re-encrypts an OAuth sign-in's tokens under the current data key, and keeps any scopes the server named. */
  async #storeOAuthTokens(
    id: string,
    tokens: OAuthTokens,
    scopes: readonly string[] | undefined,
  ): Promise<boolean> {
    const row = this.#row(id);
    if (row?.tier !== "bot") return false;
    const read = botInfo(row);
    if (read.kind === "bad" || read.info.policy.oauth === undefined) return false;
    const encrypted = await this.#encryptValue(id, "bot", MIPI_PROVIDER, JSON.stringify(tokens));
    if (encrypted === undefined) return false;
    const policy =
      scopes === undefined
        ? undefined
        : checkPolicy({ ...read.info.policy, oauth: { ...read.info.policy.oauth, scopes } });
    return (
      this.#sql.exec(
        `UPDATE ${VAULT_ITEMS_TABLE}
         SET ciphertext = ?, iv = ?, key_version = ?, policy = COALESCE(?, policy), updated_at = ?
         WHERE id = ? AND tier = 'bot' AND provider = ?`,
        encrypted.ciphertext,
        encrypted.iv,
        encrypted.version,
        policy?.ok === true ? JSON.stringify(policy.policy) : null,
        this.#now(),
        id,
        MIPI_PROVIDER,
      ).rowsWritten > 0
    );
  }

  /** Marks an OAuth sign-in as refused for good: every call refuses until the owner signs in again. */
  #markOAuthReconnect(id: string): void {
    const row = this.#row(id);
    if (row?.tier !== "bot") return;
    const read = botInfo(row);
    if (read.kind === "bad" || read.info.policy.oauth === undefined) return;
    const checked = checkPolicy({
      ...read.info.policy,
      oauth: { ...read.info.policy.oauth, reconnect: true },
    });
    if (!checked.ok) return;
    this.#sql.exec(
      `UPDATE ${VAULT_ITEMS_TABLE} SET policy = ?, updated_at = ? WHERE id = ? AND tier = 'bot'`,
      JSON.stringify(checked.policy),
      this.#now(),
      id,
    );
  }

  // ---- OAuth sign-ins (MIPI-139) ----

  async saveOAuthCredential(input: NewOAuthCredential): Promise<OAuthSaveResult> {
    if (this.#lock.state !== "open" || this.#dataKey === undefined) {
      return { ok: false, kind: "locked", reason: this.#lockReason() };
    }
    const refusedName = secretMetadataRefusal({ category: "oauth", name: input.name });
    if (refusedName !== undefined) return { ok: false, kind: "invalid", reason: refusedName };
    const tokens = readOAuthTokens(JSON.stringify(input.tokens));
    if (tokens === undefined) {
      return { ok: false, kind: "invalid", reason: "the service's tokens can't be kept" };
    }
    const resource = URL.parse(input.oauth.resource);
    if (resource === null)
      return { ok: false, kind: "invalid", reason: "the resource isn't a URL" };
    if (input.oauth.hasClientSecret !== (tokens.clientSecret !== undefined)) {
      return { ok: false, kind: "invalid", reason: "the client secret doesn't match its settings" };
    }
    const checked = checkPolicy({
      botAccess: "auto",
      bots: [...input.bots],
      hosts: [resource.hostname],
      methods: ["POST"],
      inject: OAUTH_INJECT,
      // A new sign-in is never one waiting to reconnect.
      oauth: { ...input.oauth, reconnect: undefined },
    });
    if (!checked.ok) return { ok: false, kind: "invalid", reason: checked.reason };
    const id = newSecretId();
    const encrypted = await this.#encryptValue(id, "bot", MIPI_PROVIDER, JSON.stringify(tokens));
    if (encrypted === undefined) return { ok: false, kind: "locked", reason: this.#lockReason() };
    const now = this.#now();
    this.#sql.exec(
      `INSERT INTO ${VAULT_ITEMS_TABLE}
         (id, tier, category, name, hint, policy, provider, ciphertext, iv, key_version, created_at, updated_at)
       VALUES (?, 'bot', 'oauth', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name.trim(),
      JSON.stringify(checked.policy),
      MIPI_PROVIDER,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.version,
      now,
      now,
    );
    this.#diag.emit({
      level: "info",
      source: "vault",
      kind: "vault.oauth_connected",
      outcome: "ok",
      summary: `An OAuth sign-in was connected for ${checked.policy.hosts[0]}`,
      detail: { secretId: id, host: checked.policy.hosts[0] },
    });
    return { ok: true, id };
  }

  removeOAuthCredential(id: string): boolean {
    const row = this.#row(id);
    if (row === undefined || !storedOAuth(row)) return false;
    const removed =
      this.#sql.exec(`DELETE FROM ${VAULT_ITEMS_TABLE} WHERE id = ? AND tier = 'bot'`, id)
        .rowsWritten > 0;
    if (removed) {
      this.#diag.emit({
        level: "info",
        source: "vault",
        kind: "vault.oauth_disconnected",
        outcome: "ok",
        summary: "An OAuth sign-in was removed",
        detail: { secretId: id },
      });
    }
    return removed;
  }

  syncOAuthBots(id: string, bots: readonly number[]): boolean {
    const row = this.#row(id);
    if (row?.tier !== "bot") return false;
    const read = botInfo(row);
    if (read.kind === "bad" || read.info.policy.oauth === undefined) return false;
    const checked = checkPolicy({ ...read.info.policy, bots: [...bots] });
    if (!checked.ok) return false;
    return (
      this.#sql.exec(
        `UPDATE ${VAULT_ITEMS_TABLE} SET policy = ?, updated_at = ? WHERE id = ? AND tier = 'bot'`,
        JSON.stringify(checked.policy),
        this.#now(),
        id,
      ).rowsWritten > 0
    );
  }

  renameOAuthCredential(id: string, name: string): boolean {
    const row = this.#row(id);
    if (row === undefined || !storedOAuth(row)) return false;
    if (secretMetadataRefusal({ name }) !== undefined) return false;
    return (
      this.#sql.exec(
        `UPDATE ${VAULT_ITEMS_TABLE} SET name = ?, updated_at = ? WHERE id = ? AND tier = 'bot'`,
        name.trim(),
        this.#now(),
        id,
      ).rowsWritten > 0
    );
  }

  oauthCredentialInfo(id: string): OAuthCredentialInfo | undefined {
    const info = this.botSecret(id);
    const oauth = info?.policy.oauth;
    if (info === undefined || oauth === undefined) return undefined;
    return {
      status: oauth.reconnect === true ? "needs-reconnect" : "connected",
      clientId: oauth.clientId,
      dcr: oauth.dcr,
      ...(oauth.scopes === undefined ? {} : { scopes: [...oauth.scopes] }),
      bots: [...info.policy.bots],
    };
  }

  async putOAuthPending(
    state: string,
    payload: string,
    ttlMs: number,
    host: string,
  ): Promise<boolean> {
    const dataKey = this.#dataKey;
    if (this.#lock.state !== "open" || dataKey === undefined) return false;
    if (state.length < 16 || state.length > 256) return false;
    const iv = randomBytes(12);
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: oauthStateAad(state, dataKey.version) },
      dataKey.key,
      new TextEncoder().encode(payload),
    );
    const now = this.#now();
    // No conversation, bot or run: an in-flight sign-in is the owner's, from Settings. The sweeper leaves it to its time.
    this.#sql.exec(
      `INSERT INTO ${VAULT_EPHEMERAL_TABLE}
         (id, kind, secret_id, conversation_id, bot_id, host, run_first, since_entry, ciphertext, iv, key_version,
          created_at, expires_at)
       VALUES (?, 'oauth-state', '', 0, 0, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
      await oauthStateId(state),
      clipText(host, 253),
      ciphertext,
      iv,
      dataKey.version,
      now,
      now + ttlMs,
    );
    this.#ephemeralWritten();
    return true;
  }

  async consumeOAuthPending(state: string): Promise<string | undefined> {
    if (!tableExists(this.#sql, VAULT_EPHEMERAL_TABLE)) return undefined;
    if (state.length < 16 || state.length > 256) return undefined;
    const id = await oauthStateId(state);
    const row = this.#sql
      .exec<{ ciphertext: ArrayBuffer; iv: ArrayBuffer; key_version: number; expires_at: number }>(
        `SELECT ciphertext, iv, key_version, expires_at FROM ${VAULT_EPHEMERAL_TABLE}
         WHERE id = ? AND kind = 'oauth-state'`,
        id,
      )
      .toArray()[0];
    if (row === undefined) return undefined;
    // Single use: gone before anything else is checked, so a replay finds nothing.
    this.#sql.exec(`DELETE FROM ${VAULT_EPHEMERAL_TABLE} WHERE id = ?`, id);
    const dataKey = this.#dataKey;
    if (
      row.expires_at <= this.#now() ||
      this.#lock.state !== "open" ||
      dataKey === undefined ||
      row.key_version !== dataKey.version
    ) {
      return undefined;
    }
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: row.iv, additionalData: oauthStateAad(state, row.key_version) },
        dataKey.key,
        row.ciphertext,
      );
      return new TextDecoder().decode(plain);
    } catch {
      return undefined;
    }
  }

  /** Tells `listener` each time a row is added to `app_vault_ephemeral`, so the alarm can wake for its expiry. */
  onEphemeralWrite(listener: () => void): void {
    this.#ephemeralWritten = listener;
  }

  /**
   * Records the owner's approval of `host` for a `first-use` secret (MIPI-116), on the policy as stored: an approved
   * read, or the owner saving a secret a bot asked for on that host. Nothing for any other access, or a host the secret
   * can't go to.
   */
  approveHost(id: string, approved: string): void {
    const row = this.#row(id);
    if (row?.tier !== "bot") return;
    const read = botInfo(row);
    if (read.kind === "bad") return;
    const { policy } = read.info;
    if (policy.botAccess !== "first-use") return;
    // Compared as stored: hosts are kept normalized, so `API.Example.com ` approves api.example.com.
    const host = normalHost(approved.trim());
    if (policy.hosts.length > 0 && !policy.hosts.includes(host)) return;
    const next = withApprovedHost(policy, host);
    if (next === policy) return;
    // The same checks as any stored policy, so an approval can never make a row that doesn't read back.
    const checked = checkPolicy(next);
    if (!checked.ok) return;
    this.#sql.exec(
      `UPDATE ${VAULT_ITEMS_TABLE} SET policy = ?, updated_at = ? WHERE id = ? AND tier = 'bot'`,
      JSON.stringify(checked.policy),
      this.#now(),
      id,
    );
    this.#diag.emit({
      level: "info",
      source: "vault",
      kind: "vault.host_approved",
      outcome: "ok",
      summary: `The owner approved ${host} for a bot secret`,
      detail: { secretId: id, host },
    });
  }

  async #settle(
    result: Extract<SecretFetchResult, { kind: "response" | "failed" }>,
    allowed: AuditDecision,
    audit: (decision: AuditDecision, status: number | null, reason: string | null) => Promise<void>,
  ): Promise<SecretFetchResult> {
    switch (result.kind) {
      case "response":
        await audit(allowed, result.status, null);
        return result;
      case "failed":
        await audit(allowed, null, result.reason);
        return result;
      default: {
        const _: never = result;
        return result;
      }
    }
  }

  /** A provider's value for one call, within the request deadline: a provider that hangs refuses. */
  async #resolve(
    provider: RegisteredVaultProvider,
    reference: string,
    login: boolean,
  ): Promise<
    | { readonly kind: "secret"; readonly password: string }
    | ({ readonly kind: "login" } & ProviderLogin)
  > {
    // Every provider is optional: off in Settings, its rows refuse (MIPI-114, MIPI-116).
    if (!this.#enabledStores().has(provider.provider)) {
      throw new VaultProviderError(`it's turned off: the owner can turn it on in Settings → Vault`);
    }
    const credential = await this.#storeCredential(provider);
    return this.#withDeadline(async (fetcher) => {
      if (login && provider.resolveLogin !== undefined) {
        return { kind: "login", ...(await provider.resolveLogin(reference, fetcher, credential)) };
      }
      if (provider.resolve === undefined) {
        throw new VaultProviderError(
          "this source doesn't support secrets. Replace or delete this secret in Settings → Vault",
        );
      }
      return { kind: "secret", password: await provider.resolve(reference, fetcher, credential) };
    });
  }

  /** `run` with a fetcher bound to the request deadline: a provider that hangs refuses. */
  async #withDeadline<T>(run: (fetcher: FetchLike) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fetcher: FetchLike = (input, init) =>
        this.#fetch(new Request(input, { ...init, signal: controller.signal }));
      const running = run(fetcher);
      void running.catch(() => undefined);
      return await Promise.race([
        running,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort(new Error("timeout"));
            reject(new Error("timeout"));
          }, this.#timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ---- Connecting a provider from the web Vault (MIPI-112) ----

  /** The provider's setup and its non-local fields, checked: exactly the fields it names, each 1–1024 characters. */
  #setupOf(
    id: string,
    fields: Readonly<Record<string, string>>,
  ):
    | { readonly ok: true; readonly provider: VaultProvider; readonly setup: VaultProviderSetup }
    | { readonly ok: false; readonly kind: "missing" | "invalid"; readonly reason: string } {
    const provider = this.#provider(id);
    const setup = provider?.setup;
    if (provider === undefined || setup === undefined) {
      return { ok: false, kind: "missing", reason: "No such provider to connect" };
    }
    if (!this.#enabledStores().has(provider.provider)) {
      return {
        ok: false,
        kind: "invalid",
        reason: `Turn ${provider.label} on in Settings → Vault first`,
      };
    }
    const wanted = setup.fields.filter(({ local }) => !local).map(({ name }) => name);
    const given = Object.keys(fields);
    if (given.length !== wanted.length || wanted.some((name) => !given.includes(name))) {
      return { ok: false, kind: "invalid", reason: `Expected the fields ${wanted.join(", ")}` };
    }
    for (const name of wanted) {
      const value = fields[name]!;
      if (value.trim() === "" || value.length > 1024) {
        const label = setup.fields.find((field) => field.name === name)?.label ?? name;
        return { ok: false, kind: "invalid", reason: `Enter the ${label.toLowerCase()}` };
      }
    }
    return { ok: true, provider, setup };
  }

  /** Carry forward explicit enables under aliases and clear the previous automatic enable for a source that now connects. */
  #migrateEnabledStores(): void {
    const migrated = new Set(parseIdList(readMeta(this.#sql).vault_stores_migrated ?? ""));
    const enabled = new Set(this.#enabledStores());
    let changed = false;
    for (const provider of this.#providers.values()) {
      const { provider: id, aliases = [], setup } = provider;
      if (aliases.length === 0 || setup === undefined || migrated.has(id)) continue;
      const aliasEnabled = aliases.some((alias) => enabled.has(alias));
      for (const alias of aliases) enabled.delete(alias);
      if (aliasEnabled) enabled.add(id);
      else if (enabled.has(id) && this.#storedStoreKey(provider) === undefined) enabled.delete(id);
      migrated.add(id);
      changed = true;
    }
    if (changed) {
      writeMeta(this.#sql, {
        vault_stores_enabled: JSON.stringify([...enabled].sort()),
        vault_stores_migrated: JSON.stringify([...migrated].sort()),
      });
    }
  }

  /**
   * Once per lane (MIPI-116): a provider without a setup used to be on whenever it
   * was installed. Now every provider is off until the owner turns it on, so a lane whose bot secrets already use one
   * gets it turned on, and nothing that worked stops. Runs once, behind `vault_stores_seeded`, so turning it off later
   * sticks. A provider its rows use that isn't installed on that start waits in `vault_stores_seeded` for a later one. A provider with a setup was already off until turned on (MIPI-114), and is left as the owner set it.
   */
  #seedEnabledStores(): void {
    const seeded = readMeta(this.#sql).vault_stores_seeded;
    if (seeded === "1") return;
    // Stored data read back: a JSON array of the ids still waiting, written by a start that couldn't turn them on.
    const waiting = seeded === undefined ? undefined : parseIdList(seeded);
    const used = this.#sql
      .exec<{ provider: string }>(
        `SELECT DISTINCT provider FROM ${VAULT_ITEMS_TABLE} WHERE tier = 'bot' AND provider != ?`,
        MIPI_PROVIDER,
      )
      .toArray()
      .map(({ provider }) => this.#canonicalProvider(provider))
      // Only one without a connect step (an id that isn't installed has none we know of), and on a later start only
      // one still waiting, so a provider turned on once and then off by the owner stays off.
      .filter((id) => this.#providers.get(id)?.setup === undefined)
      .filter((id) => waiting === undefined || waiting.includes(id));
    // One that isn't installed on this start (its token unset for now, or gone) waits for a start where it is.
    const now = used.filter((id) => this.#providers.has(id));
    const later = used.filter((id) => !this.#providers.has(id));
    const next = new Set([...this.#enabledStores(), ...now]);
    writeMeta(this.#sql, {
      ...(now.length === 0 ? {} : { vault_stores_enabled: JSON.stringify([...next].sort()) }),
      vault_stores_seeded: later.length === 0 ? "1" : JSON.stringify(later.sort()),
    });
  }

  /** The providers the owner turned on in Settings (MIPI-114, MIPI-116), read back from `app_meta`. */
  #enabledStores(): ReadonlySet<string> {
    const stored = readMeta(this.#sql).vault_stores_enabled;
    return new Set(stored === undefined ? [] : parseIdList(stored));
  }

  /**
   * Turns an installed provider on or off (MIPI-114; any provider, with a setup or not, since MIPI-116). Off, it isn't
   * offered, can't be connected, and its rows refuse; a stored credential is kept, so turning it back on needs no new
   * Connect. Works while locked.
   */
  setProviderEnabled(id: string, enabled: boolean): VaultResult<null> {
    const provider = this.#provider(id);
    if (provider === undefined) {
      return { ok: false, kind: "missing", reason: "No such provider to turn on" };
    }
    const next = new Set(this.#enabledStores());
    if (enabled) next.add(provider.provider);
    else {
      next.delete(provider.provider);
      // Off means MiPi holds no login for it in memory either.
      provider.setup?.forget?.();
    }
    writeMeta(this.#sql, { vault_stores_enabled: JSON.stringify([...next].sort()) });
    this.#diag.emit({
      level: "info",
      source: "vault",
      kind: enabled ? "vault.provider_enabled" : "vault.provider_disabled",
      outcome: "ok",
      summary: `${provider.label} was turned ${enabled ? "on" : "off"}`,
      detail: { provider: provider.provider },
    });
    return { ok: true, data: null };
  }

  /**
   * The logins or secrets a connected provider offers to pick from (MIPI-114, MIPI-125): names and usernames, never a
   * password or a value. Network only, no storage writes, so the Durable Object runs it outside its exclusive section.
   */
  async providerChoices(
    id: string,
    kind: VaultChoiceKind,
  ): Promise<VaultResult<{ readonly choices: readonly VaultChoice[] }>> {
    if (this.#lock.state !== "open")
      return { ok: false, kind: "locked", reason: this.#lockReason() };
    const provider = this.#provider(id);
    const list = provider?.setup?.choices;
    const resolver = kind === "login" ? provider?.resolveLogin : provider?.resolve;
    if (provider === undefined || list === undefined || resolver === undefined) {
      return { ok: false, kind: "missing", reason: "This provider has nothing to pick from" };
    }
    if (!this.#enabledStores().has(provider.provider)) {
      return {
        ok: false,
        kind: "invalid",
        reason: `Turn ${provider.label} on in Settings → Vault first`,
      };
    }
    const credential = await this.#storeCredential(provider);
    if (credential === undefined) {
      return { ok: false, kind: "invalid", reason: `Connect ${provider.label} in Vault first` };
    }
    try {
      const choices = await this.#withDeadline((fetcher) => list(kind, fetcher, credential));
      return { ok: true, data: { choices: choices.slice(0, MAX_CHOICES) } };
    } catch (error) {
      const said = error instanceof VaultProviderError ? error.message.trim() : "";
      return {
        ok: false,
        kind: "invalid",
        reason: `${provider.label} couldn't list its entries${said === "" ? "" : `: ${clipText(said, 200)}`}`,
      };
    }
  }

  /** A provider's own safe reason, or a generic one: never other error text, which could quote a field. */
  #setupFailure(
    provider: VaultProvider,
    error: unknown,
  ): { readonly ok: false; readonly kind: "invalid"; readonly reason: string } {
    const said = error instanceof VaultProviderError ? error.message.trim() : "";
    return {
      ok: false,
      kind: "invalid",
      reason: said === "" ? `${provider.label} couldn't be connected` : clipText(said, 200),
    };
  }

  /** Step one of connecting `id`: how the browser derives the key from the local field. */
  async beginProviderSetup(
    id: string,
    fields: Readonly<Record<string, string>>,
  ): Promise<VaultResult<{ readonly kdf: PassphraseKdf }>> {
    if (this.#lock.state !== "open")
      return { ok: false, kind: "locked", reason: this.#lockReason() };
    const checked = this.#setupOf(id, fields);
    if (!checked.ok) return checked;
    try {
      const kdf = await this.#withDeadline((fetcher) => checked.setup.begin(fields, fetcher));
      return { ok: true, data: { kdf } };
    } catch (error) {
      return this.#setupFailure(checked.provider, error);
    }
  }

  /**
   * Step two, the network half: the derived key and the fields become the credential, checked against the provider. It
   * touches no storage, so the Durable Object can run it outside its exclusive section and take that only for
   * `storeProviderCredential` (MIPI-112 review): a slow provider never stalls chat, doors or alarms.
   */
  async connectProvider(
    id: string,
    fields: Readonly<Record<string, string>>,
    derivedKey: Uint8Array<ArrayBuffer>,
  ): Promise<VaultResult<{ readonly credential: string }>> {
    try {
      if (this.#lock.state !== "open") {
        return { ok: false, kind: "locked", reason: this.#lockReason() };
      }
      const checked = this.#setupOf(id, fields);
      if (!checked.ok) return checked;
      try {
        const credential = await this.#withDeadline((fetcher) =>
          checked.setup.finish(fields, derivedKey, fetcher),
        );
        return { ok: true, data: { credential } };
      } catch (error) {
        return this.#setupFailure(checked.provider, error);
      }
    } finally {
      derivedKey.fill(0);
    }
  }

  /** Step two, the storage half: keeps a credential `connectProvider` checked, encrypted under the lane key. */
  async storeProviderCredential(id: string, credential: string): Promise<VaultResult<null>> {
    const provider = this.#provider(id);
    if (provider?.setup === undefined) {
      return { ok: false, kind: "missing", reason: "No such provider to connect" };
    }
    const saved = await this.saveProviderKey(storeKeyId(provider.provider), credential);
    if (saved.ok) {
      for (const alias of provider.aliases ?? []) this.removeProviderKey(storeKeyId(alias));
      provider.setup.forget?.();
      this.#diag.emit({
        level: "info",
        source: "vault",
        kind: "vault.provider_connected",
        outcome: "ok",
        summary: `${provider.label} was connected`,
        detail: { provider: provider.provider },
      });
    }
    return saved;
  }

  /** Both halves of step two in one call, for callers that hold no exclusive section (tests, scripts). */
  async finishProviderSetup(
    id: string,
    fields: Readonly<Record<string, string>>,
    derivedKey: Uint8Array<ArrayBuffer>,
  ): Promise<VaultResult<null>> {
    const connected = await this.connectProvider(id, fields, derivedKey);
    if (!connected.ok) return connected;
    return this.storeProviderCredential(id, connected.data.credential);
  }

  /**
   * Forgets a connected provider's credential, and whatever the provider keeps in memory for it (a login, keys); its
   * rows refuse until it is connected again. Works while locked. This doesn't revoke the credential at the provider.
   */
  disconnectProvider(id: string): VaultResult<null> {
    const provider = this.#provider(id);
    const setup = provider?.setup;
    if (provider === undefined || setup === undefined) {
      return { ok: false, kind: "missing", reason: "No such provider to connect" };
    }
    setup.forget?.();
    for (const key of [provider.provider, ...(provider.aliases ?? [])]) {
      this.removeProviderKey(storeKeyId(key));
    }
    this.#diag.emit({
      level: "info",
      source: "vault",
      kind: "vault.provider_disconnected",
      outcome: "ok",
      summary: `${provider.label} was disconnected`,
      detail: { provider: provider.provider },
    });
    return { ok: true, data: null };
  }

  /** Records the owner's no (or a timeout) to an asked call. */
  async recordDenied(
    call: SecretCall,
    caller: Pick<SecretCaller, "conversationId" | "tool">,
    reason: string,
  ): Promise<void> {
    const { host, path } = where(call.url);
    await this.#appendAudit({
      secretId: clipText(call.secretId, 64),
      conversationId: caller.conversationId,
      tool: clipText(caller.tool, 64),
      method: clipText(call.method.toUpperCase(), 16),
      host: clipText(host, 253),
      path: clipText(path, 512),
      decision: "denied",
      status: null,
      reason: clipText(reason, 300),
    });
  }

  async #send(
    call: SecretCall,
    method: string,
    first: URL,
    policy: SecretPolicy,
    ownHosts: readonly string[],
    value: string,
    clean: (text: string) => string,
    session?: {
      readonly login: NonNullable<SecretPolicy["login"]>;
      readonly session: LoginSession;
      readonly statusMeansSignedOut: boolean;
    },
    /** A login card's read paths, when they are why this read goes unasked (MIPI-119): every hop stays inside them. */
    readScope?: readonly string[],
    watch?: SendWatch,
  ): Promise<
    Extract<SecretFetchResult, { kind: "response" | "failed" }> | { readonly kind: "signed-out" }
  > {
    // Before the deadline starts: what it stores is no part of the site's time to answer.
    await watch?.sending();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), this.#timeoutMs);
    const failed = (reason: string) => ({ kind: "failed" as const, reason: clean(reason) });
    let url = first;
    try {
      for (let hop = 0; ; hop++) {
        const headers = new Headers(call.headers ?? {});
        if (!headers.has("User-Agent")) headers.set("User-Agent", `mipi/${MIPI_VERSION}`);
        // A function, so `$&`, `$$` and the like in a value are never read as replacement patterns.
        if (session === undefined) {
          headers.set(
            policy.inject.header,
            policy.inject.template.replace("{}", () => value),
          );
        } else {
          // A login sends its session as it stands now: the site may have renewed a cookie on the hop before.
          headers.set(policy.inject.header, cookieHeader(session.session.cookies));
        }
        const response = await this.#fetch(
          new Request(url, {
            method,
            headers,
            redirect: "manual",
            signal: controller.signal,
            ...(call.body === undefined || hop > 0 ? {} : { body: call.body }),
          }),
        );
        if (session !== undefined) {
          const lines = response.headers.getSetCookie();
          // Remembered before the jar changes: a rotated or cleared value is still scrubbed.
          remember(session.session.seen, setCookieValues(lines));
          applySetCookies(session.session.cookies, lines, this.#now());
          const out = signedOut(response, url, session.login, method);
          if (out === "redirect" || (out === "status" && session.statusMeansSignedOut)) {
            await response.body?.cancel().catch(() => undefined);
            // A 401 ran nothing. A redirect to the login page may come after the work was done.
            if (out === "status") await watch?.turnedAway();
            return { kind: "signed-out" };
          }
        }
        const location = response.headers.get("Location");
        const redirect = response.status >= 300 && response.status < 400 && location !== null;
        // Only reads follow a redirect: a change is answered with the redirect itself.
        if (redirect && READ_METHODS.includes(method as HttpMethod)) {
          await response.body?.cancel().catch(() => undefined);
          if (hop >= MAX_REDIRECTS) return failed(`more than ${MAX_REDIRECTS} redirects`);
          let next: URL;
          try {
            next = new URL(location, url);
          } catch {
            return failed("it redirects to an address that isn't a URL");
          }
          // `URL` drops tabs and newlines and trims spaces before it resolves dot segments: refused as written.
          const unsafe = addressRefusal(location);
          if (unsafe !== undefined) return failed(`it redirects to a refused address: ${unsafe}`);
          const rawPath = rawPathOf(location) ?? location.split(/[?#]/)[0]!;
          const rawRefused = rawPathRefusal(rawPath);
          if (rawRefused !== undefined)
            return failed(`it redirects to a refused path: ${rawRefused}`);
          if (normalHost(next.hostname) !== normalHost(url.hostname)) {
            return failed(
              `it redirects to ${normalHost(next.hostname)}; the secret was not sent there`,
            );
          }
          const checked = urlRefusal(next.toString(), policy, ownHosts);
          if (checked.kind === "refused")
            return failed(`it redirects where the secret can't go: ${checked.reason}`);
          if (readScope !== undefined && !inReadPaths(checked.url.pathname, readScope))
            return failed(
              `it redirects to ${checked.url.pathname}, outside the paths the owner approved on the login card`,
            );
          url = checked.url;
          continue;
        }
        const { bytes, cut } = await readCapped(response, clampRawBytes(call.maxRawBytes));
        const body = new TextDecoder().decode(bytes);
        const headersOut: [string, string][] = [];
        response.headers.forEach((headerValue, name) => {
          // A session cookie is a credential of its own: never shown to the model.
          if (name.toLowerCase() !== "set-cookie") headersOut.push([name, clean(headerValue)]);
        });
        return {
          kind: "response",
          url: clean(url.toString()),
          status: response.status,
          statusText: clean(response.statusText),
          headers: headersOut,
          body: clean(body),
          cut,
        };
      }
    } catch (error) {
      if (controller.signal.aborted) {
        return failed(`no full answer within ${Math.round(this.#timeoutMs / 1000)} seconds`);
      }
      return failed(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }
  }

  // ---- Audit ----

  #appendAudit(input: AuditInput): Promise<void> {
    const append = async () => {
      const last = this.#sql
        .exec<{ id: number; hash: string }>(
          `SELECT id, hash FROM ${VAULT_AUDIT_TABLE} ORDER BY id DESC LIMIT 1`,
        )
        .toArray()[0];
      const prevHash = last?.hash ?? AUDIT_GENESIS;
      const row = { ...input, id: (last?.id ?? 0) + 1, at: this.#now() };
      const hash = await auditHash(prevHash, row);
      this.#sql.exec(
        `INSERT INTO ${VAULT_AUDIT_TABLE}
           (id, at, secret_id, conversation_id, tool, method, host, path, decision, status, reason, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.at,
        row.secretId,
        row.conversationId,
        row.tool,
        row.method,
        row.host,
        row.path,
        row.decision,
        row.status,
        row.reason,
        prevHash,
        hash,
      );
    };
    const next = this.#auditTail.then(append, append);
    this.#auditTail = next.catch(() => undefined);
    return next;
  }

  /** The audit rows, oldest first, after `after` (an id). */
  readAudit({
    after = 0,
    limit = 100,
  }: { readonly after?: number; readonly limit?: number } = {}): AuditRow[] {
    if (!tableExists(this.#sql, VAULT_AUDIT_TABLE)) return [];
    return this.#sql
      .exec<StoredAuditRow>(
        `SELECT * FROM ${VAULT_AUDIT_TABLE} WHERE id > ? ORDER BY id LIMIT ?`,
        after,
        limit,
      )
      .toArray()
      .map(auditRow);
  }

  lastUsedBySecret(): ReadonlyMap<string, number> {
    if (!tableExists(this.#sql, VAULT_AUDIT_TABLE)) return new Map();
    return new Map(
      this.#sql
        .exec<{ secret_id: string; at: number }>(
          `SELECT secret_id, MAX(at) AS at FROM ${VAULT_AUDIT_TABLE} GROUP BY secret_id`,
        )
        .toArray()
        .map(({ secret_id, at }) => [secret_id, at]),
    );
  }

  /** Newest first, before an audit id. Deleted bot secrets remain readable while they have audit rows. */
  readSecretAudit(
    id: string,
    { before, limit = 100 }: SecretAuditQuery = {},
  ): AuditRow[] | undefined {
    const item = this.#row(id);
    if (item !== undefined && item.tier !== "bot") return undefined;
    if (!tableExists(this.#sql, VAULT_AUDIT_TABLE)) return item === undefined ? undefined : [];
    const rows = this.#sql
      .exec<StoredAuditRow>(
        `SELECT * FROM ${VAULT_AUDIT_TABLE} WHERE secret_id = ?
         AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`,
        id,
        before ?? null,
        before ?? null,
        Math.max(1, Math.min(limit, MAX_SECRET_AUDIT_ROWS)),
      )
      .toArray();
    if (
      item === undefined &&
      rows.length === 0 &&
      this.#sql.exec(`SELECT 1 FROM ${VAULT_AUDIT_TABLE} WHERE secret_id = ? LIMIT 1`, id).toArray()
        .length === 0
    ) {
      return undefined;
    }
    return rows.map(auditRow);
  }

  /**
   * Checks the whole chain: ids without a gap from 1, each row's previous hash the hash before it, each hash its own.
   * Returns the first row that doesn't hold. The audit is never trimmed; a later cap must keep a pruning anchor.
   */
  async verifyAudit(): Promise<
    { readonly ok: true; readonly rows: number } | { readonly ok: false; readonly at: number }
  > {
    let prevHash = AUDIT_GENESIS;
    let expected = 1;
    for (;;) {
      const page = this.readAudit({ after: expected - 1, limit: 500 });
      for (const row of page) {
        if (row.id !== expected || row.prevHash !== prevHash) return { ok: false, at: expected };
        if ((await auditHash(prevHash, row)) !== row.hash) return { ok: false, at: row.id };
        prevHash = row.hash;
        expected += 1;
      }
      if (page.length < 500) return { ok: true, rows: expected - 1 };
    }
  }
}

/** The run a login card was answered in (MIPI-117): `run.first`, and the newest entry when the owner answered. */
export type CardRun = { readonly runFirst: number | null; readonly sinceEntry: number | null };

/** A login card that still counts as the owner's approval of its site for its run (`Vault.cardGrant`). */
export type CardGrant = {
  readonly host: string;
  /** A temporary login: it ends with the run. */
  readonly temporary: boolean;
  /** Whether the card approved the first read: not a card that warned the owner (MIPI-117). */
  readonly coversFirstRead: boolean;
  readonly coversSignIn: boolean;
  readonly signInUsed: boolean;
  readonly run: CardRun;
  /** The read paths the card showed (MIPI-119): reads there go unasked for the task, while nothing else is read. */
  readonly readPaths?: readonly string[];
};

/** Stored read paths, read back as data: anything the grammar refuses reads as none, so the card covers less. */
function readPathsOf(stored: string | null): { readonly readPaths?: readonly string[] } {
  if (stored === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return {};
  }
  const checked = checkLoginReadPaths(parsed);
  return checked.ok && checked.paths !== undefined ? { readPaths: checked.paths } : {};
}

type EphemeralKey = { id: string; kind: string; secret_id: string };

/** The `app_vault_ephemeral` kinds that belong to a run and end with it (`EphemeralSweeper`). */
const RUN_KINDS = "kind IN ('login', 'grant')";

type EphemeralLoginRow = {
  id: string;
  kind: string;
  secret_id: string;
  conversation_id: number;
  bot_id: number;
  host: string;
  run_first: number | null;
  since_entry: number | null;
  name: string | null;
  methods: string | null;
  ciphertext: ArrayBuffer;
  iv: ArrayBuffer;
  key_version: number;
  created_at: number;
  expires_at: number;
};

/** The AAD of a temporary login (MIPI-117): its id, conversation, bot, site and key version, so it can't move. */
const ephemeralAad = (
  id: string,
  conversationId: number,
  botId: number,
  host: string,
  keyVersion: number,
): Uint8Array =>
  new TextEncoder().encode(
    `mipi-vault:ephemeral-login:v1\0${id}\0${conversationId}\0${botId}\0${host}\0${keyVersion}`,
  );

/**
 * Why a new policy can't replace a row's: a Login stays a Login, and a Secret never becomes one (MIPI-116), not even
 * with a new value. A Secret's value isn't a password, and a password must never go out as a header value. To change
 * kind, the owner adds a new item.
 */
function loginKindChange(row: ItemRow, next: SecretPolicy): string | undefined {
  let stored: unknown;
  try {
    stored = row.policy === null ? undefined : JSON.parse(row.policy);
  } catch {
    return undefined;
  }
  // `login` is read from stored JSON an older or broken build may have written: checked as data.
  const wasLogin =
    typeof stored === "object" &&
    stored !== null &&
    "login" in stored &&
    stored.login !== undefined;
  if (wasLogin && next.login === undefined) {
    return "a login can't become a secret: add a new secret instead";
  }
  if (!wasLogin && next.login !== undefined) {
    return "a secret can't become a login: add a new login instead";
  }
  // Nothing becomes an OAuth sign-in by an edit (MIPI-139): only the extension that completed one saves it.
  if (next.oauth !== undefined) return CONNECTED_SIGN_IN;
  // A form login holds a password and a browser login holds none (MIPI-118): crossing would keep a password nothing
  // uses, or leave a form login with no password. Stored data: `mode` is absent on a form login.
  const storedLogin: unknown =
    typeof stored === "object" && stored !== null && "login" in stored ? stored.login : undefined;
  const wasBrowser =
    typeof storedLogin === "object" &&
    storedLogin !== null &&
    "mode" in storedLogin &&
    storedLogin.mode === "browser";
  if (next.login !== undefined && wasBrowser !== (next.login.mode === "browser")) {
    return wasBrowser
      ? "a browser login can't become a form login: add a new login instead"
      : "a form login can't become a browser login: add a new login instead";
  }
  return undefined;
}

/** Why the generic Vault routes won't make, edit or delete an OAuth sign-in (MIPI-139). Names no extension. */
const CONNECTED_SIGN_IN =
  "a connected OAuth sign-in is managed where it was connected: connect, reconnect or disconnect it there";

/**
 * Whether a stored row is an OAuth sign-in, read as data (an older or broken build may have written it): its policy
 * names `oauth`, whether or not the rest of it reads back.
 */
function storedOAuth(row: ItemRow): boolean {
  if (row.tier !== "bot" || row.policy === null) return false;
  let stored: unknown;
  try {
    stored = JSON.parse(row.policy);
  } catch {
    return false;
  }
  return (
    typeof stored === "object" && stored !== null && "oauth" in stored && stored.oauth !== undefined
  );
}

/** The ciphertext of an OAuth sign-in, read back as data: every token a string the vault can send. */
function readOAuthTokens(text: string): OAuthTokens | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { accessToken, refreshToken, expiresAt, clientSecret } = parsed as Record<string, unknown>;
  if (typeof accessToken !== "string" || valueRefusal(accessToken) !== undefined) return undefined;
  if (
    refreshToken !== undefined &&
    (typeof refreshToken !== "string" || valueRefusal(refreshToken) !== undefined)
  ) {
    return undefined;
  }
  if (expiresAt !== undefined && !Number.isSafeInteger(expiresAt)) return undefined;
  if (
    clientSecret !== undefined &&
    (typeof clientSecret !== "string" || valueRefusal(clientSecret, { login: true }) !== undefined)
  ) {
    return undefined;
  }
  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken: refreshToken as string }),
    ...(expiresAt === undefined ? {} : { expiresAt: expiresAt as number }),
    ...(clientSecret === undefined ? {} : { clientSecret: clientSecret as string }),
  };
}

/** Every secret string in a token bundle: what the scrubber hides from a response. */
const tokenStrings = (tokens: OAuthTokens): string[] =>
  [tokens.accessToken, tokens.refreshToken, tokens.clientSecret].filter(
    (value): value is string => value !== undefined,
  );

/** The id an in-flight OAuth sign-in's row is kept under: a hash of its `state`, never the state itself. */
async function oauthStateId(state: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));
  return `oauth:${hex(new Uint8Array(digest))}`;
}

/** The AAD of an in-flight OAuth sign-in (MIPI-139): its state and key version, so only that state's callback opens it. */
const oauthStateAad = (state: string, keyVersion: number): Uint8Array =>
  new TextEncoder().encode(`mipi-vault:oauth-state:v1\0${state}\0${keyVersion}`);

/** A renewal tried within this much of an access token's end, so a call never goes out with one about to lapse. */
const OAUTH_RENEW_SKEW_MS = 60_000;

function secretMetadataRefusal({ category, name, hint }: BotSecretPatch): string | undefined {
  if (category !== undefined) {
    const refused = categoryRefusal(category);
    if (refused !== undefined) return refused;
  }
  if (name !== undefined && (name.trim().length === 0 || name.trim().length > MAX_NAME)) {
    return `a name is 1–${MAX_NAME} characters`;
  }
  if ((hint?.length ?? 0) > MAX_HINT) return `a hint is at most ${MAX_HINT} characters`;
  return undefined;
}

/** A stored bot row read back: the trust boundary for what an older or broken build wrote. */
function botInfo(
  row: ItemRow,
):
  | { readonly kind: "ok"; readonly info: BotSecretInfo }
  | { readonly kind: "bad"; readonly reason: string } {
  const bad = (reason: string) => ({ kind: "bad" as const, reason });
  if (row.name === null) return bad("it has no name");
  if (row.policy === null) return bad("it has no policy");
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.policy);
  } catch {
    return bad("its policy isn't JSON");
  }
  const checked = checkPolicy(parsed);
  if (!checked.ok) return bad(`its policy is invalid: ${checked.reason}`);
  if (categoryRefusal(row.category) !== undefined) return bad("its category is personal only");
  const info: BotSecretInfo = {
    id: row.id,
    category: row.category,
    name: row.name,
    ...(row.hint === null ? {} : { hint: row.hint }),
    provider: row.provider,
    policy: checked.policy,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return { kind: "ok", info };
}

async function importAesKey(
  raw: Uint8Array,
  usages: ("encrypt" | "decrypt")[],
): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, usages);
}

/** The data key, unwrapped; undefined when the key or the AAD doesn't match. */
async function unwrapDataKey(
  kek: CryptoKey,
  stored: { readonly wrapped: ArrayBuffer; readonly iv: ArrayBuffer; readonly key_version: number },
): Promise<{ readonly key: CryptoKey; readonly raw: Uint8Array } | undefined> {
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: stored.iv, additionalData: dataKeyAad(stored.key_version) },
        kek,
        stored.wrapped,
      ),
    );
  } catch {
    return undefined;
  }
  if (raw.length !== 32) return undefined;
  return { key: await importAesKey(raw, ["encrypt", "decrypt"]), raw };
}

// ---- Who is calling ----

/**
 * The bot a conversation acts for: MiPi or a purpose bot is itself, a cobot is its bot (`meta.bot`). A side chat
 * (MIPI-136), a chat from before bots, a fork and a subagent act for none, so they match no grant.
 */
export async function resolveBotId(
  tx: Tx,
  conversationId: ConversationId,
): Promise<number | undefined> {
  const meta = await tx.doc(ConversationMeta, conversationId);
  switch (meta.kind) {
    case "main":
    case "bot":
      return conversationId;
    case "cobot":
      return meta.bot;
    case "chat":
    case undefined:
      return undefined;
    default: {
      const _: never = meta.kind;
      return undefined;
    }
  }
}

const hostsOfEntries = (entries: readonly PrivateOriginEntry[]): string[] =>
  [...new Set(entries.map(({ host }) => host))].sort();

/**
 * What the ask decision needs to know about the running turn: whether the chat can still see untrusted content (since
 * its last plain reset, MIPI-122), whether any input
 * has authority other than the owner's (or there is none), and whether any is automated. Read in the tool's commit.
 */
export async function askFacts(
  tx: Parameters<typeof runTouched>[0] & Tx,
  registry: Pick<RegistrySnapshot, "extension">,
  conversationId: ConversationId,
  callId?: string,
): Promise<AskFacts> {
  return turnFacts(
    tx,
    connectorsOf(registry).origins,
    untrustedToolNames(registry),
    conversationId,
    callId,
  );
}

/** `askFacts` from the parts themselves: the composition's origins and untrusted tools (the approval card, MIPI-117). */
export async function turnFacts(
  tx: Parameters<typeof runTouched>[0] & Tx,
  origins: Pick<Origins, "runInputs">,
  untrustedTools: ReadonlySet<string>,
  conversationId: ConversationId,
  callId?: string,
): Promise<AskFacts> {
  const inputs = await origins.runInputs(tx, conversationId);
  const entries = await readOriginEntries(tx, conversationId);
  return {
    // The chat, not just this run (MIPI-122): a page or a secret's response read in an earlier turn is still in the
    // model's context until a plain reset, and can steer this call as well.
    untrustedRun: await contextTouched(tx, conversationId, untrustedTools, callId),
    nonOwnerInput: inputs.length === 0 || inputs.some(({ authority }) => authority !== "owner"),
    // Fails closed (MIPI-154): an input whose registration names no authority counts as external, automated or not.
    externalInput: !ownersRun(inputs),
    externalSources: [
      ...new Set(
        inputs.filter(({ authority }) => !ownersOwn(authority)).map(({ origin }) => origin.source),
      ),
    ],
    automated: inputs.some(({ origin }) => origin.automated),
    privateOrigins: hostsOfEntries(entries),
    privateOriginEntries: entries,
  };
}

/**
 * The run a login card is answered in (MIPI-117): its `run.first`, and the newest entry of the conversation, from which
 * untrusted content counts against the card. Undefined when no run is live: the task that asked has ended.
 */
export async function cardRunOf(
  tx: Tx,
  conversationId: ConversationId,
): Promise<CardRun | undefined> {
  const run = (await tx.doc(LiveDoc, conversationId)).run;
  if (run === undefined) return undefined;
  const newest = await tx.scanEntries({ conversationId, order: "descending" }, 1);
  const since = newest.items[0]?.id;
  return {
    runFirst: run.first === undefined ? null : Number(run.first),
    sinceEntry: since === undefined ? null : Number(since),
  };
}

/** The live run's `run.first` (null when it has none), or undefined when no run is live (MIPI-117). */
export async function liveRunFirst(
  tx: Tx,
  conversationId: ConversationId,
): Promise<number | null | undefined> {
  const run = (await tx.doc(LiveDoc, conversationId)).run;
  return run === undefined ? undefined : run.first === undefined ? null : Number(run.first);
}

/**
 * What a call needs to know about the login card on its secret (MIPI-117): whether the live run is the one the card was
 * answered in, and whether nothing untrusted was read since. Read in the tool's commit.
 */
export async function cardFacts(
  tx: Parameters<typeof runTouched>[0] & Tx,
  registry: Pick<RegistrySnapshot, "extension">,
  conversationId: ConversationId,
  grant: CardGrant,
  callId?: string,
  /** Calls that don't count against the card: its own reads inside its read paths (MIPI-119). */
  ignoreCall?: Parameters<typeof runTouched>[5],
): Promise<{ readonly sameRun: boolean; readonly cleanSinceCard: boolean }> {
  const live = await liveRunFirst(tx, conversationId);
  if (live === undefined || live !== grant.run.runFirst)
    return { sameRun: false, cleanSinceCard: false };
  const since = grant.run.sinceEntry === null ? undefined : (grant.run.sinceEntry as EntryId);
  return {
    sameRun: true,
    cleanSinceCard: !(await runTouched(
      tx,
      conversationId,
      untrustedToolNames(registry),
      callId,
      since,
      ignoreCall,
    )),
  };
}

/** A JSON array of ids kept in `app_meta`, read back: only strings count, and anything else reads as none. */
function parseIdList(stored: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
}

// ---- Binding ----

/** The vault of the agent a registry belongs to (a tool's `api.registry`). Throws when it has none. */
export function vaultOf(registry: Pick<RegistrySnapshot, "extension">): Vault {
  const vault = boundVault(registry);
  if (!(vault instanceof Vault)) throw new Error("This agent has no vault");
  return vault;
}
