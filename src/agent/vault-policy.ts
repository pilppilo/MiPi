/**
 * A bot secret's policy and the checks a request passes before its secret is decrypted (COD-255). Pure functions: the
 * vault (`vault.ts`) reads the stored policy, and these say whether a request may go.
 *
 * Core code: it names no door, extension or provider.
 */
import {
  BOT_ACCESS,
  HTTP_METHODS,
  MAX_LOGIN_REQUEST_PATHS,
  OAUTH_TOKEN_AUTH,
  PERSONAL_ONLY_CATEGORIES,
  usernameRefusal,
  type BotAccess,
  type HttpMethod,
  type LoginCsrf,
  type OAuthPolicy,
  type OAuthTokenAuth,
  type SecretPolicy,
  type SiteLogin,
} from "../lib/vault.ts";
export {
  BOT_ACCESS,
  HTTP_METHODS,
  MAX_SECRET_LENGTH,
  MIN_LOGIN_PASSWORD_LENGTH,
  MIN_SECRET_LENGTH,
  PERSONAL_ONLY_CATEGORIES,
  sameLoginSite,
  usernameRefusal,
  valueRefusal,
  type BotAccess,
  type HttpMethod,
  type SecretPolicy,
} from "../lib/vault.ts";
import { normalHost } from "./settings.ts";
import type { LoginSite } from "./vault-connector.ts";
import { refusedUrl } from "./outbound.ts";
import type { PrivateOriginEntry } from "./egress-lock.ts";

/** Methods that only read: the ones `auto` may allow, and the only ones that follow a redirect. */
export const READ_METHODS: readonly HttpMethod[] = ["GET", "HEAD"];

/** A bot secret's category: lowercase letters, digits and dashes, never a personal-only one. */
const CATEGORY = /^[a-z][a-z0-9-]{0,31}$/;

/** Headers the model may never set: the secret's own header is refused besides these. */
export const FORBIDDEN_HEADERS = [
  "authorization",
  "cookie",
  "host",
  "proxy-authorization",
  "connection",
  "content-length",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "keep-alive",
] as const;

/** Headers a policy may not inject into: they mean something to the connection, not the API. */
const UNINJECTABLE = new Set<string>([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "keep-alive",
]);

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HOST_LABELS = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** Why a category can't hold a bot secret, or undefined. */
export function categoryRefusal(category: string): string | undefined {
  if (category === "login") return "Add a Login (site-login) in Settings → Vault.";
  if ((PERSONAL_ONLY_CATEGORIES as readonly string[]).includes(category)) {
    return `MiPi cannot use "${category}" items.`;
  }
  if (!CATEGORY.test(category)) {
    return "a category is 1–32 lowercase letters, digits and dashes, starting with a letter";
  }
  return undefined;
}

