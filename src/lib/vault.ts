/**
 * Who may use a bot secret without asking: nobody (`none`), each use asked (`approve`, "Ask every time"), reads
 * allowed (`auto`), or each host asked once (`first-use`, MIPI-116): the first read on a host asks, and once the owner
 * approves it, clean owner reads there go without asking. Changes and untrusted or automated runs always ask.
 */
export const BOT_ACCESS = ["none", "approve", "auto", "first-use"] as const;
export type BotAccess = (typeof BOT_ACCESS)[number];

export const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** Saving refuses a shorter value, so scrubbing it can never mangle ordinary text. */
export const MIN_SECRET_LENGTH = 8;
/**
 * A site login's password may be shorter (MIPI-109): sites choose their own rules. It goes out only in the sign-in
 * form, and a form of it shorter than `MIN_SECRET_LENGTH` is scrubbed only where it stands alone (`vault-scrub.ts`).
 */
export const MIN_LOGIN_PASSWORD_LENGTH = 1;
/** A value longer than this isn't a key or a token. */
export const MAX_SECRET_LENGTH = 8192;
export const MAX_NAME = 80;
export const MAX_HINT = 120;

/**
 * Why a value can't be saved or used, or undefined. A site login's password (`login: true`) may be as short as
 * `MIN_LOGIN_PASSWORD_LENGTH`; every other value is at least `MIN_SECRET_LENGTH`. The reason names the rule broken,
 * never the value or its length: it goes to the audit and to the model.
 */
export function valueRefusal(
  value: string,
  options: { readonly login?: boolean } = {},
): string | undefined {
  if (value.length === 0) return "the value is empty";
  const min = options.login === true ? MIN_LOGIN_PASSWORD_LENGTH : MIN_SECRET_LENGTH;
  if (value.length < min) return `the value is shorter than ${min} characters`;
  if (value.length > MAX_SECRET_LENGTH)
    return `a secret is at most ${MAX_SECRET_LENGTH} characters`;
  if (/[\r\n\0]/.test(value)) return "a secret can't contain line breaks or NUL";
  return undefined;
}

/**
 * Why a site login's username is refused, or undefined: 1–256 characters on one line, with no control characters.
 * Checked when a username is stored, and on the one a login provider resolves before it goes into a form (MIPI-112).
 */
export function usernameRefusal(username: unknown): string | undefined {
  if (typeof username !== "string" || username.trim() === "" || username.length > 256) {
    return "username is 1–256 characters";
  }
  for (let index = 0; index < username.length; index += 1) {
    const code = username.charCodeAt(index);
    if (code < 0x20 || code === 0x7f)
      return "username can't contain line breaks or control characters";
  }
  return undefined;
}

/**
 * Whether two login sites count as one site for telling accounts apart (MIPI-116 review): the same host, or one under
 * the other, with a leading `www.` read as the bare domain. So reddit.com, www.reddit.com and old.reddit.com are one
 * site, as `ACCOUNT_CHOICE` tells the assistant to count them. Siblings under a shared parent that neither names
 * (a.example.com and b.example.com) stay apart: without a suffix list MiPi can't tell example.com from co.uk.
 */
export function sameLoginSite(a: string, b: string): boolean {
  const bare = (host: string) => {
    const normal = host.toLowerCase().replace(/\.+$/, "");
    return normal.startsWith("www.") ? normal.slice(4) : normal;
  };
  const left = bare(a);
  const right = bare(b);
  if (left === "" || right === "") return false;
  return left === right || left.endsWith(`.${right}`) || right.endsWith(`.${left}`);
}

/** Where the value goes: a header, with `{}` standing for the value. Never the URL. */
export type SecretInjection = { readonly header: string; readonly template: string };

