/**
 * Site sign-in memory (MIPI-118): what MiPi has learned about signing in to a site, keyed by host and kept outside the
 * Vault's items: which method worked last, the login page it found, the sign-in provider hosts the owner approved for
 * it, and whether the site needs the owner (`needsOwner`) once a headless browser attempt was stopped.
 *
 * It holds no secret, so it stays in exports. Method and provider hosts are written only once a sign-in worked;
 * `needsOwner` when a headless attempt stops. Until a browser backend is turned on, the vault records what it learns
 * here but never acts on it, so a site remembered as needing a browser still gets its form tried.
 *
 * Core code: it names no door, extension, provider or site.
 */
import { refusedUrl } from "./outbound.ts";
import { normalHost } from "./settings.ts";
import { addressRefusal, loginSiteCheck, rawPathOf, rawPathRefusal } from "./vault-policy.ts";

export const SITE_SIGNIN_TABLE = "app_site_signin";

export const SIGN_IN_METHODS = ["form", "browser"] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];

/** Why a site needs the owner at the browser: what stopped the headless attempt. */
export const NEEDS_OWNER = ["2fa", "captcha", "sso", "passkey"] as const;
export type NeedsOwner = (typeof NEEDS_OWNER)[number];

/** The most provider hosts one site keeps: Browser Run's guardrail list holds 50 entries, the site's own included. */
export const MAX_PROVIDER_HOSTS = 16;

export interface SiteSignIn {
  readonly host: string;
  readonly method?: SignInMethod;
  /** The login page found for the site, an https URL on its host. */
  readonly loginPage?: string;
  /** Sign-in provider hosts the owner added or approved for this site: exact hosts or `*.host`. */
  readonly providerHosts: readonly string[];
  readonly needsOwner?: NeedsOwner;
  readonly updatedAt: number;
}

/** What one write changes: a field left out stays; `null` clears it. */
export interface SiteSignInChange {
  readonly method?: SignInMethod | null;
  readonly loginPage?: string | null;
  /** Added to the hosts kept, never replacing them: only the owner clears a site. */
  readonly providerHosts?: readonly string[];
  readonly needsOwner?: NeedsOwner | null;
}

type Row = {
  host: string;
  method: string | null;
  login_page: string | null;
  provider_hosts: string | null;
  needs_owner: string | null;
  updated_at: number;
};

/** A provider host as kept: lowercase, no trailing dot; an exact public host or its wildcard (MIPI-118). */
export function providerHostOf(raw: string): string | undefined {
  const trimmed = raw.trim();
  const wild = trimmed.startsWith("*.");
  const base = wild ? trimmed.slice(2) : trimmed;
  if (/\s/.test(base)) return undefined;
  const checked = loginSiteCheck(base, []);
  if (!checked.ok) return undefined;
  return wild ? `*.${checked.host}` : checked.host;
}

function loginPageOf(address: string, host: string): string | undefined {
  const raw = rawPathOf(address);
  if (
    raw === undefined ||
    addressRefusal(address) !== undefined ||
    rawPathRefusal(raw) !== undefined
  ) {
    return undefined;
  }
  const url = URL.parse(address);
  if (
    url === null ||
    url.protocol !== "https:" ||
    normalHost(url.hostname) !== host ||
    refusedUrl(url) !== undefined ||
    rawPathRefusal(url.pathname) !== undefined
  ) {
    return undefined;
  }
  return url.toString();
}

const oneOf = <T extends string>(values: readonly T[], value: string | null): T | undefined =>
  value !== null && (values as readonly string[]).includes(value) ? (value as T) : undefined;

/** A stored row read back as data: an older or broken build may have written it, so anything unknown is dropped. */
function readRow(row: Row): SiteSignIn | undefined {
  const site = loginSiteCheck(row.host, []);
  if (!site.ok || site.host !== row.host) return undefined;
  let hosts: unknown = [];
  try {
    hosts = row.provider_hosts === null ? [] : JSON.parse(row.provider_hosts);
  } catch {
    hosts = [];
  }
  const providerHosts = Array.isArray(hosts)
    ? hosts.flatMap((host) => {
        const kept = typeof host === "string" ? providerHostOf(host) : undefined;
        return kept === undefined ? [] : [kept];
      })
    : [];
  const method = oneOf(SIGN_IN_METHODS, row.method);
  const needsOwner = oneOf(NEEDS_OWNER, row.needs_owner);
  const loginPage = row.login_page === null ? undefined : loginPageOf(row.login_page, row.host);
  return {
    host: row.host,
    ...(method === undefined ? {} : { method }),
    ...(loginPage === undefined ? {} : { loginPage }),
    providerHosts: [...new Set(providerHosts)]
      .filter((host) => host !== row.host)
      .slice(0, MAX_PROVIDER_HOSTS),
    ...(needsOwner === undefined ? {} : { needsOwner }),
    updatedAt: row.updated_at,
  };
}