/** Why a path prefix is refused, or undefined. */
function pathPrefixRefusal(prefix: string): string | undefined {
  if (!prefix.startsWith("/")) return `path "${prefix}" must start with /`;
  const raw = rawPathRefusal(prefix);
  if (raw !== undefined) return `path "${prefix}": ${raw}`;
  if (/[?#]/.test(prefix)) return `path "${prefix}" can't hold a query or fragment`;
  return undefined;
}

/**
 * The policy as given, checked (a save from the Vault space, a stored row read back). Returns the reason it's refused,
 * or the policy with hosts normalized and lists deduplicated.
 */
export function checkPolicy(
  input: unknown,
):
  | { readonly ok: true; readonly policy: SecretPolicy }
  | { readonly ok: false; readonly reason: string } {
  const refuse = (reason: string) => ({ ok: false as const, reason });
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return refuse("the policy isn't an object");
  }
  const value = input as Record<string, unknown>;
  const botAccess = value.botAccess;
  if (typeof botAccess !== "string" || !(BOT_ACCESS as readonly string[]).includes(botAccess)) {
    return refuse(`botAccess must be one of ${BOT_ACCESS.join(", ")}`);
  }
  const bots = value.bots;
  if (!Array.isArray(bots) || !bots.every((id) => Number.isSafeInteger(id) && id > 0)) {
    return refuse("bots must be a list of conversation ids");
  }
  const hostsIn = value.hosts;
  if (!Array.isArray(hostsIn)) return refuse("hosts must be host names");
  const hosts = checkHosts(hostsIn);
  if (typeof hosts === "string") return refuse(hosts);
  // A secret with no listed hosts goes wherever the core URL rules allow, so each new host must be asked about
  // (MIPI-116): never under "auto", which would send it anywhere unasked. A site login is always for one host.
  if (hosts.length === 0 && (value.login !== undefined || botAccess === "auto")) {
    return refuse(
      value.login !== undefined
        ? "login: a site login is for exactly one host"
        : 'a secret with no hosts must ask: use "first-use" or "approve", or list its hosts',
    );
  }
  let approvedHosts: string[] = [];
  if (value.approvedHosts !== undefined) {
    if (!Array.isArray(value.approvedHosts)) return refuse("approvedHosts must be host names");
    const checkedApproved = checkHosts(value.approvedHosts);
    if (typeof checkedApproved === "string") return refuse(`approvedHosts: ${checkedApproved}`);
    // An approval is for a host the secret may still go to: one dropped from the list goes with it.
    approvedHosts =
      hosts.length === 0 ? checkedApproved : checkedApproved.filter((host) => hosts.includes(host));
  }
  const port = value.port;
  if (
    port !== undefined &&
    (!Number.isSafeInteger(port) || (port as number) < 1 || (port as number) > 65535)
  ) {
    return refuse("port must be 1–65535");
  }
  const methodsIn = value.methods;
  if (!Array.isArray(methodsIn) || methodsIn.length === 0) {
    return refuse("a bot secret names at least one method");
  }
  const methods: HttpMethod[] = [];
  for (const method of methodsIn) {
    if (typeof method !== "string" || !(HTTP_METHODS as readonly string[]).includes(method)) {
      return refuse(`methods must be among ${HTTP_METHODS.join(", ")}`);
    }
    if (!methods.includes(method as HttpMethod)) methods.push(method as HttpMethod);
  }
  let paths: string[] | undefined;
  if (value.paths !== undefined) {
    if (!Array.isArray(value.paths) || value.paths.length === 0) {
      return refuse("paths, when given, is a non-empty list");
    }
    paths = [];
    for (const path of value.paths) {
      if (typeof path !== "string") return refuse("paths must be strings");
      const refused = pathPrefixRefusal(path);
      if (refused !== undefined) return refuse(refused);
      // A trailing slash adds nothing: matching is on whole segments.
      const trimmed = path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
      if (!paths.includes(trimmed)) paths.push(trimmed);
    }
  }
  // An OAuth sign-in (MIPI-139): one service, its token in Authorization, bots use it without a card for each read.
  let oauth: OAuthPolicy | undefined;
  if (value.oauth !== undefined) {
    if (value.login !== undefined)
      return refuse("oauth: a sign-in is OAuth or a site login, not both");
    if (hosts.length !== 1) return refuse("oauth: an OAuth sign-in is for exactly one host");
    if (botAccess !== "auto") return refuse('oauth: an OAuth sign-in uses botAccess "auto"');
    if (!methods.includes("POST")) return refuse("oauth: an OAuth sign-in allows POST");
    const checkedOAuth = checkOAuth(value.oauth);
    if (typeof checkedOAuth === "string") return refuse(`oauth: ${checkedOAuth}`);
    if (normalHost(new URL(checkedOAuth.resource).hostname) !== hosts[0]) {
      return refuse("oauth: the resource is on another host than the sign-in's");
    }
    oauth = checkedOAuth;
  }
  // A login sets its own injection (the session in Cookie), and so does an OAuth sign-in (its access token in
  // Authorization): whatever was given is replaced.
  const inject =
    value.login !== undefined ? LOGIN_INJECT : oauth !== undefined ? OAUTH_INJECT : value.inject;
  if (typeof inject !== "object" || inject === null)
    return refuse("inject names a header and a template");
  const { header, template } = inject as Record<string, unknown>;
  if (typeof header !== "string" || !HEADER_NAME.test(header)) {
    return refuse("inject.header must be a header name");
  }
  if (UNINJECTABLE.has(header.toLowerCase())) return refuse(`the value can't go in ${header}`);
  if (
    typeof template !== "string" ||
    (value.login === undefined && oauth === undefined && template.split("{}").length !== 2)
  ) {
    return refuse("inject.template holds {} exactly once, where the value goes");
  }
  if (/[\r\n\0]/.test(template)) return refuse("inject.template can't contain line breaks");
  const expiresAt = value.expiresAt;
  if (expiresAt !== undefined && !Number.isSafeInteger(expiresAt)) {
    return refuse("expiresAt must be a time in milliseconds");
  }
  let login: SiteLogin | undefined;
  if (value.login !== undefined) {
    // The session's cookies go to every listed host, as the jar keeps no Domain or Path: one site per login.
    if (hosts.length !== 1) return refuse("login: a site login is for exactly one host");
    const checkedLogin = checkLogin(value.login, hosts, port as number | undefined);
    if (!checkedLogin.ok) return refuse(`login: ${checkedLogin.reason}`);
    login = checkedLogin.login;
  }
  return {
    ok: true,
    policy: {
      botAccess: botAccess as BotAccess,
      bots: [...new Set(bots as number[])],
      hosts,
      ...(port === undefined || port === 443 ? {} : { port: port as number }),
      methods,
      ...(paths === undefined ? {} : { paths }),
      // A login's value is the password: what goes out is the session, in the Cookie header.
      inject: { header, template },
      ...(expiresAt === undefined ? {} : { expiresAt: expiresAt as number }),
      ...(login === undefined ? {} : { login }),
      ...(oauth === undefined ? {} : { oauth }),
      ...(approvedHosts.length === 0 ? {} : { approvedHosts }),
    },
  };
}

/**
 * Where an OAuth sign-in's access token goes: `Authorization`, which the model can never set. Like `LOGIN_INJECT`, the
 * template holds no `{}`: the vault puts `Bearer <token>` there itself, and a build from before OAuth reads the row's
 * policy as invalid and refuses it, where `{}` would have it send the stored token bundle as a header.
 */
export const OAUTH_INJECT = { header: "Authorization", template: "[oauth session]" } as const;

const MAX_OAUTH_URL = 2048;
const MAX_OAUTH_SCOPES = 32;

/** An OAuth endpoint as stored: an https URL with no username or fragment, on a public host. */
function oauthUrlRefusal(raw: unknown, what: string): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_OAUTH_URL) {
    return `${what} is an https URL`;
  }
  const url = URL.parse(raw);
  if (url === null || url.protocol !== "https:") return `${what} is an https URL`;
  if (url.hash !== "") return `${what} can't hold a fragment`;
  const refused = refusedUrl(url);
  return refused === undefined ? undefined : `${what}: ${refused}`;
}