/** Policy hints the owner sees when a tool asks for a missing secret (`vault_request_secret`). */
export interface MissingSecretRequest {
  readonly kind: "secret";
  readonly purpose: string;
  readonly botId: number;
  readonly host: string;
  readonly port?: number;
  readonly methods: readonly HttpMethod[];
  readonly paths?: readonly string[];
  readonly name?: string;
  readonly inject?: SecretInjection;
  readonly readOnly: boolean;
  /** The turn read untrusted content before asking: a page can try to trick a bot into asking for a key. */
  readonly untrustedRun: boolean;
  /** The turn didn't start with a message from the owner (a reminder, the relay or another bot). */
  readonly notFromOwner: boolean;
}

/**
 * What the login card shows when a bot needs a site login the Vault doesn't have (`vault_request_login`, MIPI-117).
 * The site is fixed: the owner enters a username and password for it, or denies. The warnings say why the owner should
 * look twice: the turn read untrusted content (a page can try to phish for a password), or it didn't start with a
 * message from the owner (a reminder, the relay or another bot).
 */
export interface LoginRequest {
  readonly kind: "login";
  readonly purpose: string;
  readonly botId: number;
  /** One normalized host name, ASCII (an international name shows as punycode, `xn--`). */
  readonly site: string;
  /** What the login may do: GET only unless the bot asked for more. Changes always ask the owner first. */
  readonly methods: readonly HttpMethod[];
  /** The name the bot suggested; bots see a login's name, never its username. */
  readonly name?: string;
  /**
   * The paths the bot declared it will read on the site (MIPI-119), checked before the card: exact paths (`/inbox`) and
   * prefixes on whole segments (`/messages/*`). Signing in approves reads there for the task, until outside content is
   * read. None: the card approves the first read only (MIPI-117).
   */
  readonly readPaths?: readonly string[];
  readonly untrustedRun: boolean;
  readonly notFromOwner: boolean;
}

/** The most read paths a login card may declare (MIPI-119): few enough to check each one on a phone. */
export const MAX_LOGIN_REQUEST_PATHS = 8;

/** A secure card a bot asked for: a missing secret, or a missing site login (MIPI-117). */
export type SecretRequest = MissingSecretRequest | LoginRequest;

/** How long a login entered on the card without "Save to vault" lasts (MIPI-117): one task, at most this long. */
export const TEMPORARY_LOGIN_TTL_MS = 20 * 60_000;

export type SecretPolicy = {
  readonly botAccess: BotAccess;
  /** The conversation ids of the bots that may use it (MiPi, purpose bots). Ids, never names. */
  readonly bots: readonly number[];
  /**
   * Exact hostnames, normalized like `normalHost`. Empty only for a header secret under `first-use` or `approve`
   * (MIPI-116): then any host the core URL rules allow, each use on a host the owner hasn't approved asked first.
   */
  readonly hosts: readonly string[];
  /**
   * The hosts the owner approved a `first-use` read on (MIPI-116): kept apart from `hosts`, which say where the secret
   * may go at all. Only the vault adds to it, on an approved read; an edit may only remove entries.
   */
  readonly approvedHosts?: readonly string[];
  /** The one port, when not 443. */
  readonly port?: number;
  readonly methods: readonly HttpMethod[];
  /** Path prefixes matched on whole segments; absent: every path. */
  readonly paths?: readonly string[];
  readonly inject: SecretInjection;
  /** Refused from this time (ms since the epoch). */
  readonly expiresAt?: number;
  /**
   * A site login (MIPI-106): the value is the password, and MiPi signs in through this form and sends the session's
   * cookies instead (`inject` is then `Cookie: [site login session]`, with no `{}` so older builds refuse it). Absent:
   * the value goes in the header as it is.
   */
  readonly login?: SiteLogin;
  /**
   * A connected OAuth 2.1 sign-in (MIPI-139): the value is a token bundle (`OAuthTokens`), and MiPi sends its access
   * token as `Authorization: Bearer`, renewing it with the refresh token. `inject` is then `OAUTH_INJECT` (no `{}`, so
   * older builds refuse the row). Never a site login too. Only the extension path that connected it may use it: the
   * generic secret tools refuse it, and it is never listed to a bot or offered as a header secret.
   */
  readonly oauth?: OAuthPolicy;
};

