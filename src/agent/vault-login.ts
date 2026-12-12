/**
 * Site logins (MIPI-106): MiPi signs in to a site through its login form with a username and the password the vault
 * holds, keeps the session's cookies in memory only, and sends them with the bot's requests. Generic: a login is
 * described by its policy (`SiteLogin`), and no site is named here.
 *
 * Signing in: load the login page first when there is one (its cookies, its CSRF token), then POST the form. Success is
 * the session cookie being set. A page or answer that asks for a CAPTCHA, a second factor or JavaScript refuses with
 * that reason and points to the browser route (Vault 9): MiPi never tries to get past one.
 *
 * Sessions live in this object, per secret, and are lost on restart: the next use signs in again. A session is
 * dropped when its login settings or password change (a fingerprint), and when the site signs MiPi out (401, 403, or a
 * redirect to the login page): the vault then signs in once more and retries.
 *
 * Core code: it names no door, extension, provider or site.
 */
import type { FormSiteLogin, SiteLogin } from "../lib/vault.ts";
import { readCapped } from "../lib/read-capped.ts";
import { MAX_REDIRECTS, refusedUrl } from "./outbound.ts";
import { normalHost } from "./settings.ts";
import { addressRefusal, rawPathOf, rawPathRefusal } from "./vault-policy.ts";

/** The most of a login page or answer read. */
const MAX_LOGIN_BYTES = 512 * 1024;

/** Where the refusal points when a site can't be signed in to with plain requests. */
/**
 * What a sign-in that needs a real browser says (MIPI-117): plainly, so the owner and the assistant know why it stopped,
 * and where to go next. The browser is an optional extension (MIPI-118) that may be off on this MiPi, so the text names
 * both ways and stays the same either way (it reaches the model; nothing time- or setting-dependent goes in it).
 */
export const BROWSER_ROUTE =
  "this site needs a real browser to sign in: if MiPi's browser is on, open the site's sign-in page with browser_open and sign in with browser_sign_in (or browser_ask_owner, so the owner signs in); otherwise tell the owner the site needs the browser";

/** A session: cookie names to values, in the order the site set them. */
export type CookieJar = Map<string, string>;

export type SignInResult =
  | {
      readonly kind: "session";
      readonly cookies: CookieJar;
      /** Every cookie value the sign-in saw, kept or not: the scrubber hides all of them. */
      readonly seen: ReadonlySet<string>;
    }
  | {
      readonly kind: "refused";
      readonly reason: string;
      /**
       * Whether the site plainly needs a real browser (MIPI-118): a CAPTCHA, a bot challenge, a code field, a login
       * page with no form to fill or none at all, or a sign-in sent on to another host. A wrong password is not one.
       */
      readonly needsBrowser: boolean;
    };

/** Sends one request with no redirect followed; the vault's own fetch, within its deadline. */
export type LoginSend = (request: Request) => Promise<Response>;

/** Words that mean the page wants a person, not a request. Lowercase. */
const CAPTCHA_SIGNALS = [
  "g-recaptcha",
  "grecaptcha",
  "recaptcha/api",
  "recaptcha_token",
  "h-captcha",
  "hcaptcha.com",
  "cf-turnstile",
  "challenges.cloudflare.com",
  "/cdn-cgi/challenge-platform",
  "arkoselabs",
  "funcaptcha",
];
/**
 * An input name that asks for a one-time code: certain enough to refuse even when the answer also set a cookie (a
 * half-signed-in session waiting for the code).
 */
const CODE_NAME = /^(?:otp|totp|mfa_?code|two_?factor_?code|verification_?code)\b/i;
const CODE_AUTOCOMPLETE = /^one-time-code\b/i;
/**
 * Words that point at a second factor. Too loose to refuse on alone (a dashboard may offer to turn 2FA on): they only
 * explain a sign-in that failed. `2fa` must be a whole word, never part of a colour or an id.
 */
const SECOND_FACTOR_WORDS =
  /two-factor|two factor|\b2fa\b|one-time code|verification code|authenticator app/i;