/** An OAuth sign-in's settings as given or stored, checked; or why they are refused. */
export function checkOAuth(input: unknown): OAuthPolicy | string {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return "it isn't an object";
  }
  const value = input as Record<string, unknown>;
  for (const field of ["resource", "authorizationEndpoint", "tokenEndpoint"] as const) {
    const refused = oauthUrlRefusal(value[field], field);
    if (refused !== undefined) return refused;
  }
  if (value.registrationEndpoint !== undefined) {
    const refused = oauthUrlRefusal(value.registrationEndpoint, "registrationEndpoint");
    if (refused !== undefined) return refused;
  }
  const { clientId, hasClientSecret, tokenAuth, scopes, dcr, reconnect } = value;
  if (
    typeof clientId !== "string" ||
    // RFC 6749 §A.1: a client id is visible ASCII and spaces.
    !/^[\x20-\x7e]{1,512}$/.test(clientId)
  ) {
    return "clientId is 1–512 printable characters";
  }
  if (typeof hasClientSecret !== "boolean") return "hasClientSecret is true or false";
  if (
    typeof tokenAuth !== "string" ||
    !(OAUTH_TOKEN_AUTH as readonly string[]).includes(tokenAuth)
  ) {
    return `tokenAuth is one of ${OAUTH_TOKEN_AUTH.join(", ")}`;
  }
  if (tokenAuth !== "none" && !hasClientSecret)
    return "a client secret is needed to sign in with one";
  if (typeof dcr !== "boolean") return "dcr is true or false";
  if (reconnect !== undefined && typeof reconnect !== "boolean")
    return "reconnect is true or false";
  let kept: string[] | undefined;
  if (scopes !== undefined) {
    if (
      !Array.isArray(scopes) ||
      scopes.length > MAX_OAUTH_SCOPES ||
      !scopes.every(
        (scope) =>
          typeof scope === "string" &&
          scope.length > 0 &&
          scope.length <= 256 &&
          !/[\s"\\]/.test(scope),
      )
    ) {
      return `scopes are at most ${MAX_OAUTH_SCOPES} scope names`;
    }
    kept = [...new Set(scopes as string[])];
  }
  return {
    resource: value.resource as string,
    authorizationEndpoint: value.authorizationEndpoint as string,
    tokenEndpoint: value.tokenEndpoint as string,
    ...(value.registrationEndpoint === undefined
      ? {}
      : { registrationEndpoint: value.registrationEndpoint as string }),
    clientId,
    hasClientSecret,
    tokenAuth: tokenAuth as OAuthTokenAuth,
    ...(kept === undefined ? {} : { scopes: kept }),
    dcr,
    ...(reconnect === true ? { reconnect: true } : {}),
  };
}

/** Host names as given, checked and normalized, without repeats; or why one is refused. */
function checkHosts(input: readonly unknown[]): string[] | string {
  const hosts: string[] = [];
  for (const host of input) {
    if (typeof host !== "string") return "hosts must be host names";
    const normal = normalHost(host.trim());
    if (!HOST_LABELS.test(normal)) return `"${host}" isn't a host name`;
    const url = URL.parse(`https://${normal}/`);
    if (url === null) return `"${host}" isn't a host name`;
    const refused = refusedUrl(url);
    if (refused !== undefined) return `"${host}": ${refused}`;
    if (!hosts.includes(normal)) hosts.push(normal);
  }
  return hosts;
}

/**
 * The site a login card asks for (MIPI-117), checked on the tool call and again on the owner's answer: one host name
 * and nothing else (no scheme, path, query, port or credentials), normalized to ASCII so an international name shows
 * as punycode (`xn--`), and allowed by the core URL rules (no IP address, local name or MiPi's own host).
 */
