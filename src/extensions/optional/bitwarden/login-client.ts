/**
 * Bitwarden Password Manager over HTTP (MIPI-112): log in with a dedicated account's personal API key, then read one
 * login item's username and password, or one Secure Note's text as a secret (MIPI-125).
 *
 * - The login (`POST {identity}/connect/token`, `client_credentials` with scope `api`) answers a bearer token and the
 *   account's private key, wrapped with the user key the lane secret holds. The bearer and the keys are kept in memory
 *   only, until a minute before the bearer expires. Concurrent calls share one login; a 401 drops it and logs in once
 *   more. The device identifier is derived from the client id, so Bitwarden sees one device, not a new one per login.
 * - Organization keys come from `GET {api}/accounts/profile`, once per login, and only when an item needs one. Only
 *   the organization an item belongs to is unwrapped, so another organization's key in a format MiPi can't read
 *   doesn't break this one. A 401 on the profile, like one on the item, drops the login and logs in once more.
 * - Each item is read fresh (`GET {api}/ciphers/<uuid>`) on every call, never `/sync` (a whole vault can pass
 *   `MAX_BODY` and the Worker's CPU). Usernames, passwords and notes are never cached.
 * - Requests never follow a redirect and read at most `MAX_BODY` bytes (the helpers in `client.ts`).
 *
 * Isolation is the account's, not this code's: a personal API key reads its whole account, so the lane uses a
 * dedicated account that sees only the collection meant for MiPi (`docs/vault.md`).
 *
 * Errors are `VaultProviderError`s in MiPi's own words, never with a token, a body, a username, a password or a note.
 */
import type { FetchLike } from "../../../agent/providers.ts";
import {
  type LoginSite,
  type ProviderLogin,
  VaultProviderError,
} from "../../../agent/vault-connector.ts";
import type { VaultChoice, VaultChoiceKind } from "../../../lib/vault.ts";
import { EXPIRY_MARGIN_MS, isRecord, readJson, refusalReason, send, under } from "./client.ts";
import {
  decryptText,
  type EncKeys,
  importKeys,
  isUuid,
  type LoginToken,
  type WebCryptoKey,
  openOrganizationKey,
  openPrivateKey,
  openWrappedKey,
} from "./crypto.ts";

/** Bitwarden's device type for an SDK client. */
const DEVICE_TYPE = "21";
const DEVICE_NAME = "MiPi";
/** Bitwarden's cipher type for a login item. */
const LOGIN_TYPE = 1;
/** Bitwarden's cipher type for a Secure Note: its text is the item's `Notes`. */
const NOTE_TYPE = 2;
/** Bitwarden's "master password re-prompt" setting on an item. */
const REPROMPT_PASSWORD = 1;
/** Bitwarden's URI match types: what a website on a login item matches. */
const MATCH_DOMAIN = 0;
const MATCH_HOST = 1;
const MATCH_STARTS_WITH = 2;
const MATCH_EXACT = 3;
/** At most this many websites are read from one item. */
const MAX_URIS = 32;

interface Session {
  readonly bearer: string;
  readonly userKeys: EncKeys;
  /** Undefined when the account has no key pair (then it can't read organization items). */
  readonly privateKey: WebCryptoKey | undefined;
  readonly expiresAt: number;
  /** The organizations' wrapped keys by id, read once per session when an item first needs one. */
  wrappedOrgKeys: Promise<OrgKeysRead> | undefined;
  /** The organizations' keys this session has unwrapped, by id. */
  readonly orgKeys: Map<string, Promise<EncKeys>>;
}

type Unauthorized = { readonly kind: "unauthorized" };
const UNAUTHORIZED: Unauthorized = { kind: "unauthorized" };

type OrgKeysRead =
  | { readonly kind: "keys"; readonly keys: ReadonlyMap<string, string> }
  | Unauthorized;

type ItemRead = { readonly kind: "item"; readonly body: Record<string, unknown> } | Unauthorized;

type Opened<T> = { readonly kind: "opened"; readonly value: T } | Unauthorized;

