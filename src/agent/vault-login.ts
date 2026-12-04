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
import type { SiteLogin } from "../lib/vault.ts";
import { readCapped } from "../lib/read-capped.ts";
import { MAX_REDIRECTS } from "./outbound.ts";
import { normalHost } from "./settings.ts";

/** The most of a login page or answer read. */
const MAX_LOGIN_BYTES = 512 * 1024;

/** Where the refusal points when a site can't be signed in to with plain requests. */
export const BROWSER_ROUTE = "this site needs the browser route (Vault 9)";

/** A session: cookie names to values, in the order the site set them. */
export type CookieJar = Map<string, string>;

export type SignInResult =
  | { readonly kind: "session"; readonly cookies: CookieJar }
  | { readonly kind: "refused"; readonly reason: string };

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
const SECOND_FACTOR_SIGNALS = [
  "two-factor",
  "two factor",
  "2fa",
  "one-time code",
  "verification code",
  'name="otp"',
  'name="totp"',
  "authenticator app",
];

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
      if (key.toLowerCase() === "max-age") return Number(raw) <= 0;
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

/** The value of the first `<input>` named `name` in a page, if any. */
export function inputValue(html: string, name: string): string | undefined {
  for (const match of html.matchAll(/<input\b[^>]*>/gi)) {
    const tag = match[0];
    const attribute = (key: string) =>
      new RegExp(`\\b${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
    const named = attribute("name");
    const tagName = named?.[1] ?? named?.[2] ?? named?.[3];
    if (tagName === undefined || decodeEntities(tagName) !== name) continue;
    const value = attribute("value");
    const raw = value?.[1] ?? value?.[2] ?? value?.[3];
    return raw === undefined ? undefined : decodeEntities(raw);
  }
  return undefined;
}

/** Why a page or answer can't be signed in through with requests, or undefined. */
export function personNeeded(text: string, status: number): string | undefined {
  const lower = text.toLowerCase();
  if (CAPTCHA_SIGNALS.some((signal) => lower.includes(signal))) {
    return `the site asks for a CAPTCHA; ${BROWSER_ROUTE}`;
  }
  if (status === 403 && lower.includes("just a moment")) {
    return `the site answered with a bot challenge; ${BROWSER_ROUTE}`;
  }
  if (SECOND_FACTOR_SIGNALS.some((signal) => lower.includes(signal))) {
    return `the site asks for a second factor (2FA); ${BROWSER_ROUTE}`;
  }
  return undefined;
}

/** Whether a URL is the login page or the form's address: a redirect there means the session ended. */
export function isLoginAddress(url: URL, login: SiteLogin): boolean {
  return [login.page, login.action].some((address) => {
    if (address === undefined) return false;
    const target = URL.parse(address);
    return (
      target !== null &&
      normalHost(target.hostname) === normalHost(url.hostname) &&
      target.pathname.replace(/\/+$/, "") === url.pathname.replace(/\/+$/, "")
    );
  });
}

/** Whether a response means the session is gone: 401, 403, or a redirect to the login page. */
export function signedOut(response: Response, url: URL, login: SiteLogin): boolean {
  if (response.status === 401 || response.status === 403) return true;
  const location = response.headers.get("Location");
  if (response.status < 300 || response.status >= 400 || location === null) return false;
  const next = URL.parse(location, url);
  return next !== null && isLoginAddress(next, login);
}

interface SignInOptions {
  readonly send: LoginSend;
  readonly now: () => number;
  readonly userAgent: string;
  /** Whether a redirect target may be followed: the policy's URL rules. */
  readonly allowed: (url: URL) => string | undefined;
}

/**
 * Signs in: the login page first (following same-host redirects the policy allows), then the form. Returns the
 * session's cookies, or a refusal whose reason never holds the password or a cookie value.
 */
export async function signIn(
  login: SiteLogin,
  password: string,
  options: SignInOptions,
): Promise<SignInResult> {
  const refuse = (reason: string): SignInResult => ({ kind: "refused", reason });
  const { send, now, userAgent, allowed } = options;
  const jar: CookieJar = new Map();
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
      applySetCookies(jar, response.headers.getSetCookie(), now());
      const location = response.headers.get("Location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.body?.cancel().catch(() => undefined);
        if (hop >= MAX_REDIRECTS)
          return refuse(`the login page redirects more than ${MAX_REDIRECTS} times`);
        const next = URL.parse(location, url);
        if (next === null) return refuse("the login page redirects to an address that isn't a URL");
        if (normalHost(next.hostname) !== normalHost(url.hostname)) {
          return refuse(`the login page redirects to ${normalHost(next.hostname)}, another host`);
        }
        url = next;
        continue;
      }
      html = new TextDecoder().decode((await readCapped(response, MAX_LOGIN_BYTES)).bytes);
      const person = personNeeded(html, response.status);
      if (person !== undefined) return refuse(person);
      if (response.status >= 400) {
        return refuse(`the login page answered ${response.status}`);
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
  applySetCookies(jar, setByForm, now());
  const answer = new TextDecoder().decode((await readCapped(response, MAX_LOGIN_BYTES)).bytes);
  if (login.sessionCookie !== undefined && jar.has(login.sessionCookie)) {
    return { kind: "session", cookies: jar };
  }
  const person = personNeeded(answer, response.status);
  if (person !== undefined) return refuse(person);
  // No session cookie named: the form answered without an error and set a cookie.
  if (login.sessionCookie === undefined && response.status < 400 && setByForm.length > 0) {
    return { kind: "session", cookies: jar };
  }
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    return refuse(
      `the site refused the sign-in (status ${response.status}): check the username and password, or the form's field names`,
    );
  }
  const missing =
    login.sessionCookie === undefined
      ? "no cookie came back"
      : `no "${login.sessionCookie}" cookie came back`;
  return refuse(
    `${missing} (status ${response.status}): the username or password may be wrong, or the site may need JavaScript (${BROWSER_ROUTE})`,
  );
}

/**
 * The sessions, in memory only, per secret. A session is kept with a fingerprint of what it was made from (the login
 * settings and the stored password's ciphertext), so changing either makes the next use sign in again.
 */
export class LoginSessions {
  readonly #sessions = new Map<
    string,
    { readonly fingerprint: string; readonly cookies: CookieJar }
  >();

  get(secretId: string, fingerprint: string): CookieJar | undefined {
    const session = this.#sessions.get(secretId);
    if (session === undefined) return undefined;
    if (session.fingerprint !== fingerprint) {
      this.#sessions.delete(secretId);
      return undefined;
    }
    return session.cookies;
  }

  set(secretId: string, fingerprint: string, cookies: CookieJar): void {
    this.#sessions.set(secretId, { fingerprint, cookies });
  }

  drop(secretId: string): void {
    this.#sessions.delete(secretId);
  }
}