export function loginSiteCheck(
  site: string,
  ownHosts: readonly string[],
): { readonly ok: true; readonly host: string } | { readonly ok: false; readonly reason: string } {
  const raw = site.trim();
  if (raw === "" || /[\s/\\?#@:%]/.test(raw)) {
    return { ok: false, reason: `"${site}" isn't a single host name (such as forum.example.com)` };
  }
  const url = URL.parse(`https://${raw}/`);
  const host = url === null ? "" : normalHost(url.hostname);
  if (url === null || !HOST_LABELS.test(host)) {
    return { ok: false, reason: `"${site}" isn't a host name` };
  }
  const refused = refusedUrl(url, ownHosts);
  return refused === undefined ? { ok: true, host } : { ok: false, reason: `${host}: ${refused}` };
}

/**
 * The methods a login card's answer gives the login (MIPI-117): the ones the bot asked for, less any change the owner
 * unticked. The owner may only take a change away: a read the card asked for stays (the card's own first read needs
 * it), and nothing the bot didn't ask for can be added. Kept in `HTTP_METHODS` order.
 */
export function cardMethods(
  asked: readonly HttpMethod[],
  chosen: readonly HttpMethod[] | undefined,
):
  | { readonly ok: true; readonly methods: HttpMethod[] }
  | { readonly ok: false; readonly reason: string } {
  if (chosen === undefined)
    return { ok: true, methods: HTTP_METHODS.filter((m) => asked.includes(m)) };
  if (chosen.some((method) => !asked.includes(method))) {
    return { ok: false, reason: "The login can only use methods the bot asked for." };
  }
  if (asked.some((method) => READ_METHODS.includes(method) && !chosen.includes(method))) {
    return {
      ok: false,
      reason: "Only a change can be unticked: the reads the bot asked for stay.",
    };
  }
  const methods = HTTP_METHODS.filter((method) => chosen.includes(method));
  if (methods.length === 0) return { ok: false, reason: "Leave at least one method ticked." };
  return { ok: true, methods };
}

/**
 * The site a missing-secret card's Save & continue approves (MIPI-116): the host the bot asked for or, when the owner
 * changed the site on the card, the site saved. Only a secret that may read (approving a site lets later clean reads go
 * unasked; changes always ask). None from a warned card: a turn that read outside content, or didn't start with the
 * owner, only saves the secret, and the bot's next call with it asks again.
 */
export function savedApproval(
  request: {
    readonly host: string;
    readonly untrustedRun: boolean;
    readonly notFromOwner: boolean;
  },
  saved: Pick<SecretPolicy, "hosts" | "methods">,
): string | undefined {
  if (request.untrustedRun || request.notFromOwner) return undefined;
  if (!saved.methods.some((method) => READ_METHODS.includes(method))) return undefined;
  // Compared as saved: the vault keeps hosts normalized.
  const asked = normalHost(request.host.trim());
  return saved.hosts.length === 0 || saved.hosts.includes(asked) ? asked : saved.hosts[0];
}

/**
 * The approvals an edit keeps (MIPI-116): the stored ones, less any the edit dropped. An edit never adds one: only an
 * approved read does (`withApprovedHost`), so a policy sent from the browser can't approve a host by itself.
 */
export function keptApprovals(
  stored: SecretPolicy | undefined,
  next: SecretPolicy,
  sent: unknown,
): SecretPolicy {
  // Approvals belong to "first-use" only: any other mode drops them, so switching back later starts afresh.
  if (next.botAccess !== "first-use") {
    const { approvedHosts: _cleared, ...cleared } = next;
    return cleared;
  }
  const storedHosts = stored?.approvedHosts ?? [];
  // What the edit sent: absent keeps them all, a list keeps only those it still names (checked as data).
  const sentHosts =
    typeof sent === "object" &&
    sent !== null &&
    "approvedHosts" in sent &&
    sent.approvedHosts !== undefined
      ? Array.isArray(sent.approvedHosts)
        ? sent.approvedHosts.filter((host): host is string => typeof host === "string")
        : []
      : undefined;
  const kept = storedHosts.filter(
    (host) =>
      (sentHosts === undefined ||
        sentHosts.map((sentHost) => normalHost(sentHost.trim())).includes(host)) &&
      (next.hosts.length === 0 || next.hosts.includes(host)),
  );
  const { approvedHosts: _dropped, ...rest } = next;
  return kept.length === 0 ? rest : { ...rest, approvedHosts: kept };
}

/** The policy with `host` approved for `first-use` reads (MIPI-116). */
export function withApprovedHost(policy: SecretPolicy, host: string): SecretPolicy {
  const approved = policy.approvedHosts ?? [];
  return approved.includes(host) ? policy : { ...policy, approvedHosts: [...approved, host] };
}

/**
 * Where a site login's session goes: the Cookie header, which the model can never set. The template holds no `{}` on
 * purpose: the session is sent as it stands, never put through a template, and a build from before site logins reads
 * a login's stored policy as invalid and refuses it, where `{}` would have it send the password as a cookie.
 */
export const LOGIN_INJECT = { header: "Cookie", template: "[site login session]" } as const;

/**
 * A simple site's sign-in, as Add login fills it in by default: the form at `https://<site>/login`, posted back to
 * the same address with the fields `username` and `password` (MIPI-117: the login card uses it, saved or not).
 */
export function defaultSiteLogin(site: string, username?: string): SiteLogin {
  const page = `https://${site}/login`;
  return {
    ...(username === undefined ? {} : { username }),
    page,
    action: page,
    usernameField: "username",
    passwordField: "password",
  };
}

const MAX_FIELD = 128;
const MAX_FIELDS = 16;

/**
 * Whether a login provider's item is for `host`, the site login's one host (MIPI-112 review): one of its websites is the
 * host itself, or a parent of it that counts subdomains. A leading `www.` on a parent counts as the bare domain, so an
 * item saved from www.reddit.com is for old.reddit.com too, as Bitwarden's default match treats it. Nothing else
 * matches: a wrong item reference never sends one site's password to another.
 *
 * Deliberately stricter than Bitwarden's base-domain match for siblings: an item for only old.reddit.com is not for
 * www.reddit.com. Bitwarden finds the base domain with the Public Suffix List; without it, stripping a label from
 * old.example.co.uk would reach co.uk and match every site under it. MiPi carries no suffix list, and the refusal
 * names the address to add, so the owner fixes it once in the item (MIPI-114 review).
 */
export function loginSiteMatches(host: string, sites: readonly LoginSite[]): boolean {
  const target = normalHost(host);
  return sites.some(({ host: raw, subdomains }) => {
    const site = normalHost(raw);
    if (site === "") return false;
    if (site === target) return true;
    if (!subdomains) return false;
    const parent = site.startsWith("www.") ? site.slice(4) : site;
    return parent.includes(".") && (target === parent || target.endsWith(`.${parent}`));
  });
}

/** Why a form field name is refused, or undefined. */
function fieldRefusal(name: unknown, what: string): string | undefined {
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_FIELD) {
    return `${what} is 1–${MAX_FIELD} characters`;
  }
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return `${what} can't contain control characters`;
  }
  return undefined;
}