/** A stable UUID-shaped device id for a client id: the same account always logs in as the same device. */
export async function deviceIdentifier(clientId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`mipi-device:${clientId}`)),
  );
  const hex = [...digest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
}

/** A field Bitwarden may name in PascalCase (the identity server) or camelCase (newer answers). */
export function field(body: Record<string, unknown>, pascal: string): unknown {
  return body[pascal] ?? body[pascal.charAt(0).toLowerCase() + pascal.slice(1)];
}

/** The wrapped private key from a login answer: `PrivateKey`, or a newer answer's `AccountKeys`. */
export function wrappedPrivateKey(body: Record<string, unknown>): string | undefined {
  const direct = field(body, "PrivateKey");
  if (typeof direct === "string" && direct !== "") return direct;
  const accountKeys = field(body, "AccountKeys");
  if (!isRecord(accountKeys)) return undefined;
  const pair = field(accountKeys, "PublicKeyEncryptionKeyPair");
  if (!isRecord(pair)) return undefined;
  const wrapped = field(pair, "WrappedPrivateKey");
  return typeof wrapped === "string" && wrapped !== "" ? wrapped : undefined;
}

/** The personal API key login's form body: `client_credentials`, scope `api`, as one stable SDK device. */
export async function loginForm(clientId: string, clientSecret: string): Promise<string> {
  return new URLSearchParams({
    grant_type: "client_credentials",
    scope: "api",
    client_id: clientId,
    client_secret: clientSecret,
    deviceType: DEVICE_TYPE,
    deviceIdentifier: await deviceIdentifier(clientId),
    deviceName: DEVICE_NAME,
  }).toString();
}

export interface BitwardenLoginClientOptions {
  readonly token: LoginToken;
  readonly identityUrl: string;
  readonly apiUrl: string;
  readonly now?: () => number;
}

export class BitwardenLoginClient {
  readonly #token: LoginToken;
  readonly #identityUrl: string;
  readonly #apiUrl: string;
  readonly #now: () => number;
  #userKeys: Promise<EncKeys> | undefined;
  #session: Session | undefined;
  #login: Promise<Session> | undefined;

  constructor(options: BitwardenLoginClientOptions) {
    this.#token = options.token;
    this.#identityUrl = options.identityUrl;
    this.#apiUrl = options.apiUrl;
    this.#now = options.now ?? Date.now;
  }

  /** The username and password of the login item `reference` (its UUID), read now. */
  resolveLogin(reference: string, fetcher: FetchLike): Promise<ProviderLogin> {
    return this.#resolve(reference, fetcher, "login", openLogin);
  }

  /** The one-line text of the Secure Note `reference` (its UUID), read now (MIPI-125). */
  resolveSecret(reference: string, fetcher: FetchLike): Promise<string> {
    return this.#resolve(reference, fetcher, "secret", openNote);
  }

