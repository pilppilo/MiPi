/**
 * A one-off check for MIPI-106 (Vault 8, site logins): can a Cloudflare Worker sign in to edX with plain requests,
 * the way Open edX's own login page does? It runs the two steps a login would take, with a made-up account:
 *
 *   1. `GET https://courses.edx.org/csrf/api/v1/token`: the CSRF token, and its `csrftoken` cookie.
 *   2. `POST https://courses.edx.org/api/user/v2/account/login_session/`: the login form, with that token.
 *
 * A wrong-password answer from edX (an `error_code` in JSON) means plain requests reach the login endpoint, so a recipe
 * can work. A bot challenge (`cf-mitigated`, a 403 HTML page) or a CAPTCHA field means they can't.
 *
 * It reports statuses, header and cookie **names**, JSON keys and edX's error code, never a cookie or token value. The
 * account is `@example.invalid` with a random password, so no real login is tried. Temporary: the site-login feature
 * replaces it, and removes this route.
 */

/** The origin of edX's LMS, where the login endpoints are. */
const EDX_LMS = "https://courses.edx.org";
/** Where edX's login page (an MFE) lives: the login POST comes from there. */
const EDX_AUTHN = "https://authn.edx.org";
const TIMEOUT_MS = 15_000;
const MAX_BODY = 64 * 1024;

export type ProbeFetch = (request: Request) => Promise<Response>;

/** What one request answered: shapes and names only. */
export interface ProbeStep {
  readonly step: string;
  readonly url: string;
  readonly status: number | null;
  readonly error?: string;
  readonly contentType?: string;
  readonly server?: string;
  /** Cloudflare's bot mitigation said so (`cf-mitigated: challenge`). */
  readonly cfMitigated?: string;
  /** Where a redirect points, without its query. */
  readonly location?: string;
  readonly cookieNames: readonly string[];
  /** Top-level keys of a JSON answer. */
  readonly jsonKeys?: readonly string[];
  /** edX's `error_code`, when the answer has one. */
  readonly errorCode?: string;
  /** The `<title>` of an HTML answer, clipped. */
  readonly htmlTitle?: string;
  /** Words in the answer that point at a CAPTCHA or a challenge. */
  readonly signals: readonly string[];
}

export interface LoginProbeReport {
  readonly site: "edx";
  readonly at: string;
  readonly steps: readonly ProbeStep[];
  /** A one-line reading of the steps. */
  readonly verdict: string;
}

const SIGNALS = [
  "captcha",
  "recaptcha",
  "hcaptcha",
  "turnstile",
  "cf-chl",
  "challenge-platform",
  "just a moment",
  "enable javascript",
] as const;

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** A cookie's name from a `Set-Cookie` line. */
const cookieName = (line: string): string => line.split("=", 1)[0]!.trim();

/** A cookie's value from the `Set-Cookie` lines, by name. */
function cookieValue(lines: readonly string[], name: string): string | undefined {
  for (const line of lines) {
    const [pair] = line.split(";", 1);
    const index = pair!.indexOf("=");
    if (index > 0 && pair!.slice(0, index).trim() === name) return pair!.slice(index + 1).trim();
  }
  return undefined;
}

/** A redirect target without its query or fragment, which could hold a token. */
function bareLocation(location: string, base: string): string {
  const url = URL.parse(location, base);
  return url === null ? "(not a URL)" : `${url.origin}${url.pathname}`;
}

async function readText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_BODY) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(
    chunks.reduce((all, chunk) => {
      const next = new Uint8Array(all.length + chunk.length);
      next.set(all);
      next.set(chunk, all.length);
      return next;
    }, new Uint8Array()),
  );
}