/**
 * A site login as given, checked: its addresses are https URLs on the policy's hosts and port (any path: the login
 * page may sit outside the paths bots may use), its names are form field, header and cookie names.
 */
export function checkLogin(
  input: unknown,
  hosts: readonly string[],
  port: number | undefined,
):
  | { readonly ok: true; readonly login: SiteLogin }
  | { readonly ok: false; readonly reason: string } {
  const refuse = (reason: string) => ({ ok: false as const, reason });
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return refuse("it isn't an object");
  }
  const value = input as Record<string, unknown>;
  const {
    mode,
    username,
    page,
    action,
    usernameField,
    passwordField,
    fields,
    csrf,
    sessionCookie,
  } = value;
  // Stored data: `mode` is absent on form logins saved before browser logins (MIPI-118).
  if (mode !== undefined && mode !== "form" && mode !== "browser") {
    return refuse('mode is "form" or "browser"');
  }
  // Optional here: whether a site login may leave it out depends on its provider (the vault checks, MIPI-112).
  if (username !== undefined) {
    const refused = usernameRefusal(username);
    if (refused !== undefined) return refuse(refused);
  }
  if (
    sessionCookie !== undefined &&
    (typeof sessionCookie !== "string" || !HEADER_NAME.test(sessionCookie))
  ) {
    return refuse("sessionCookie must be a cookie name");
  }
  const hostsOnly: SecretPolicy = {
    botAccess: "none",
    bots: [],
    hosts,
    ...(port === undefined || port === 443 ? {} : { port }),
    methods: ["GET"],
    inject: LOGIN_INJECT,
  };
  const address = (raw: unknown, what: string): string | { readonly refused: string } => {
    if (typeof raw !== "string") return { refused: `${what} is a full https URL` };
    const checked = urlRefusal(raw, hostsOnly, []);
    return checked.kind === "ok"
      ? checked.url.toString()
      : { refused: `${what}: ${checked.reason}` };
  };
  let pageUrl: string | undefined;
  if (page !== undefined) {
    const checked = address(page, "page");
    if (typeof checked !== "string") return refuse(checked.refused);
    pageUrl = checked;
  }
  if (mode === "browser") {
    // The owner signs in in the browser: nothing of a form may come with it, so nothing is ever typed or POSTed.
    const formPart = (
      [
        ["action", action],
        ["usernameField", usernameField],
        ["passwordField", passwordField],
        ["fields", fields],
        ["csrf", csrf],
      ] as const
    ).find(([, part]) => part !== undefined);
    if (formPart !== undefined) {
      return refuse(`a browser login has no ${formPart[0]}: the owner signs in in the browser`);
    }
    return {
      ok: true,
      login: {
        mode: "browser",
        ...(typeof username === "string" ? { username: username.trim() } : {}),
        ...(pageUrl === undefined ? {} : { page: pageUrl }),
        ...(sessionCookie === undefined ? {} : { sessionCookie: sessionCookie as string }),
      },
    };
  }
  const actionUrl = address(action, "action");
  if (typeof actionUrl !== "string") return refuse(actionUrl.refused);
  const fieldsRefused =
    fieldRefusal(usernameField, "usernameField") ?? fieldRefusal(passwordField, "passwordField");
  if (fieldsRefused !== undefined) return refuse(fieldsRefused);
  if (usernameField === passwordField) return refuse("usernameField and passwordField differ");
  let fixed: Record<string, string> | undefined;
  if (fields !== undefined) {
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) {
      return refuse("fields maps field names to values");
    }
    const entries = Object.entries(fields as Record<string, unknown>);
    if (entries.length > MAX_FIELDS) return refuse(`at most ${MAX_FIELDS} fixed fields`);
    fixed = {};
    for (const [name, fieldValue] of entries) {
      const refused = fieldRefusal(name, `field "${name}"`);
      if (refused !== undefined) return refuse(refused);
      if (name === usernameField || name === passwordField) {
        return refuse(`field "${name}" is the username or password field`);
      }
      if (typeof fieldValue !== "string" || fieldValue.length > 1024) {
        return refuse(`field "${name}" has a value of at most 1024 characters`);
      }
      fixed[name] = fieldValue;
    }
  }
  let checkedCsrf: LoginCsrf | undefined;
  if (csrf !== undefined) {
    // Only the login page can hand MiPi a token, as a cookie or an input.
    if (pageUrl === undefined) return refuse("csrf needs a login page to read the token from");
    if (typeof csrf !== "object" || csrf === null || Array.isArray(csrf)) {
      return refuse("csrf names where the token comes from and where it goes");
    }
    const { from, name, to, as } = csrf as Record<string, unknown>;
    if (from !== "cookie" && from !== "input") return refuse("csrf.from is cookie or input");
    if (to !== "field" && to !== "header") return refuse("csrf.to is field or header");
    const nameRefused =
      from === "cookie"
        ? typeof name === "string" && HEADER_NAME.test(name)
          ? undefined
          : "csrf.name must be a cookie name"
        : fieldRefusal(name, "csrf.name");
    if (nameRefused !== undefined) return refuse(nameRefused);
    if (to === "header") {
      if (typeof as !== "string" || !HEADER_NAME.test(as))
        return refuse("csrf.as must be a header name");
      const lower = as.toLowerCase();
      if ((FORBIDDEN_HEADERS as readonly string[]).includes(lower)) {
        return refuse(`the CSRF token can't go in ${as}`);
      }
    } else {
      const refused = fieldRefusal(as, "csrf.as");
      if (refused !== undefined) return refuse(refused);
      if (as === usernameField || as === passwordField) {
        return refuse("csrf.as is the username or password field");
      }
    }
    checkedCsrf = { from, name: name as string, to, as: as as string };
  }
  // A form login is stored without `mode`, as before browser logins (MIPI-118), so older builds read it the same.
  return {
    ok: true,
    login: {
      ...(typeof username === "string" ? { username: username.trim() } : {}),
      ...(pageUrl === undefined ? {} : { page: pageUrl }),
      action: actionUrl,
      usernameField: usernameField as string,
      passwordField: passwordField as string,
      ...(fixed === undefined ? {} : { fields: fixed }),
      ...(checkedCsrf === undefined ? {} : { csrf: checkedCsrf }),
      ...(sessionCookie === undefined ? {} : { sessionCookie: sessionCookie as string }),
    },
  };
}