  async #resolve<T>(
    reference: string,
    fetcher: FetchLike,
    kind: VaultChoiceKind,
    open: (body: Record<string, unknown>, keys: EncKeys) => Promise<T>,
  ): Promise<T> {
    const id = reference.trim().toLowerCase();
    // Checked before it goes into the path.
    if (!isUuid(id)) throw new VaultProviderError("the reference isn't a Bitwarden item UUID");
    for (let attempt = 0; attempt < 2; attempt++) {
      const session = await this.#sessionFor(fetcher);
      const read = await this.#readItem(id, session, fetcher);
      const opened =
        read.kind === "unauthorized"
          ? read
          : await this.#openItem(id, kind, read.body, session, fetcher, open);
      if (opened.kind === "opened") return opened.value;
      // The bearer was revoked or expired early (on the item or the profile): log in once more.
      this.#drop(session);
    }
    throw new VaultProviderError("Bitwarden refused the login (401)");
  }

  /**
   * Forgets this client: the login and its keys, and the raw user key bytes it was made with, zeroed (MIPI-114
   * review). The credential string it came from can't be zeroed (strings are immutable); it goes with the provider's
   * reference to it. A call still in flight fails rather than using a forgotten key.
   */
  dispose(): void {
    this.#session = undefined;
    this.#login = undefined;
    this.#userKeys = undefined;
    this.#token.userKey.fill(0);
  }

  #drop(session: Session): void {
    if (this.#session === session) this.#session = undefined;
  }

  async #sessionFor(fetcher: FetchLike): Promise<Session> {
    const session = this.#session;
    if (session !== undefined && this.#now() < session.expiresAt) return session;
    this.#session = undefined;
    this.#login ??= this.#logIn(fetcher).finally(() => {
      this.#login = undefined;
    });
    return this.#login;
  }

  async #logIn(fetcher: FetchLike): Promise<Session> {
    // Imported once from a copy (the import zeroes what it is given), so a failed import that isn't pinned retries
    // with the real key, not zeros. The token's own bytes go when the client does.
    this.#userKeys ??= importKeys(this.#token.userKey.slice()).catch((error: unknown) => {
      this.#userKeys = undefined;
      throw error;
    });
    const userKeys = await this.#userKeys;
    const response = await send(
      fetcher,
      under(this.#identityUrl, "connect/token"),
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=utf-8",
          accept: "application/json",
        },
        body: await loginForm(this.#token.clientId, this.#token.clientSecret),
      },
      "login",
    );
    if (!response.ok) {
      if (response.status !== 400 && response.status !== 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new VaultProviderError(`Bitwarden's login failed (${response.status})`);
      }
      const reason = await refusalReason(response, [
        this.#token.clientSecret,
        this.#token.clientId,
      ]);
      throw new VaultProviderError(
        `Bitwarden refused the API key${reason === undefined ? "" : ` (${reason})`}; it may be rotated or the account disabled: connect it again in Vault`,
      );
    }
    const body = await readJson(response, "login");
    const { access_token: bearer, expires_in: expiresIn } = body;
    if (
      typeof bearer !== "string" ||
      bearer === "" ||
      typeof expiresIn !== "number" ||
      !Number.isFinite(expiresIn)
    ) {
      throw new VaultProviderError("Bitwarden's login answer is missing fields");
    }
    const wrapped = wrappedPrivateKey(body);
    const privateKey = wrapped === undefined ? undefined : await openPrivateKey(wrapped, userKeys);
    const session: Session = {
      bearer,
      userKeys,
      privateKey,
      expiresAt: this.#now() + Math.max(0, expiresIn * 1000 - EXPIRY_MARGIN_MS),
      wrappedOrgKeys: undefined,
      orgKeys: new Map(),
    };
    this.#session = session;
    return session;
  }

  async #readItem(id: string, session: Session, fetcher: FetchLike): Promise<ItemRead> {
    const response = await send(
      fetcher,
      under(this.#apiUrl, `ciphers/${id}`),
      { headers: { authorization: `Bearer ${session.bearer}`, accept: "application/json" } },
      "item",
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      switch (response.status) {
        case 401:
          return UNAUTHORIZED;
        case 403:
        case 404:
          throw new VaultProviderError("Bitwarden has no such item, or this account can't read it");
        default:
          throw new VaultProviderError(`Bitwarden's item read failed (${response.status})`);
      }
    }
    return { kind: "item", body: await readJson(response, "item") };
  }

  /** The keys an organization's items are under: its wrapped key from the profile, unwrapped once per session. */
  async #orgKey(
    orgId: string,
    session: Session,
    fetcher: FetchLike,
  ): Promise<{ readonly kind: "keys"; readonly keys: EncKeys } | Unauthorized> {
    const { privateKey } = session;
    if (privateKey === undefined) {
      throw new VaultProviderError(
        "the Bitwarden account has no key pair to open its organization",
      );
    }
    session.wrappedOrgKeys ??= this.#readOrgKeys(session, fetcher).then(
      (read) => {
        // A 401 isn't kept: the login is dropped and the next session reads the profile again.
        if (read.kind === "unauthorized") session.wrappedOrgKeys = undefined;
        return read;
      },
      (error: unknown) => {
        session.wrappedOrgKeys = undefined;
        throw error;
      },
    );
    const wrapped = await session.wrappedOrgKeys;
    if (wrapped.kind === "unauthorized") return wrapped;
    const key = wrapped.keys.get(orgId);
    if (key === undefined) {
      throw new VaultProviderError(
        "the Bitwarden account isn't a member of the item's organization",
      );
    }
    let opened = session.orgKeys.get(orgId);
    if (opened === undefined) {
      opened = openOrganizationKey(key, privateKey);
      session.orgKeys.set(orgId, opened);
      // A key that doesn't open isn't pinned.
      opened.catch(() => session.orgKeys.delete(orgId));
    }
    return { kind: "keys", keys: await opened };
  }

  async #readOrgKeys(session: Session, fetcher: FetchLike): Promise<OrgKeysRead> {
    const response = await send(
      fetcher,
      under(this.#apiUrl, "accounts/profile"),
      { headers: { authorization: `Bearer ${session.bearer}`, accept: "application/json" } },
      "profile",
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) return UNAUTHORIZED;
      throw new VaultProviderError(`Bitwarden's profile read failed (${response.status})`);
    }
    const body = await readJson(response, "profile");
    const organizations = field(body, "Organizations");
    if (!Array.isArray(organizations)) {
      throw new VaultProviderError("Bitwarden's profile answer has no organizations");
    }
    const keys = new Map<string, string>();
    for (const organization of organizations) {
      if (!isRecord(organization)) continue;
      const orgId = field(organization, "Id");
      const key = field(organization, "Key");
      // An organization with no key for this member (an invitation not yet confirmed) has nothing to open.
      if (typeof orgId !== "string" || typeof key !== "string" || key === "") continue;
      keys.set(orgId.toLowerCase(), key);
    }
    return { kind: "keys", keys };
  }

  /** The keys an item's fields are under: its organization's or the user's, then its own key when it has one. */
  async #itemKeys(
    body: Record<string, unknown>,
    session: Session,
    fetcher: FetchLike,
  ): Promise<{ readonly kind: "keys"; readonly keys: EncKeys } | Unauthorized> {
    const orgId = field(body, "OrganizationId");
    let keys = session.userKeys;
    if (typeof orgId === "string" && orgId !== "") {
      const org = await this.#orgKey(orgId.toLowerCase(), session, fetcher);
      if (org.kind === "unauthorized") return org;
      keys = org.keys;
    }
    const itemKey = field(body, "Key");
    if (typeof itemKey === "string" && itemKey !== "") keys = await openWrappedKey(itemKey, keys);
    return { kind: "keys", keys };
  }

  /**
   * The login items the account can read, by name and username, for the owner to pick one (MIPI-114), or its Secure
   * Notes by name (MIPI-125). One request (`GET {api}/ciphers`, capped like every answer), so the account should see
   * only MiPi's collection. Passwords and notes are never decrypted here. An item MiPi can't open (another
   * organization's key format) is left out, not fatal.
   */
  async list(kind: VaultChoiceKind, fetcher: FetchLike): Promise<VaultChoice[]> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const session = await this.#sessionFor(fetcher);
      const listed = await this.#listOnce(kind, session, fetcher);
      if (listed.kind === "choices") {
        return listed.choices.toSorted((a, b) => a.label.localeCompare(b.label));
      }
      // The bearer was revoked or expired early: log in once more.
      this.#drop(session);
    }
    throw new VaultProviderError("Bitwarden refused the login (401)");
  }

  async #listOnce(
    kind: VaultChoiceKind,
    session: Session,
    fetcher: FetchLike,
  ): Promise<{ readonly kind: "choices"; readonly choices: VaultChoice[] } | Unauthorized> {
    const response = await send(
      fetcher,
      under(this.#apiUrl, "ciphers"),
      { headers: { authorization: `Bearer ${session.bearer}`, accept: "application/json" } },
      "item list",
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) return UNAUTHORIZED;
      throw new VaultProviderError(`Bitwarden's item list failed (${response.status})`);
    }
    const body = await readJson(response, "item list");
    const data = field(body, "Data");
    if (!Array.isArray(data)) throw new VaultProviderError("Bitwarden's item list has no items");
    const choices: VaultChoice[] = [];
    for (const item of data) {
      if (!isRecord(item) || field(item, "Type") !== itemType(kind)) continue;
      const deleted = field(item, "DeletedDate");
      if (deleted !== null && deleted !== undefined) continue;
      // An item MiPi would refuse at every use isn't offered: one that asks for the master password again (a login or
      // a note alike), or a note with no readable text.
      if (asksAgain(item)) continue;
      if (kind === "secret" && !hasText(field(item, "Notes"))) continue;
      const id = field(item, "Id");
      if (typeof id !== "string" || !isUuid(id.toLowerCase())) continue;
      const choice = await this.#choiceOf(id.toLowerCase(), kind, item, session, fetcher);
      if (choice.kind === "unauthorized") return choice;
      if (choice.kind === "choice") choices.push(choice.choice);
    }
    return { kind: "choices", choices };
  }

  /**
   * One item as a choice: its name, and for a login its username and first website. A note's choice decrypts its name
   * only; a `Login` object it may still carry (a converted item, another server) is never read.
   */
  async #choiceOf(
    id: string,
    kind: VaultChoiceKind,
    item: Record<string, unknown>,
    session: Session,
    fetcher: FetchLike,
  ): Promise<
    | { readonly kind: "choice"; readonly choice: VaultChoice }
    | { readonly kind: "skipped" }
    | Unauthorized
  > {
    try {
      const opened = await this.#itemKeys(item, session, fetcher);
      if (opened.kind === "unauthorized") return opened;
      const { keys } = opened;
      const name = field(item, "Name");
      const label =
        typeof name === "string" && name !== "" ? (await decryptText(name, keys)).trim() : "";
      const login = kind === "login" ? field(item, "Login") : undefined;
      const username = isRecord(login) ? field(login, "Username") : undefined;
      const detail =
        typeof username === "string" && username !== ""
          ? (await decryptText(username, keys)).trim()
          : "";
      const sites = isRecord(login) ? await loginSites(field(login, "Uris"), keys) : [];
      return {
        kind: "choice",
        choice: {
          reference: id,
          label: label === "" ? "(no name)" : label.slice(0, 120),
          ...(detail === "" ? {} : { detail: detail.slice(0, 120) }),
          ...(sites[0] === undefined ? {} : { site: sites[0].host }),
        },
      };
    } catch (error) {
      // One item MiPi can't open doesn't hide the others.
      if (error instanceof VaultProviderError) return { kind: "skipped" };
      throw error;
    }
  }

  /** An item's fields through `open`, once it is the one asked for, of the right type and usable without a prompt. */
  async #openItem<T>(
    id: string,
    kind: VaultChoiceKind,
    body: Record<string, unknown>,
    session: Session,
    fetcher: FetchLike,
    open: (body: Record<string, unknown>, keys: EncKeys) => Promise<T>,
  ): Promise<Opened<T>> {
    const itemId = field(body, "Id");
    if (typeof itemId !== "string" || itemId.toLowerCase() !== id) {
      throw new VaultProviderError("Bitwarden answered for another item");
    }
    if (field(body, "Type") !== itemType(kind)) {
      throw new VaultProviderError(
        `the Bitwarden item isn't a ${kind === "login" ? "login" : "Secure Note"}`,
      );
    }
    const deleted = field(body, "DeletedDate");
    if (deleted !== null && deleted !== undefined) {
      throw new VaultProviderError("the Bitwarden item is in the trash");
    }
    // The owner asked Bitwarden to confirm the master password before this item is used: MiPi can't, so it refuses.
    if (asksAgain(body)) {
      throw new VaultProviderError(
        "the Bitwarden item asks for the master password again (master password re-prompt): turn that off for items MiPi uses",
      );
    }
    const opened = await this.#itemKeys(body, session, fetcher);
    if (opened.kind === "unauthorized") return opened;
    return { kind: "opened", value: await open(body, opened.keys) };
  }
}