/** Applies `Set-Cookie` lines to a jar: a cookie set empty, or expired, is removed. Attributes are otherwise ignored. */
export function applySetCookies(jar: CookieJar, lines: readonly string[], now: number): void {
  for (const line of lines) {
    const [pair = "", ...attributes] = line.split(";");
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    const expired = attributes.some((attribute) => {
      const [key = "", raw = ""] = attribute.split("=", 2).map((part) => part.trim());
      // RFC 6265: a Max-Age that isn't a whole number is ignored, so an empty one doesn't expire the cookie.
      if (key.toLowerCase() === "max-age") return /^-?\d+$/.test(raw) && Number(raw) <= 0;
      if (key.toLowerCase() === "expires") {
        const when = Date.parse(raw);
        return Number.isFinite(when) && when <= now;
      }
      return false;
    });
    jar.delete(name);
    if (value !== "" && !expired) jar.set(name, value);
  }
}

/** The `Cookie` header for a jar. */
export const cookieHeader = (jar: CookieJar): string =>
  [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

const decodeEntities = (text: string): string =>
  text
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

/**
 * Every `<input>` tag in a page, as its attributes: names lowercased, values entity-decoded, the first of a repeated
 * name kept (as browsers do). Attributes are read whole, so `data-name` is never `name` and a quoted value that holds
 * `name=` is never an attribute.
 */
function inputs(html: string): Map<string, string>[] {
  return [...html.matchAll(/<input\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)].map((match) => {
    const attributes = new Map<string, string>();
    for (const attribute of (match[1] ?? "").matchAll(
      /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g,
    )) {
      const key = attribute[1]!.toLowerCase();
      if (attributes.has(key)) continue;
      attributes.set(key, decodeEntities(attribute[2] ?? attribute[3] ?? attribute[4] ?? ""));
    }
    return attributes;
  });
}

/** The value of the first `<input>` named `name` in a page, if any. */
export function inputValue(html: string, name: string): string | undefined {
  const input = inputs(html).find((attributes) => attributes.get("name") === name);
  return input?.get("value");
}

/** Whether a page has a field for a one-time code. */
const hasCodeField = (html: string): boolean =>
  inputs(withoutInertMarkup(html)).some(
    (attributes) =>
      CODE_NAME.test(attributes.get("name") ?? "") ||
      CODE_AUTOCOMPLETE.test(attributes.get("autocomplete") ?? ""),
  );

/**
 * Why a page or answer can't be signed in through with requests, or undefined: a CAPTCHA, a bot challenge (Cloudflare
 * marks one with `cf-mitigated`, whatever the body says), or a field for a one-time code.
 */
export function personNeeded(text: string, status: number, headers: Headers): string | undefined {
  const lower = text.toLowerCase();
  if (CAPTCHA_SIGNALS.some((signal) => lower.includes(signal))) {
    return `the site asks for a CAPTCHA; ${BROWSER_ROUTE}`;
  }
  if (headers.get("cf-mitigated") !== null || (status === 403 && lower.includes("just a moment"))) {
    return `the site answered with a bot challenge; ${BROWSER_ROUTE}`;
  }
  if (hasCodeField(text)) return `the site asks for a second factor (2FA); ${BROWSER_ROUTE}`;
  return undefined;
}

/** Ignore HTML comments and script bodies while looking for fields that a person can fill. */
const withoutInertMarkup = (html: string): string =>
  html.replace(
    /<!--[\s\S]*?(?:-->|$)|<script(?=\s|>)(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/script\s*>|$)/gi,
    "",
  );

/** Detect a real form containing a password input or the configured password field. */
export function hasPasswordForm(html: string, passwordField: string): boolean {
  let inForm = false;
  // Consume complete tags to skip markup inside quoted attributes. Each opening form is visited once,
  // including when the page leaves the form open at the end of the HTML.
  const tags = withoutInertMarkup(html).matchAll(
    /<(\/?)([a-z][a-z0-9:-]*)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi,
  );
  for (const [tag, slash, name] of tags) {
    const element = name?.toLowerCase();
    if (element === "form") inForm = slash === "";
    if (!inForm || slash !== "" || element !== "input") continue;
    const [attributes] = inputs(tag);
    if (
      attributes?.get("type")?.toLowerCase() === "password" ||
      attributes?.get("name") === passwordField
    ) {
      return true;
    }
  }
  return false;
}

/** Whether a failed sign-in's answer talks about a second factor. */
export const mentionsSecondFactor = (text: string): boolean => SECOND_FACTOR_WORDS.test(text);

/** Every value the `Set-Cookie` lines carry, emptied or expired ones included: what the scrubber must know. */
export function setCookieValues(lines: readonly string[]): string[] {
  return lines.flatMap((line) => {
    const pair = line.split(";", 1)[0] ?? "";
    const at = pair.indexOf("=");
    const value = at <= 0 ? "" : pair.slice(at + 1).trim();
    return value === "" ? [] : [value];
  });
}

/** Whether a URL is the login page or the form's address: a redirect there means the session ended. */
export function isLoginAddress(url: URL, login: SiteLogin): boolean {
  const addresses = login.mode === "browser" ? [login.page] : [login.page, login.action];
  return addresses.some((address) => {
    if (address === undefined) return false;
    const target = URL.parse(address);
    return (
      target !== null &&
      normalHost(target.hostname) === normalHost(url.hostname) &&
      target.pathname.replace(/\/+$/, "") === url.pathname.replace(/\/+$/, "")
    );
  });
}

/**
 * Whether a response means the session is gone. A redirect to the login page always does. A 401 does. A 403 does only
 * for a read: a change refused with 403 may be a real "forbidden", and resending it would send the change twice.
 */
export function signedOut(
  response: Response,
  url: URL,
  login: SiteLogin,
  method: string,
): "redirect" | "status" | undefined {
  const location = response.headers.get("Location");
  if (response.status >= 300 && response.status < 400 && location !== null) {
    const next = URL.parse(location, url);
    return next !== null && isLoginAddress(next, login) ? "redirect" : undefined;
  }
  if (response.status === 401) return "status";
  if (response.status === 403 && (method === "GET" || method === "HEAD")) return "status";
  return undefined;
}

interface SignInOptions {
  readonly send: LoginSend;
  readonly now: () => number;
  readonly userAgent: string;
  /** Whether a redirect target may be followed: the policy's URL rules. */
  readonly allowed: (url: URL) => string | undefined;
  /** MiPi's own hostnames (`AgentSettings.ownHosts`): another host a redirect names is refused, not routed to a browser. */
  readonly ownHosts?: readonly string[];
}

/** Why a redirect to another host is refused outright, or undefined when a browser may take it on. */
function crossHostRefusal(next: URL, ownHosts: readonly string[]): string | undefined {
  if (next.protocol !== "https:") return "only https is allowed with a login";
  return refusedUrl(next, ownHosts) ?? rawPathRefusal(next.pathname);
}

/**
 * Signs in: the login page first (following same-host redirects the policy allows), then the form. Returns the
 * session's cookies, or a refusal whose reason never holds the password or a cookie value.
 */
export async function signIn(
  // The username to sign in with: the stored one, or a login provider's, resolved for this sign-in (MIPI-112).
  login: FormSiteLogin & { readonly username: string },
  password: string,
  options: SignInOptions,
): Promise<SignInResult> {
  const refuse = (reason: string, needsBrowser = false): SignInResult => ({
    kind: "refused",
    reason,
    needsBrowser,
  });
  const { send, now, userAgent, allowed, ownHosts = [] } = options;
  const jar: CookieJar = new Map();
  const seen = new Set<string>();
  const take = (lines: readonly string[]): void => {
    for (const value of setCookieValues(lines)) seen.add(value);
    applySetCookies(jar, lines, now());
  };
  let html = "";

  const action = URL.parse(login.action);
  if (action === null) return refuse("the login form's address isn't a URL");
  const actionRefused = allowed(action);
  if (actionRefused !== undefined) return refuse(`the login form: ${actionRefused}`);

  if (login.page !== undefined) {
    let url = URL.parse(login.page);
    if (url === null) return refuse("the login page's address isn't a URL");
    for (let hop = 0; ; hop++) {
      const refused = allowed(url);
      if (refused !== undefined) return refuse(`the login page: ${refused}`);
      const response = await send(
        new Request(url, {
          headers: {
            "User-Agent": userAgent,
            Accept: "text/html,application/xhtml+xml",
            ...(jar.size === 0 ? {} : { Cookie: cookieHeader(jar) }),
          },
          redirect: "manual",
        }),
      );
      take(response.headers.getSetCookie());
      const location = response.headers.get("Location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.body?.cancel().catch(() => undefined);
        if (hop >= MAX_REDIRECTS)
          return refuse(`the login page redirects more than ${MAX_REDIRECTS} times`);
        // As the vault's own requests do: `URL` drops tabs and newlines and resolves dot segments, so the address is
        // checked as written first.
        const unsafe =
          addressRefusal(location) ??
          rawPathRefusal(rawPathOf(location) ?? location.split(/[?#]/)[0]!);
        if (unsafe !== undefined) {
          return refuse(`the login page redirects to a refused address: ${unsafe}`);
        }
        const next = URL.parse(location, url);
        if (next === null) return refuse("the login page redirects to an address that isn't a URL");
        if (normalHost(next.hostname) !== normalHost(url.hostname)) {
          const unsafeTarget = crossHostRefusal(next, ownHosts);
          if (unsafeTarget !== undefined) {
            return refuse(`the login page redirects to a refused address: ${unsafeTarget}`);
          }
          return refuse(
            `the login page redirects to ${normalHost(next.hostname)}, another host; ${BROWSER_ROUTE}`,
            true,
          );
        }
        url = next;
        continue;
      }
      html = new TextDecoder().decode((await readCapped(response, MAX_LOGIN_BYTES)).bytes);
      const person = personNeeded(html, response.status, response.headers);
      if (person !== undefined) return refuse(person, true);
      // No login page here: the site's sign-in is elsewhere, often behind a button only a browser follows (MIPI-118).
      if (response.status === 404 || response.status === 410) {
        return refuse(
          `the login page answered ${response.status}: the site's sign-in is somewhere else; set the login page, or ${BROWSER_ROUTE}`,
          true,
        );
      }
      if (response.status >= 400) {
        return refuse(`the login page answered ${response.status}`);
      }
      // The GET probe (MIPI-118): only a page with a form to fill is POSTed to.
      if (!hasPasswordForm(html, login.passwordField)) {
        return refuse(
          `the login page has no sign-in form MiPi can fill (it may be built with JavaScript); ${BROWSER_ROUTE}`,
          true,
        );
      }
      break;
    }
  }

  const form = new URLSearchParams();
  for (const [name, value] of Object.entries(login.fields ?? {})) form.set(name, value);
  form.set(login.usernameField, login.username);
  form.set(login.passwordField, password);
  const headers = new Headers({
    "User-Agent": userAgent,
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "text/html,application/xhtml+xml,application/json",
    Origin: action.origin,
    Referer: login.page ?? action.origin + "/",
  });
  if (login.csrf !== undefined) {
    const { from, name, to, as } = login.csrf;
    const token = from === "cookie" ? jar.get(name) : inputValue(html, name);
    if (token === undefined || token === "") {
      return refuse(
        from === "cookie"
          ? `no "${name}" cookie came back for the CSRF token`
          : `the login page has no "${name}" input for the CSRF token`,
      );
    }
    if (to === "field") form.set(as, token);
    else headers.set(as, token);
  }
  if (jar.size > 0) headers.set("Cookie", cookieHeader(jar));

  const response = await send(
    new Request(action, { method: "POST", headers, body: form.toString(), redirect: "manual" }),
  );
  const setByForm = response.headers.getSetCookie();
  take(setByForm);
  const answer = new TextDecoder().decode((await readCapped(response, MAX_LOGIN_BYTES)).bytes);
  // A person is needed: refuse first, whatever cookies came with it.
  const person = personNeeded(answer, response.status, response.headers);
  if (person !== undefined) return refuse(person, true);
  const secondFactor = mentionsSecondFactor(answer)
    ? " The page mentions a second factor (2FA)."
    : "";
  if (response.status >= 400) {
    return refuse(
      `the site refused the sign-in (status ${response.status}): check the username and password, or the form's field names.${secondFactor}`,
    );
  }
  if (signedOut(response, action, login, "POST") !== undefined) {
    return refuse(
      `the site sent the form back to the login page: the username or password may be wrong.${secondFactor}`,
    );
  }
  // Sent on to another host (single sign-on, a challenge) with no session cookie named: a cookie set on the way out is
  // no proof of a sign-in, so it isn't taken as one.
  const location = response.headers.get("Location");
  if (
    login.sessionCookie === undefined &&
    response.status >= 300 &&
    response.status < 400 &&
    location !== null
  ) {
    const next = URL.parse(location, action);
    if (next !== null && normalHost(next.hostname) !== normalHost(action.hostname)) {
      const unsafeTarget = crossHostRefusal(next, ownHosts);
      if (unsafeTarget !== undefined) {
        return refuse(
          `the site sent the sign-in on to a refused address: ${unsafeTarget}.${secondFactor}`,
        );
      }
      return refuse(
        `the site sent the sign-in on to ${normalHost(next.hostname)}, another host: name the session cookie if this is right, or ${BROWSER_ROUTE}.${secondFactor}`,
        true,
      );
    }
  }
  // What the form itself set, live: an emptied or expired cookie doesn't count.
  const setNow: CookieJar = new Map();
  applySetCookies(setNow, setByForm, now());
  const signedIn =
    login.sessionCookie === undefined
      ? setNow.size > 0 && jar.size > 0
      : setNow.has(login.sessionCookie);
  if (signedIn) return { kind: "session", cookies: jar, seen };
  const missing =
    login.sessionCookie === undefined
      ? "the form set no cookie"
      : `the form didn't set the "${login.sessionCookie}" cookie`;
  return refuse(
    `${missing} (status ${response.status}): check the username, password, or form settings.${secondFactor}`,
  );
}

/** A session as kept: its cookies now, and every cookie value it has seen, for the scrubber. */
export interface LoginSession {
  readonly cookies: CookieJar;
  readonly seen: Set<string>;
}

/** At most this many past cookie values are remembered per session for scrubbing; the oldest go first. */
const MAX_SEEN = 256;

/** Remembers a value for the scrubber, keeping the set bounded. */
export function remember(seen: Set<string>, values: Iterable<string>): void {
  for (const value of values) {
    seen.delete(value);
    seen.add(value);
  }
  for (const oldest of seen) {
    if (seen.size <= MAX_SEEN) break;
    seen.delete(oldest);
  }
}

/**
 * The sessions, in memory only, per secret. A session is kept with a fingerprint of what it was made from (the login
 * settings and the password), so changing either makes the next use sign in again.
 */
export class LoginSessions {
  readonly #sessions = new Map<string, { readonly fingerprint: string } & LoginSession>();

  get(secretId: string, fingerprint: string): LoginSession | undefined {
    const session = this.#sessions.get(secretId);
    if (session === undefined) return undefined;
    if (session.fingerprint !== fingerprint) {
      this.#sessions.delete(secretId);
      return undefined;
    }
    return session;
  }

  set(secretId: string, fingerprint: string, session: LoginSession): void {
    this.#sessions.set(secretId, { fingerprint, ...session });
  }

  drop(secretId: string): void {
    this.#sessions.delete(secretId);
  }
}