/** The path part of a URL as written, before `URL` normalizes it: from after the authority to `?` or `#`. */
export function rawPathOf(address: string): string | undefined {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#\\]*([^?#]*)/.exec(address)?.[1];
}

/**
 * Why an address as written is refused before anything parses it: ASCII control characters (tabs, newlines) or
 * spaces anywhere. `URL` drops tabs and newlines and trims spaces before it resolves dot segments, so `/a/.\t./b`
 * would pass a check on the raw path and still come out as `/b`. Spaces in a path are sent as `%20`.
 */
export function addressRefusal(address: string): string | undefined {
  for (let index = 0; index < address.length; index += 1) {
    const code = address.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return "control characters and spaces are refused";
  }
  return undefined;
}

/** Why a path as written is refused: a `..` or `.` segment, a backslash, or an encoded separator or dot. */
export function rawPathRefusal(path: string): string | undefined {
  const unsafe = addressRefusal(path);
  if (unsafe !== undefined) return unsafe;
  if (/%(2f|5c|2e)/i.test(path)) return "encoded separators and dots are refused";
  if (path.includes("\\")) return "backslashes are refused";
  if (path.split("/").some((segment) => segment === ".." || segment === ".")) {
    return "dot segments are refused";
  }
  return undefined;
}

/** Whether `path` is `prefix` or under it, on whole segments: `/a/b` matches `/a/b/c`, never `/a/bc`. */
export function pathMatches(path: string, prefix: string): boolean {
  if (prefix === "/") return true;
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * A login card's declared read paths (MIPI-119), checked and normalized, or why they are refused. Absent is fine (the
 * card then covers the first read only). Each is an exact path (`/inbox`, matching only `/inbox`) or a prefix on whole
 * segments (`/messages/*`, matching `/messages` and under it, never `/messages-export`). Refused: more than
 * `MAX_LOGIN_REQUEST_PATHS`, a path not starting with `/`, the whole site (`/`, `/*`), a query or fragment, spaces or
 * control characters, dot segments, backslashes, encoded separators and dots, and a `*` anywhere but a final `/*`.
 * Trailing slashes are trimmed and duplicates dropped.
 */