/** The Bitwarden item type each kind of choice is kept in. */
function itemType(kind: VaultChoiceKind): number {
  switch (kind) {
    case "login":
      return LOGIN_TYPE;
    case "secret":
      return NOTE_TYPE;
    default: {
      const _: never = kind;
      return _;
    }
  }
}

const asksAgain = (item: Record<string, unknown>): boolean =>
  field(item, "Reprompt") === REPROMPT_PASSWORD;

const hasText = (value: unknown): value is string => typeof value === "string" && value !== "";

async function openLogin(body: Record<string, unknown>, keys: EncKeys): Promise<ProviderLogin> {
  const login = field(body, "Login");
  if (!isRecord(login)) throw new VaultProviderError("the Bitwarden item has no login fields");
  const username = field(login, "Username");
  const password = field(login, "Password");
  if (!hasText(username)) throw new VaultProviderError("the Bitwarden item has no username");
  if (!hasText(password)) throw new VaultProviderError("the Bitwarden item has no password");
  return {
    username: await decryptText(username, keys),
    password: await decryptText(password, keys),
    sites: await loginSites(field(login, "Uris"), keys),
  };
}

/**
 * A Secure Note's text as a header secret's value. Whitespace and line breaks around it are dropped (an editor often
 * adds them); one inside is refused, never cut to a line, so MiPi can't send half a note as a key.
 */