/** How a client proves itself at a token endpoint (RFC 7591 `token_endpoint_auth_method`). */
export const OAUTH_TOKEN_AUTH = ["none", "client_secret_basic", "client_secret_post"] as const;
export type OAuthTokenAuth = (typeof OAUTH_TOKEN_AUTH)[number];

/** A connected OAuth sign-in's settings, kept beside its encrypted tokens. Nothing here is a secret. */
export type OAuthPolicy = {
  /** The protected resource the tokens are for (RFC 8707 `resource`): the service's canonical address. */
  readonly resource: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly clientId: string;
  /** Whether a client secret is kept in the ciphertext beside the tokens. */
  readonly hasClientSecret: boolean;
  readonly tokenAuth: OAuthTokenAuth;
  /** The scopes the server granted, when it said. */
  readonly scopes?: readonly string[];
  /** Whether the client was registered dynamically (RFC 7591) rather than typed in by the owner. */
  readonly dcr: boolean;
  /** The server refused the refresh token for good: the owner signs in again. */
  readonly reconnect?: boolean;
};

/** What an OAuth item's ciphertext holds: every string in it is a secret, scrubbed on its own. */
export type OAuthTokens = {
  readonly accessToken: string;
  readonly refreshToken?: string;
  /** When the access token ends (ms since the epoch), when the server said. */
  readonly expiresAt?: number;
  readonly clientSecret?: string;
};

/** A connected OAuth sign-in as Settings shows it: never a token or a client secret. */
export type OAuthCredentialInfo = {
  readonly status: "connected" | "needs-reconnect";
  readonly clientId: string;
  readonly dcr: boolean;
  readonly scopes?: readonly string[];
  readonly bots: readonly number[];
};

/** Where a login's CSRF token comes from, and where it goes back. */
export type LoginCsrf = {
  /** A cookie the site sets, or a hidden `<input>` on the login page. */
  readonly from: "cookie" | "input";
  /** The cookie's or the input's name. */
  readonly name: string;
  /** Sent back as a form field or a request header. */
  readonly to: "field" | "header";
  /** The field's or header's name. */
  readonly as: string;
};

/**
 * How MiPi signs in to a site: through its login form (`FormSiteLogin`), or in a real browser where the owner signs in
 * themselves (`BrowserSiteLogin`, MIPI-118). Generic: no site is named in code. Every URL is on the policy's hosts.
 */
export type SiteLogin = FormSiteLogin | BrowserSiteLogin;

/**
 * A browser-only login (MIPI-118): no password, form action or field names. The owner signs in in a browser (single
 * sign-on, a passkey, a site that needs JavaScript); MiPi keeps the session. It has the same policy, list, audit and
 * secret ID as a form login. A build from before browser logins refuses it: its stored login has no `action`.
 */
export type BrowserSiteLogin = {
  readonly mode: "browser";
  /** A display label only, so two accounts on one site can be told apart (MIPI-111). Never typed anywhere. */
  readonly username?: string;
  /** Where the browser opens; absent: the site's home page. */
  readonly page?: string;
  /** The success check: the cookie the site sets once signed in. */
  readonly sessionCookie?: string;
};

/**
 * A form login (MIPI-106). `mode` is absent on every login stored before browser logins, and stays absent on save, so
 * a stored form login reads back the same on older builds.
 */