export function checkLoginReadPaths(
  input: unknown,
):
  | { readonly ok: true; readonly paths: readonly string[] | undefined }
  | { readonly ok: false; readonly reason: string } {
  const refuse = (reason: string) => ({ ok: false as const, reason });
  if (input === undefined) return { ok: true, paths: undefined };
  if (!Array.isArray(input) || input.length === 0)
    return refuse("paths must be a list of 1 or more paths");
  if (input.length > MAX_LOGIN_REQUEST_PATHS)
    return refuse(`at most ${MAX_LOGIN_REQUEST_PATHS} paths`);
  const paths: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string" || raw.length === 0) return refuse("each path must be text");
    if (raw.length > 2048) return refuse("a path is at most 2,048 characters");
    if (!raw.startsWith("/")) return refuse(`${JSON.stringify(raw)} must start with /`);
    if (/[?#]/.test(raw)) return refuse(`${raw}: a query or fragment can't scope a read`);
    const unsafe = rawPathRefusal(raw);
    if (unsafe !== undefined) return refuse(`${raw}: ${unsafe}`);
    const prefix = raw.endsWith("/*");
    const body = (prefix ? raw.slice(0, -2) : raw).replace(/\/+$/, "");
    if (body.includes("*")) return refuse(`${raw}: * may only end a path, as /prefix/*`);
    if (body === "") return refuse(`${raw} would cover the whole site: name the paths you need`);
    if (body.includes("//")) return refuse(`${raw}: empty path segments are refused`);
    const path = prefix ? `${body}/*` : body;
    if (!paths.includes(path)) paths.push(path);
  }
  return { ok: true, paths };
}

/** Whether a pathname is inside a login card's read paths (MIPI-119): an exact path, or a prefix on whole segments. */
export function inReadPaths(pathname: string, readPaths: readonly string[]): boolean {
  return readPaths.some((path) =>
    path.endsWith("/*") ? pathMatches(pathname, path.slice(0, -2)) : pathname === path,
  );
}

/** What a call asks for: a read (`secret_get`) or a change (`secret_request`). */
export type SecretIntent = "read" | "change";

/**
 * Why a URL is refused for this policy, on the first request and on every redirect hop: https only, the policy's port,
 * the core URL rules, a listed host, and a listed path on whole segments. The raw path is checked as written and again
 * after parsing.
 */
export function urlRefusal(
  address: string,
  policy: SecretPolicy,
  ownHosts: readonly string[],
):
  | { readonly kind: "ok"; readonly url: URL }
  | { readonly kind: "refused"; readonly reason: string } {
  const refuse = (reason: string) => ({ kind: "refused" as const, reason });
  const unsafe = addressRefusal(address);
  if (unsafe !== undefined) return refuse(unsafe);
  const raw = rawPathOf(address);
  if (raw === undefined) return refuse("that is not a full https URL");
  const rawRefused = rawPathRefusal(raw);
  if (rawRefused !== undefined) return refuse(rawRefused);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return refuse("that is not a URL");
  }
  if (url.protocol !== "https:") return refuse("only https is allowed with a secret");
  const refused = refusedUrl(url, ownHosts);
  if (refused !== undefined) return refuse(refused);
  const parsedRefused = rawPathRefusal(url.pathname);
  if (parsedRefused !== undefined) return refuse(parsedRefused);
  const host = normalHost(url.hostname);
  // No listed hosts (MIPI-116): any host the core rules allow; the ask decision asks about a new one.
  if (policy.hosts.length > 0 && !policy.hosts.includes(host)) {
    return refuse(`${host} is not a host this secret is for`);
  }
  const port = url.port === "" ? 443 : Number(url.port);
  if (port !== (policy.port ?? 443)) return refuse(`port ${port} is not allowed for this secret`);
  if (
    policy.paths !== undefined &&
    !policy.paths.some((prefix) => pathMatches(url.pathname, prefix))
  ) {
    return refuse(`${url.pathname} is not a path this secret is for`);
  }
  return { kind: "ok", url };
}

/** Why a method is refused for this policy and intent. */
export function methodRefusal(
  method: string,
  intent: SecretIntent,
  policy: SecretPolicy,
): string | undefined {
  if (!(HTTP_METHODS as readonly string[]).includes(method))
    return `${method} is not a method MiPi sends`;
  const reads = READ_METHODS.includes(method as HttpMethod);
  if (intent === "read" && !reads)
    return `${method} changes data; use the request tool, which asks first`;
  if (intent === "change" && reads) return `${method} only reads; use the read tool`;
  if (!policy.methods.includes(method as HttpMethod))
    return `${method} is not allowed for this secret`;
  return undefined;
}

/** Why the caller's headers are refused: one the model may never set, the secret's own, or a malformed one. */
export function headerRefusal(
  headers: Readonly<Record<string, string>>,
  policy: SecretPolicy,
): string | undefined {
  const own = policy.inject.header.toLowerCase();
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name)) return `"${name}" is not a header name`;
    const lower = name.toLowerCase();
    if ((FORBIDDEN_HEADERS as readonly string[]).includes(lower) || lower === own) {
      return `the ${name} header can't be set`;
    }
    if (/[\r\n\0]/.test(value)) return `the ${name} header can't contain line breaks`;
  }
  return undefined;
}

/** The facts the ask decision reads about the running turn (`askFacts` in `vault.ts`). */
export type AskFacts = {
  /**
   * The chat can still see a call to a tool whose output is untrusted (a fetched page, a secret's response): any since
   * its last plain reset, not just this run (MIPI-122). The field keeps its name: the wire and the cards use it.
   */
  readonly untrustedRun: boolean;
  /** An input of the turn has authority other than `owner` (the relay, a reminder, also through a bot), or there is none. */
  readonly nonOwnerInput: boolean;
  /**
   * An input of the turn has authority other than `owner` or `owner-automated` (the relay, also through a bot, or an input
   * whose registration says nothing), or there is none (MIPI-154). Fails closed: only an explicit registration lets a
   * turn the owner didn't type count as the owner's own.
   */
  readonly externalInput: boolean;
  /** The sources (`InputOrigin.source`) of the turn's external inputs, for a card to name (MIPI-154). */
  readonly externalSources: readonly string[];
  /** An input of the turn is automated (a reminder). */
  readonly automated: boolean;
  /**
   * The hosts this chat holds private data from (`egress-lock.ts`, MIPI-119): a secret's response read before. A read
   * on any other host asks, so a secret can't carry data from one site to another in its URL.
   */
  readonly privateOrigins: readonly string[];
  /**
   * The same, with where each came from (MIPI-154). Absent (facts built by hand): every host in `privateOrigins` reads
   * as locked to itself.
   */
  readonly privateOriginEntries?: readonly PrivateOriginEntry[];
};

/**
 * Which held private data a call may carry beside its own host (MIPI-154), as the calling extension knows its sources
 * now. Generic: core knows only groups and source ids.
 */