/** One request, described. `secrets` are values the description must never hold. */
async function describe(
  step: string,
  request: Request,
  fetcher: ProbeFetch,
  secrets: readonly string[],
): Promise<{
  readonly step: ProbeStep;
  readonly setCookies: readonly string[];
  readonly json?: unknown;
}> {
  const url = `${new URL(request.url).origin}${new URL(request.url).pathname}`;
  let response: Response;
  try {
    response = await fetcher(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      step: { step, url, status: null, error: clip(message, 200), cookieNames: [], signals: [] },
      setCookies: [],
    };
  }
  const setCookies = response.headers.getSetCookie();
  const contentType = response.headers.get("Content-Type") ?? undefined;
  const text = await readText(response);
  const lower = text.toLowerCase();
  let json: unknown;
  let jsonKeys: string[] | undefined;
  let errorCode: string | undefined;
  if (contentType?.includes("json")) {
    try {
      json = JSON.parse(text);
      if (typeof json === "object" && json !== null && !Array.isArray(json)) {
        jsonKeys = Object.keys(json).sort();
        const code = (json as Record<string, unknown>)["error_code"];
        if (typeof code === "string") errorCode = clip(code, 80);
      }
    } catch {
      jsonKeys = undefined;
    }
  }
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1]?.trim();
  const location = response.headers.get("Location");
  const described: ProbeStep = {
    step,
    url,
    status: response.status,
    ...(contentType === undefined ? {} : { contentType: clip(contentType, 80) }),
    ...(response.headers.get("Server") === null
      ? {}
      : { server: clip(response.headers.get("Server")!, 40) }),
    ...(response.headers.get("cf-mitigated") === null
      ? {}
      : { cfMitigated: clip(response.headers.get("cf-mitigated")!, 40) }),
    ...(location === null ? {} : { location: bareLocation(location, request.url) }),
    cookieNames: [...new Set(setCookies.map(cookieName))].sort(),
    ...(jsonKeys === undefined ? {} : { jsonKeys }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(title === undefined || title === "" ? {} : { htmlTitle: clip(title, 80) }),
    signals: SIGNALS.filter((signal) => lower.includes(signal)),
  };
  // Belt and braces: nothing in the description may hold a value that was sent or received.
  const shown = JSON.stringify(described);
  for (const secret of secrets) {
    if (secret.length > 0 && shown.includes(secret)) {
      return {
        step: {
          step,
          url,
          status: response.status,
          error: "withheld",
          cookieNames: [],
          signals: [],
        },
        setCookies,
        json,
      };
    }
  }
  return { step: described, setCookies, json };
}

const randomHex = (bytes: number): string =>
  [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** The two login steps against edX, with a made-up account. */
export async function probeEdxLogin(
  fetcher: ProbeFetch,
  now: () => Date = () => new Date(),
): Promise<LoginProbeReport> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const userAgent = "Mozilla/5.0 (compatible; mipi-login-probe)";
  const email = `mipi-probe-${randomHex(6)}@example.invalid`;
  const password = randomHex(16);
  const steps: ProbeStep[] = [];

  const csrf = await describe(
    "csrf token",
    new Request(`${EDX_LMS}/csrf/api/v1/token`, {
      headers: { Accept: "application/json", "User-Agent": userAgent },
      redirect: "manual",
      signal,
    }),
    fetcher,
    [password],
  );
  const token = cookieValue(csrf.setCookies, "csrftoken");
  const fromJson =
    typeof csrf.json === "object" && csrf.json !== null
      ? (csrf.json as Record<string, unknown>)["csrfToken"]
      : undefined;
  const csrfToken = typeof fromJson === "string" ? fromJson : token;
  steps.push(csrf.step);

  if (csrfToken === undefined || token === undefined) {
    return {
      site: "edx",
      at: now().toISOString(),
      steps,
      verdict: verdict(
        steps,
        "no CSRF token or csrftoken cookie came back, so the login wasn't tried",
      ),
    };
  }

  const login = await describe(
    "login",
    new Request(`${EDX_LMS}/api/user/v2/account/login_session/`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": userAgent,
        "X-CSRFToken": csrfToken,
        Cookie: `csrftoken=${token}`,
        Origin: EDX_AUTHN,
        Referer: `${EDX_AUTHN}/`,
      },
      body: new URLSearchParams({ email_or_username: email, password }).toString(),
      redirect: "manual",
      signal,
    }),
    fetcher,
    [password, csrfToken, token],
  );
  steps.push(login.step);
  return { site: "edx", at: now().toISOString(), steps, verdict: verdict(steps) };
}

/** A plain reading of what the steps show. */
function verdict(steps: readonly ProbeStep[], early?: string): string {
  const blocked = steps.find(
    (step) =>
      step.cfMitigated !== undefined ||
      step.signals.some((signal) => signal !== "enable javascript"),
  );
  if (blocked !== undefined) {
    return `Blocked: "${blocked.step}" got a bot challenge or CAPTCHA (status ${blocked.status ?? "none"}); a plain-request login won't work`;
  }
  if (early !== undefined) return `Inconclusive: ${early}`;
  const login = steps.find((step) => step.step === "login");
  if (login?.status === null || login === undefined) {
    return `Inconclusive: the login request failed (${login?.error ?? "not sent"})`;
  }
  if (login.errorCode !== undefined && login.status >= 400 && login.status < 500) {
    return `Reachable: edX answered the made-up login with "${login.errorCode}" (status ${login.status}), so a plain-request login can work`;
  }
  return `Inconclusive: the login answered status ${login.status} with ${login.contentType ?? "no content type"}; read the steps`;
}