const tableExists = (sql: SqlStorage): boolean =>
  sql
    .exec<{ found: number }>(
      "SELECT COUNT(*) AS found FROM sqlite_master WHERE type = 'table' AND name = ?",
      SITE_SIGNIN_TABLE,
    )
    .one().found > 0;

export class SiteSignIns {
  readonly #sql: SqlStorage;
  readonly #now: () => number;

  constructor(sql: SqlStorage, now: () => number = Date.now) {
    this.#sql = sql;
    this.#now = now;
  }

  /** Makes the table: when the agent opens, never while maintenance runs (an export fingerprints the schema). */
  ensureTable(): void {
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${SITE_SIGNIN_TABLE} (
         host TEXT PRIMARY KEY,
         method TEXT,
         login_page TEXT,
         provider_hosts TEXT,
         needs_owner TEXT,
         updated_at INTEGER NOT NULL
       )`,
    );
  }

  get(host: string): SiteSignIn | undefined {
    if (!tableExists(this.#sql)) return undefined;
    const row = this.#sql
      .exec<Row>(`SELECT * FROM ${SITE_SIGNIN_TABLE} WHERE host = ?`, normalHost(host))
      .toArray()[0];
    return row === undefined ? undefined : readRow(row);
  }

  list(): SiteSignIn[] {
    if (!tableExists(this.#sql)) return [];
    return this.#sql
      .exec<Row>(`SELECT * FROM ${SITE_SIGNIN_TABLE} ORDER BY host`)
      .toArray()
      .map(readRow)
      .filter((row) => row !== undefined);
  }

  /**
   * Records what was learned about `host`. A login page off the host, or a provider host that isn't a host name, is
   * refused whole: nothing is written. Returns why, or undefined once written.
   */
  record(host: string, change: SiteSignInChange): string | undefined {
    const checked = loginSiteCheck(host, []);
    if (!checked.ok) return checked.reason;
    const site = checked.host;
    let loginPage: string | null | undefined = change.loginPage;
    if (typeof loginPage === "string") {
      loginPage = loginPageOf(loginPage, site);
      if (loginPage === undefined) return `the login page must be a safe https address on ${site}`;
    }
    const added: string[] = [];
    for (const raw of change.providerHosts ?? []) {
      const kept = providerHostOf(raw);
      if (kept === undefined) return `"${raw}" isn't a host name or *.host`;
      if (kept === site) continue;
      added.push(kept);
    }
    const before = this.get(site);
    const providerHosts = [...new Set([...(before?.providerHosts ?? []), ...added])];
    if (providerHosts.length > MAX_PROVIDER_HOSTS) {
      return `a site keeps at most ${MAX_PROVIDER_HOSTS} sign-in provider hosts`;
    }
    const pick = <T>(next: T | null | undefined, kept: T | undefined): T | null =>
      next === undefined ? (kept ?? null) : next;
    this.#sql.exec(
      `INSERT INTO ${SITE_SIGNIN_TABLE} (host, method, login_page, provider_hosts, needs_owner, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (host) DO UPDATE SET method = excluded.method, login_page = excluded.login_page,
         provider_hosts = excluded.provider_hosts, needs_owner = excluded.needs_owner,
         updated_at = excluded.updated_at`,
      site,
      pick(change.method, before?.method),
      pick(loginPage, before?.loginPage),
      JSON.stringify(providerHosts),
      pick(change.needsOwner, before?.needsOwner),
      this.#now(),
    );
    return undefined;
  }

  /** Forgets one site (the owner's Clear in Settings → Browser). */
  clear(host: string): boolean {
    if (!tableExists(this.#sql)) return false;
    return (
      this.#sql.exec(`DELETE FROM ${SITE_SIGNIN_TABLE} WHERE host = ?`, normalHost(host))
        .rowsWritten > 0
    );
  }

  /** Forgets every site (Clear all). */
  clearAll(): number {
    if (!tableExists(this.#sql)) return 0;
    return this.#sql.exec(`DELETE FROM ${SITE_SIGNIN_TABLE}`).rowsWritten;
  }
}