export type FormSiteLogin = {
  readonly mode?: "form";
  /**
   * The account name, not a secret: shown to the owner on approval cards and to the model in `vault_list`, so two
   * accounts on one site can be told apart (MIPI-111). It isn't scrubbed from responses, where a handle or email is
   * ordinary page text. The password and the session's cookies stay hidden.
   *
   * Required unless a login provider backs the site login (MIPI-112): then the provider's username signs in, and this,
   * when set, is only a display label for cards and `vault_list` (no live lookup there).
   */
  readonly username?: string;
  /** A page to load first, for its cookies and CSRF token. */
  readonly page?: string;
  /** Where the form is POSTed. */
  readonly action: string;
  readonly usernameField: string;
  readonly passwordField: string;
  /** Other fixed fields the form sends. */
  readonly fields?: Readonly<Record<string, string>>;
  readonly csrf?: LoginCsrf;
  /**
   * The success check: the cookie the site sets once signed in. Absent: the form answered without an error and set a
   * cookie (a weaker check; a wrong guess shows as the site signing MiPi out on the first request).
   */
  readonly sessionCookie?: string;
};

/** A bot secret as the vault lists it: metadata only. */
export interface BotSecretInfo {
  readonly id: string;
  readonly category: string;
  readonly name: string;
  readonly hint?: string;
  readonly provider: string;
  readonly policy: SecretPolicy;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastUsedAt?: number;
}

/** An audit decision: allowed without asking, approved by the owner, refused by policy, denied by the owner. */
export type AuditDecision = "allowed" | "approved" | "refused" | "denied";

/** One audit row, as read back. */
export interface AuditRow {
  readonly id: number;
  readonly at: number;
  readonly secretId: string;
  readonly conversationId: number | null;
  readonly tool: string;
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly decision: AuditDecision;
  readonly status: number | null;
  readonly reason: string | null;
  readonly prevHash: string;
  readonly hash: string;
}

/** Whether bot secrets can be used, and why not. */
export type VaultLock =
  | { readonly state: "open" }
  | { readonly state: "locked"; readonly reason: string };

export const SECRET_ID = /^sec_[0-9a-f]{24}$/;
export const PERSONAL_ONLY_CATEGORIES = ["payment", "login", "contact"] as const;
export const PERSONAL_CATEGORIES = ["login", "payment", "contact", "note"] as const;
export type PersonalCategory = (typeof PERSONAL_CATEGORIES)[number];

export const PERSONAL_PBKDF2_ITERATIONS = 600_000;
export const PERSONAL_KDF_MAX_ITERATIONS = 10_000_000;

export type PersonalKdf =
  | { readonly kdf: "pbkdf2"; readonly salt: string; readonly iterations: number }
  | {
      readonly kdf: "argon2id";
      readonly salt: string;
      readonly memoryKiB: number;
      readonly iterations: number;
      readonly parallelism: number;
    };

export interface WrappedPersonalKey {
  readonly wrapped: string;
  readonly iv: string;
  readonly keyVersion: number;
}

export interface WrappedPassphraseKey extends WrappedPersonalKey {
  readonly params: PersonalKdf;
}

export interface PersonalKeys {
  readonly passphrase: WrappedPassphraseKey;
  readonly recovery: WrappedPersonalKey;
}

export type PersonalCounts = Record<PersonalCategory, number>;
export type PersonalStatus = { readonly counts: PersonalCounts } & (
  | { readonly configured: false }
  | { readonly configured: true; readonly keys: PersonalKeys }
);