export type SharePolicy = {
  /** The group the destination belongs to. */
  readonly shareGroup: string;
  /** The sources the caller counts in that group now: each by its host and id, as recorded. */
  readonly eligibleSources: readonly { readonly host: string; readonly sourceId: string }[];
};

/** Where a call goes, as `crossHost` weighs what the chat holds. */
export type CallTarget = {
  /** The caller's id for the destination (one connection of its): then only that source's own data is its own. */
  readonly targetSourceId?: string;
  readonly sharePolicy?: SharePolicy;
};

/** What a chat holds, with provenance: the facts' entries, or each host locked when the facts carry none. */
export const heldEntries = (
  facts: Pick<AskFacts, "privateOrigins" | "privateOriginEntries">,
): readonly PrivateOriginEntry[] =>
  facts.privateOriginEntries ?? facts.privateOrigins.map((host) => ({ host }));

/**
 * Whether one held entry may go to `target` (MIPI-154): the destination's own data (the same host for a call that
 * names no source; the same host and source for one that does, never another source's data on that host), or data
 * its share policy covers: recorded in the group when it arrived, and from a source the caller still counts in it.
 */
export function entryGoes(
  entry: PrivateOriginEntry,
  target: string,
  call: CallTarget = {},
): boolean {
  if (
    call.targetSourceId === undefined
      ? entry.host === target
      : entry.host === target && entry.sourceId === call.targetSourceId
  ) {
    return true;
  }
  const policy = call.sharePolicy;
  return (
    policy !== undefined &&
    entry.shareGroup !== undefined &&
    entry.sourceId !== undefined &&
    entry.shareGroup === policy.shareGroup &&
    policy.eligibleSources.some(
      ({ host, sourceId }) => host === entry.host && sourceId === entry.sourceId,
    )
  );
}

/** Whether the chat holds private data that may not go to `target` (MIPI-119, MIPI-154). */
export const crossHost = (
  facts: Pick<AskFacts, "privateOrigins" | "privateOriginEntries">,
  target: string,
  call: CallTarget = {},
): boolean => heldEntries(facts).some((entry) => !entryGoes(entry, target, call));

/**
 * Why the vault asks the owner about a call (MIPI-154), most specific first: the secret's own "Always ask", a login
 * sharing its name, a change the caller didn't allow outright, private data from elsewhere, then the turn.
 */
export type VaultAskReason =
  | "always-ask"
  | "shared-name"
  | "not-allowlisted"
  | "cross-host"
  | "first-use"
  | "untrusted-run"
  | "non-owner-input"
  | "automated";

/**
 * Why a call that passed every check must ask the owner, or undefined when it may go now. A change asks, unless the
 * owner allowed it outright in the caller's settings, the secret isn't "Always ask", and, on a turn the owner didn't
 * start or set up, it carries no private data to a host it may not reach (MIPI-233). A read asks under `approve`; under
 * `first-use` on a host the owner hasn't approved yet (MIPI-116); and under `auto` and `first-use` too when the chat can
 * still see untrusted content, holds private data from another host (MIPI-119), answers a non-owner input, or is
 * automated. `none` never gets here: it is refused before.
 */
export function askReason(
  botAccess: Exclude<BotAccess, "none">,
  intent: SecretIntent,
  facts: AskFacts,
  hostApproved: boolean,
  /** The call's destination host, normalized. */
  target: string,
  /**
   * The owner allowed this change outright in the caller's own settings (`SecretCall.allowlisted`): it goes unasked
   * unless the secret is "Always ask", or an external turn would carry private data to another host. Ignored for a
   * read. It does not wait for `hostApproved`: the caller's setting already pinned the destination, and a change never
   * records a host approval, so requiring one would make Allow ask every time under "first-use".
   */
  allowlisted = false,
  /** Which held data the destination may take beside its own host (MIPI-154). */
  call: CallTarget = {},
  /**
   * Core let the call run because it only reads (`SecretCall.reads`, MIPI-199), though it is sent as a change: it goes
   * unasked, private data in the chat or not, unless the secret is "Always ask".
   */
  reads = false,
): VaultAskReason | undefined {
  const cross = crossHost(facts, target, call);
  // The owner allowed this kind of call outright (a plug tool set to Allow): it goes whatever the chat read,
  // except under "Always ask", which is the secret's own setting, or with private data its destination may not take
  // (MIPI-119) on a turn the relay started. On the owner's own turns, and those they set up, their Allow
  // stands over that lock (MIPI-233).
  if (intent === "change") {
    if (botAccess === "approve") return "always-ask";
    if (reads) return undefined;
    if (!allowlisted) return "not-allowlisted";
    return cross && facts.externalInput ? "cross-host" : undefined;
  }
  const turn = (): VaultAskReason | undefined =>
    cross
      ? "cross-host"
      : facts.untrustedRun
        ? "untrusted-run"
        : facts.nonOwnerInput
          ? "non-owner-input"
          : facts.automated
            ? "automated"
            : undefined;
  switch (botAccess) {
    case "approve":
      return "always-ask";
    case "auto":
      return turn();
    case "first-use":
      return turn() ?? (hostApproved ? undefined : "first-use");
    default: {
      const _: never = botAccess;
      return "always-ask";
    }
  }
}

/** `askReason` as a yes or no: whether a call that passed every check may go now or must ask the owner. */
export function askDecision(...args: Parameters<typeof askReason>): "allow" | "ask" {
  return askReason(...args) === undefined ? "allow" : "ask";
}