async function openNote(body: Record<string, unknown>, keys: EncKeys): Promise<string> {
  const notes = field(body, "Notes");
  if (!hasText(notes)) {
    throw new VaultProviderError(
      blobEncrypted(body)
        ? "the Secure Note is in a newer Bitwarden format MiPi can't read: keep it in the shared collection"
        : "the Secure Note is empty",
    );
  }
  const value = (await decryptText(notes, keys)).trim();
  if (value === "") throw new VaultProviderError("the Secure Note is empty");
  if (/[\r\n]/.test(value)) {
    throw new VaultProviderError(
      "the Secure Note has more than one line: keep only the key or token in it, on one line",
    );
  }
  return value;
}

/** Whether Bitwarden keeps the item as one encrypted blob (`format_version` in `Data`), so it has no `Notes` field. */
function blobEncrypted(body: Record<string, unknown>): boolean {
  const data = field(body, "Data");
  if (typeof data !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(data);
    return isRecord(parsed) && parsed.format_version !== undefined;
  } catch {
    return false;
  }
}

/**
 * The websites a login item is for, as hosts the vault checks the site login's host against (MIPI-112 review). Each
 * URI is decrypted like the other fields. Bitwarden's default and "base domain" match count subdomains; "host",
 * "starts with" and "exact" count the host alone. A regular expression, "never", an app URI (`androidapp://`) or a
 * URI that doesn't parse is left out, so an item with none of those can't sign in anywhere.
 */
async function loginSites(uris: unknown, keys: EncKeys): Promise<LoginSite[]> {
  if (!Array.isArray(uris)) return [];
  const sites: LoginSite[] = [];
  for (const entry of uris.slice(0, MAX_URIS)) {
    if (!isRecord(entry)) continue;
    const encrypted = field(entry, "Uri");
    if (typeof encrypted !== "string" || encrypted === "") continue;
    const match = field(entry, "Match");
    let subdomains: boolean;
    switch (match) {
      case null:
      case undefined:
      case MATCH_DOMAIN:
        subdomains = true;
        break;
      case MATCH_HOST:
      case MATCH_STARTS_WITH:
      case MATCH_EXACT:
        subdomains = false;
        break;
      default:
        continue;
    }
    const uri = (await decryptText(encrypted, keys)).trim();
    // Bitwarden keeps what the owner typed: a bare host like `reddit.com` is a website too.
    const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(uri) ? uri : `https://${uri}`);
    if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) continue;
    if (url.hostname === "") continue;
    sites.push({ host: url.hostname, subdomains });
  }
  return sites;
}