export interface PersonalItem {
  readonly id: string;
  readonly category: PersonalCategory;
  readonly ciphertext: string;
  readonly iv: string;
  readonly keyVersion: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export const MAX_SECRET_AUDIT_ROWS = 200;

/**
 * A field of a vault provider's Connect form (MIPI-112). A `local` field never leaves the browser: the browser derives a
 * key from it (`PassphraseKdf`) and sends only that key. A `secret` field is masked and never shown back.
 */
export interface VaultSetupField {
  readonly name: string;
  readonly label: string;
  readonly secret: boolean;
  readonly local: boolean;
}

/**
 * How the browser derives a 32-byte key from a provider's `local` field, as the provider's setup asks (MIPI-112). The
 * salt is base64. Argon2id memory is in KiB.
 */
export type PassphraseKdf =
  | { readonly kind: "pbkdf2-sha256"; readonly salt: string; readonly iterations: number }
  | {
      readonly kind: "argon2id";
      readonly salt: string;
      readonly iterations: number;
      readonly memoryKiB: number;
      readonly parallelism: number;
    };

/** A vault provider's setup as the web Vault shows it: the Connect form's fields and whether it is connected. */
export interface VaultProviderSetupInfo {
  readonly fields: readonly VaultSetupField[];
  readonly help?: readonly string[];
  readonly connected: boolean;
  /** Whether the forms can list the provider's entries to pick from, so no reference is typed. */
  readonly choices: boolean;
}

/** What a form picks from a connected provider (MIPI-125): whole logins, or single values. */
export type VaultChoiceKind = "login" | "secret";

/** One entry a connected provider offers to pick from (MIPI-114): its reference, and how the owner knows it. */
export interface VaultChoice {
  readonly reference: string;
  /** The entry's name in the provider, such as "Reddit". */
  readonly label: string;
  /** A login's username, which isn't a secret, to tell two accounts apart. */
  readonly detail?: string;
  /** The first website the entry is for, as a host, to fill in the site. */
  readonly site?: string;
}

export interface VaultProviderInfo {
  readonly id: string;
  readonly label: string;
  /** Supplies a single value for a header secret or a login password. */
  readonly secrets: boolean;
  /** Supplies a site's username, password and matching sites together. */
  readonly logins: boolean;
  /**
   * Turned on by the owner in Settings → Vault (MIPI-114, MIPI-116). Absent for MiPi's own, which is always on. Off, a
   * provider isn't offered and its rows refuse.
   */
  readonly enabled?: boolean;
  /** Present for a provider the owner connects in the web Vault; its credential lives in MiPi's vault. */
  readonly setup?: VaultProviderSetupInfo;
}

export interface VaultList {
  readonly status: VaultLock;
  readonly providers: readonly VaultProviderInfo[];
  readonly items: readonly BotSecretInfo[];
}

export interface VaultItem {
  readonly item: BotSecretInfo;
}

export interface VaultAudit {
  readonly rows: readonly AuditRow[];
}

/** A checked request shape. The core validates metadata and policy before writing. */
export interface NewBotSecret {
  readonly category: string;
  readonly name: string;
  readonly hint?: string | null;
  readonly policy: unknown;
  readonly value: string;
  readonly provider?: string;
}

export interface VaultApprovalSubmission {
  readonly action: "save_and_continue" | "save_locked";
  readonly secret: NewBotSecret;
}

/**
 * The owner's answer on a login card (MIPI-117), sent only to `POST /api/vault/approvals/:id`, never over the socket.
 * `save` adds a new Login (never overwriting one); otherwise the login is kept encrypted for the requesting task only.
 */
export interface VaultLoginSubmission {
  readonly action: "sign_in";
  readonly login: {
    readonly username: string;
    readonly password: string;
    readonly save: boolean;
    /** The saved Login's name (what bots see); defaults to the site. */
    readonly name?: string;
    /** When MiPi asks for a saved Login: "Ask on first use" (the default) or "Ask every time". */
    readonly access?: "first-use" | "approve";
    /** The methods the owner left ticked: the card's, less any change unticked (`cardMethods`). Absent: all of them. */
    readonly methods?: readonly HttpMethod[];
  };
}

/** What a login card's answer made: the id the bot uses, and whether it was saved. */
export interface VaultLoginResult {
  readonly id: string;
  readonly name: string;
  readonly site: string;
  readonly saved: boolean;
  /** When a login that wasn't saved ends, at the latest. */
  readonly expiresAt?: number;
}

export type BotSecretPatch = Partial<NewBotSecret>;

export interface SecretAuditQuery {
  readonly before?: number;
  readonly limit?: number;
}

export type VaultResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly kind: "invalid" | "missing" | "locked" | "unavailable";
      readonly reason: string;
    };
