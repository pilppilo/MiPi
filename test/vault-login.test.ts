/**
 * Site logins (MIPI-106): the generic form login, its checks, the in-memory session, signing in again when the site
 * signs MiPi out, the refusals for CAPTCHA and 2FA, and scrubbing the password and the session's cookies. The vault
 * runs on a real Durable Object's SQLite; the site is faked.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { checkPolicy } from "../src/agent/vault-policy.ts";
import {
  applySetCookies,
  BROWSER_ROUTE,
  type CookieJar,
  inputValue,
  mentionsSecondFactor,
  personNeeded,
  signIn,
} from "../src/agent/vault-login.ts";
import {
  createVaultProviders,
  type SecretCall,
  type SecretCaller,
  Vault,
  VAULT_TABLES,
  type VaultProvider,
} from "../src/agent/vault.ts";
import type { DiagInput } from "../src/agent/diag.ts";
import { toBase64 } from "../src/lib/vault-key.ts";

/** Turns on every installed provider, as the owner does in Settings → Vault (MIPI-116: all providers start off). */
function enableProviders(vault: Vault): void {
  for (const { id } of vault.installedProviders()) {
    if (id !== "mipi") vault.setProviderEnabled(id, true);
  }
}

const KEY = toBase64(new Uint8Array(32).fill(5));
const BOT = 7;
const HOST = "forum.example.com";
const PASSWORD = "correct-horse-battery";
const SESSION = "sess-9f8e7d6c5b4a3210";
const CSRF = "csrf-1a2b3c4d5e6f7a8b";

const LOGIN = {
  username: "jerome",
  page: `https://${HOST}/login`,
  action: `https://${HOST}/login`,
  usernameField: "user",
  passwordField: "pass",
  csrf: { from: "input", name: "csrf_token", to: "field", as: "csrf_token" },
  sessionCookie: "sid",
} as const;

const POLICY = {
  botAccess: "auto",
  bots: [BOT],
  hosts: [HOST],
  methods: ["GET", "POST"],
  paths: ["/me", "/posts", "/private"],
  login: LOGIN,
};

const caller = (tool = "secret_get"): SecretCaller => ({
  conversationId: BOT,
  botId: BOT,
  tool,
  facts: {
    untrustedRun: false,
    nonOwnerInput: false,
    externalInput: false,
    externalSources: [],
    automated: false,
    privateOrigins: [],
  },
});
const get = (id: string, path = "/me"): SecretCall => ({
  secretId: id,
  intent: "read",
  method: "GET",
  url: `https://${HOST}${path}`,
});

type Seen = {
  method: string;
  path: string;
  cookie: string | null;
  authorization: string | null;
  body: string;
};

/**
 * A forum with a form login: `/login` sets a pre-session cookie and a hidden CSRF input, the POST checks the
 * username, password and token and sets `sid`. `/me` needs `sid` and echoes the session and password back (so the
 * scrubber has something to do). `page` replaces the login page's HTML.
 */
function forum(
  options: {
    page?: string;
    answer?: string;
    sessions?: string[];
    /** The login page also sets an anonymous `sid`, as many frameworks do. */
    anonymousSid?: boolean;
    /** A wrong password is sent back to the login page (302) with a flash cookie, not a 401. */
    failByRedirect?: boolean;
    /** An ended session is answered with a 401, not sent to the login page. */
    endBy401?: boolean;
    /** `/me` rotates the session and echoes the old id. */
    rotate?: boolean;
    /** What `POST /posts` and `GET /private` answer. */
    forbidden?: boolean;
    /** The password the site accepts, and echoes on `/me`. */
    password?: string;
    /** `/me` also sets a short cookie (`theme=dark`) and appends this text to its answer. */
    extra?: string;
  } = {},
) {
  const seen: Seen[] = [];
  const valid = new Set<string>();
  let issued = 0;
  const site = {
    seen,
    /** Ends every session: the next request with one is sent to the login page. */
    signOutAll: () => valid.clear(),
    logins: () => seen.filter(({ method, path }) => method === "POST" && path === "/login").length,
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const body =
        request.method === "POST" ? new TextDecoder().decode(await request.arrayBuffer()) : "";
      const cookie = request.headers.get("Cookie");
      const authorization = request.headers.get("Authorization");
      seen.push({ method: request.method, path: url.pathname, cookie, authorization, body });
      const cookies = new Map(
        (cookie ?? "")
          .split(";")
          .map((part) => part.trim().split("="))
          .filter((pair) => pair.length === 2) as [string, string][],
      );
      if (url.pathname === "/login" && request.method === "GET") {
        const headers = new Headers({ "Content-Type": "text/html" });
        headers.append("Set-Cookie", "pre=pre-session-cookie-1; Path=/; HttpOnly");
        if (options.anonymousSid === true) headers.append("Set-Cookie", "sid=anonymous-visitor-1");
        return new Response(
          options.page ??
            `<form><input type="hidden" name="csrf_token" value="${CSRF}"><input name="user"><input type="password" name="pass"></form>`,
          { headers },
        );
      }
      if (url.pathname === "/login" && request.method === "POST") {
        const form = new URLSearchParams(body);
        if (
          form.get("user") !== "jerome" ||
          form.get("pass") !== (options.password ?? PASSWORD) ||
          form.get("csrf_token") !== CSRF ||
          cookies.get("pre") !== "pre-session-cookie-1"
        ) {
          if (options.failByRedirect === true) {
            const headers = new Headers({ Location: `https://${HOST}/login` });
            headers.append("Set-Cookie", "flash=wrong-password-flash");
            return new Response(null, { status: 302, headers });
          }
          return new Response(options.answer ?? "Wrong username or password", { status: 401 });
        }
        const sid = options.sessions?.[issued] ?? `${SESSION}-${issued}`;
        issued += 1;
        valid.add(sid);
        const headers = new Headers({ Location: "/" });
        headers.append("Set-Cookie", `sid=${sid}; Path=/; HttpOnly; Secure`);
        return new Response(null, { status: 302, headers });
      }
      const sid = cookies.get("sid");
      if (sid === undefined || !valid.has(sid)) {
        if (options.endBy401 === true) return new Response("Signed out", { status: 401 });
        return new Response(null, { status: 302, headers: { Location: `https://${HOST}/login` } });
      }
      if (
        options.forbidden === true &&
        (url.pathname === "/posts" || url.pathname === "/private")
      ) {
        return new Response("Forbidden: not your post", { status: 403 });
      }
      const headers = new Headers({ "Content-Type": "text/plain" });
      headers.append("Set-Cookie", `seen=1-renewed-value; Path=/`);
      if (options.extra !== undefined) headers.append("Set-Cookie", "theme=dark; Path=/");
      if (options.rotate === true) {
        const next = `${sid}-rotated-${issued}`;
        issued += 1;
        valid.delete(sid);
        valid.add(next);
        headers.append("Set-Cookie", `sid=${next}; Path=/`);
        headers.append("X-Old-Session", sid);
        return new Response(`rotated from ${sid} to ${next}`, { headers });
      }
      return new Response(
        `hello jerome, session ${sid}, password ${options.password ?? PASSWORD}${options.extra ?? ""}`,
        { headers },
      );
    },
  };
  return site;
}

function withSql<T>(owner: string, run: (sql: SqlStorage) => Promise<T>): Promise<T> {
  return runInDurableObject(env.AGENT.getByName(owner), async (_instance, state) => {
    for (const table of VAULT_TABLES) state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    return run(state.storage.sql);
  });
}

async function seeded(
  sql: SqlStorage,
  site: ReturnType<typeof forum>,
  overrides: Record<string, unknown> = {},
  options: { diag?: DiagInput[] } = {},
) {
  const vault = new Vault(sql, {
    fetch: site.fetch,
    ...(options.diag === undefined
      ? {}
      : { diag: { emit: (event) => void options.diag!.push(event) } }),
  });
  await vault.open({ current: KEY, previous: undefined });
  // Logins for one site need distinct names (MIPI-116): a later login in the same database gets a number.
  const earlier = vault.listBotSecrets().length;
  const saved = await vault.saveBotSecret({
    category: "site-login",
    name: earlier === 0 ? "Forum" : `Forum ${earlier + 1}`,
    policy: { ...POLICY, ...overrides },
    value: PASSWORD,
  });
  if (!saved.ok) throw new Error(saved.reason);
  return { vault, id: saved.id };
}

describe("a site login's policy", () => {
  const checked = (login: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    checkPolicy({ ...POLICY, ...extra, login: { ...LOGIN, ...login } });

  it("sends the session in Cookie, whatever injection was given", () => {
    const result = checkPolicy({
      ...POLICY,
      inject: { header: "Authorization", template: "Bearer {}" },
    });
    expect(result.ok && result.policy.inject).toEqual({
      header: "Cookie",
      template: "[site login session]",
    });
    expect(result.ok && result.policy.login).toEqual(LOGIN);
    // No injection given at all is fine for a login.
    expect(checkPolicy(POLICY).ok).toBe(true);
  });

  it("is stored so that a build without site logins refuses it, never sends the password as a cookie", () => {
    const stored = checkPolicy(POLICY);
    if (!stored.ok) throw new Error(stored.reason);
    // An older build reads the stored policy and ignores `login` it doesn't know.
    const { login: _, ...asOlderBuildSeesIt } = stored.policy;
    expect(checkPolicy(asOlderBuildSeesIt)).toMatchObject({
      ok: false,
      reason: "inject.template holds {} exactly once, where the value goes",
    });
  });

  it("keeps the login's addresses on the policy's hosts and port, at any path", () => {
    expect(checked({ action: "https://evil.example.net/login" })).toMatchObject({
      ok: false,
      reason: "login: action: evil.example.net is not a host this secret is for",
    });
    expect(checked({ page: `http://${HOST}/login` })).toMatchObject({
      ok: false,
      reason: "login: page: only https is allowed with a secret",
    });
    expect(checked({ action: `https://${HOST}:8443/login` })).toMatchObject({ ok: false });
    // `/login` is outside the paths bots may use, and that's fine for the login itself.
    expect(checked({}).ok).toBe(true);
  });

  it("refuses names that collide or can't be sent", () => {
    expect(checked({ passwordField: "user" })).toMatchObject({
      ok: false,
      reason: "login: usernameField and passwordField differ",
    });
    expect(checked({ fields: { pass: "x" } })).toMatchObject({ ok: false });
    expect(
      checked({ csrf: { from: "cookie", name: "csrftoken", to: "header", as: "Cookie" } }),
    ).toMatchObject({ ok: false, reason: "login: the CSRF token can't go in Cookie" });
    expect(checked({ sessionCookie: "has space" })).toMatchObject({ ok: false });
    expect(checked({ username: "a\nb" })).toMatchObject({ ok: false });
  });

  it("is for exactly one host, and a CSRF rule needs the login page", () => {
    expect(checked({}, { hosts: [HOST, "cdn.example.com"] })).toMatchObject({
      ok: false,
      reason: "login: a site login is for exactly one host",
    });
    const { page: _, ...noPage } = LOGIN;
    expect(checkPolicy({ ...POLICY, login: noPage })).toMatchObject({
      ok: false,
      reason: "login: csrf needs a login page to read the token from",
    });
    const { csrf: __, ...noCsrf } = noPage;
    expect(checkPolicy({ ...POLICY, login: noCsrf }).ok).toBe(true);
  });
});

describe("the login engine's parts", () => {
  it("keeps a cookie jar: set, replaced, removed when emptied or expired", () => {
    const jar: CookieJar = new Map();
    applySetCookies(jar, ["a=1; Path=/", "b=2", "c=3"], 1_000);
    applySetCookies(
      jar,
      ["a=4", "b=; Path=/", "c=3; Max-Age=0", "d=5; Expires=Thu, 01 Jan 1970 00:00:00 GMT"],
      1_000,
    );
    expect([...jar]).toEqual([["a", "4"]]);
  });

  it("reads a hidden input's value, quoted either way, with entities decoded", () => {
    const html = `<input value='x' name='other'><input type=hidden name="csrf_token" value="a&amp;b">`;
    expect(inputValue(html, "csrf_token")).toBe("a&b");
    expect(inputValue(html, "missing")).toBeUndefined();
  });

  it("reads whole attributes: data-name and data-value are never name and value", () => {
    expect(
      inputValue('<input type="hidden" data-name="x" name="csrf_token" value="tok">', "csrf_token"),
    ).toBe("tok");
    expect(
      inputValue('<input name="csrf_token" data-value="stale" value="real">', "csrf_token"),
    ).toBe("real");
    // A quoted value that holds `name=` is not an attribute, and a `>` inside quotes doesn't end the tag.
    expect(
      inputValue(`<input title="a > b name=csrf_token" name='real' value="v">`, "csrf_token"),
    ).toBeUndefined();
    expect(inputValue(`<input title="a > b" name="csrf_token" value="v">`, "csrf_token")).toBe("v");
  });

  it("keeps a cookie whose Max-Age is empty or not a number", () => {
    const jar: CookieJar = new Map();
    applySetCookies(jar, ["a=1; Max-Age=", "b=2; Max-Age=soon", "c=3; Max-Age=-1"], 1_000);
    expect([...jar]).toEqual([
      ["a", "1"],
      ["b", "2"],
    ]);
  });

  it("recognizes a CAPTCHA, a bot challenge and a one-time-code field, and nothing looser", () => {
    const none = new Headers();
    expect(personNeeded('<div class="g-recaptcha">', 200, none)).toMatch(
      /CAPTCHA.*needs a real browser/,
    );
    expect(personNeeded("<title>Just a moment...</title>", 403, none)).toMatch(/bot challenge/);
    // Cloudflare's header alone says it, whatever the body.
    expect(personNeeded("<p>ok</p>", 200, new Headers({ "cf-mitigated": "challenge" }))).toMatch(
      /bot challenge/,
    );
    expect(personNeeded('<input name="otp">', 200, none)).toMatch(/second factor/);
    expect(personNeeded('<input autocomplete="one-time-code" name="c">', 200, none)).toMatch(
      /second factor/,
    );
    // "2fa" inside a colour or an id, and a page that only offers 2FA, aren't a prompt.
    expect(
      personNeeded(
        '<style>a{color:#2fa4e7}</style><a id="x2fa9">Turn on two-factor</a>',
        200,
        none,
      ),
    ).toBeUndefined();
    expect(personNeeded("<form>plain</form>", 200, none)).toBeUndefined();
    // Only the field's own name counts.
    expect(personNeeded('<input data-name="otp" name="search">', 200, none)).toBeUndefined();
    expect(personNeeded('<input data-autocomplete="one-time-code">', 200, none)).toBeUndefined();
    expect(mentionsSecondFactor("color:#2fa4e7")).toBe(false);
    expect(mentionsSecondFactor("Enter your 2FA code")).toBe(true);
  });
});

describe("signIn on its own", () => {
  const options = (send: (request: Request) => Promise<Response>) => ({
    send,
    now: () => 1_000,
    userAgent: "MiPi-test",
    allowed: () => undefined,
  });
  const direct = {
    username: "jerome",
    action: `https://${HOST}/api/login`,
    usernameField: "user",
    passwordField: "pass",
  };

  it("POSTs a login with no login page straight to the form address", async () => {
    const sent: string[] = [];
    const result = await signIn(
      direct,
      PASSWORD,
      options(async (request) => {
        sent.push(`${request.method} ${new URL(request.url).pathname}`);
        return new Response("{}", { headers: { "Set-Cookie": `sid=${SESSION}` } });
      }),
    );
    expect(sent).toEqual(["POST /api/login"]);
    expect(result.kind).toBe("session");
  });

  it("refuses a login page redirect to an address with control characters or dot segments", async () => {
    for (const location of ["/a/.\t./login", "/a/../login"]) {
      const result = await signIn(
        { ...direct, page: `https://${HOST}/start` },
        PASSWORD,
        options(async () => new Response(null, { status: 302, headers: { Location: location } })),
      );
      expect(result).toMatchObject({
        kind: "refused",
        reason: expect.stringMatching(/redirects to a refused address/),
      });
    }
  });

  it("doesn't take a cookie set on the way to another host as a sign-in unless the session cookie is named", async () => {
    const answer = () => {
      const headers = new Headers({ Location: "https://sso.example.net/challenge" });
      headers.append("Set-Cookie", "state=sso-state-1");
      return new Response(null, { status: 302, headers });
    };
    const refused = await signIn(
      direct,
      PASSWORD,
      options(async () => answer()),
    );
    expect(refused).toMatchObject({
      kind: "refused",
      reason: expect.stringMatching(/sso\.example\.net, another host/),
    });
    const named = await signIn(
      { ...direct, sessionCookie: "state" },
      PASSWORD,
      options(async () => answer()),
    );
    expect(named.kind).toBe("session");
  });

  // MIPI-141 review: a redirect to another host goes to a browser only when that host is one MiPi may fetch.
  const OWN = "mipi.example.org";
  const UNSAFE = [
    ["http", "http://sso.example.net/", /only https/],
    ["an IP address", "https://127.0.0.1/login", /IP addresses are refused/],
    ["a local name", "https://sso.internal/login", /local and internal/],
    ["MiPi's own host", `https://${OWN}/login`, /its own address/],
  ] as const;

  it.each(UNSAFE)(
    "refuses a login page redirect to %s without the browser route",
    async (_name, location, reason) => {
      const sent: string[] = [];
      const result = await signIn({ ...direct, page: `https://${HOST}/start` }, PASSWORD, {
        ...options(async (request) => {
          sent.push(`${request.method} ${request.url}`);
          return new Response(null, { status: 302, headers: { Location: location } });
        }),
        ownHosts: [OWN],
      });
      expect(result).toMatchObject({
        kind: "refused",
        needsBrowser: false,
        reason: expect.stringMatching(reason),
      });
      expect(result.kind === "refused" && result.reason).not.toContain(BROWSER_ROUTE);
      expect(sent).toEqual([`GET https://${HOST}/start`]);
    },
  );

  it.each(UNSAFE)(
    "refuses a form that sends the sign-in on to %s without the browser route",
    async (_name, location, reason) => {
      const result = await signIn(direct, PASSWORD, {
        ...options(
          async () => new Response(null, { status: 302, headers: { Location: location } }),
        ),
        ownHosts: [OWN],
      });
      expect(result).toMatchObject({
        kind: "refused",
        needsBrowser: false,
        reason: expect.stringMatching(reason),
      });
      expect(result.kind === "refused" && result.reason).not.toContain(BROWSER_ROUTE);
    },
  );

  it("still routes a safe https redirect to another host to a browser", async () => {
    const result = await signIn({ ...direct, page: `https://${HOST}/start` }, PASSWORD, {
      ...options(
        async () =>
          new Response(null, { status: 302, headers: { Location: "https://sso.example.net/" } }),
      ),
      ownHosts: [OWN],
    });
    expect(result).toMatchObject({ kind: "refused", needsBrowser: true });
    expect(result.kind === "refused" && result.reason).toContain(BROWSER_ROUTE);
  });
});

describe("fetchWithSecret with a site login", () => {
  it("signs in through the form, sends only the session, and scrubs the password and cookies", async () => {
    await withSql("login-flow", async (sql) => {
      const site = forum();
      const { vault, id } = await seeded(sql, site);
      const result = await vault.fetchWithSecret(get(id), caller());
      expect(result).toMatchObject({ kind: "response", status: 200 });
      if (result.kind !== "response") return;
      expect(result.body).toBe(`hello jerome, session [REDACTED:${id}], password [REDACTED:${id}]`);
      expect(result.headers.map(([name]) => name.toLowerCase())).not.toContain("set-cookie");

      const [page, post, me] = site.seen;
      expect(page).toMatchObject({ method: "GET", path: "/login", cookie: null });
      expect(post).toMatchObject({ method: "POST", path: "/login" });
      expect(new URLSearchParams(post!.body).get("csrf_token")).toBe(CSRF);
      expect(me).toMatchObject({ method: "GET", path: "/me" });
      expect(me!.cookie).toContain(`sid=${SESSION}-0`);
      // The password went only in the login form.
      for (const request of site.seen.filter((seen) => seen !== post)) {
        expect(`${request.cookie} ${request.body}`).not.toContain(PASSWORD);
      }
    });
  });

  it("reuses the session, keeps cookies the site renews, and signs in again when signed out", async () => {
    await withSql("login-reuse", async (sql) => {
      const site = forum();
      const { vault, id } = await seeded(sql, site);
      await vault.fetchWithSecret(get(id), caller());
      await vault.fetchWithSecret(get(id, "/posts"), caller());
      expect(site.logins()).toBe(1);
      expect(site.seen.at(-1)!.cookie).toContain("seen=1-renewed-value");

      site.signOutAll();
      const again = await vault.fetchWithSecret(get(id), caller());
      expect(again).toMatchObject({ kind: "response", status: 200 });
      expect(site.logins()).toBe(2);
      expect(site.seen.at(-1)!.cookie).toContain(`sid=${SESSION}-1`);
    });
  });

  it.each([
    { by: "a 401, which ran nothing", endBy401: true, between: ["turned away, 1 sign-ins"] },
    // Some sites do the work first and then redirect.
    { by: "a redirect, which may have", endBy401: false, between: [] },
  ])("tells a watcher when a session ended by $by (MIPI-236)", async ({ endBy401, between }) => {
    await withSql(`login-watch-${endBy401}`, async (sql) => {
      const site = forum({ endBy401 });
      const { vault, id } = await seeded(sql, site);
      const told: string[] = [];
      const watch = {
        sending: async () => void told.push(`sending, ${site.logins()} sign-ins`),
        turnedAway: async () => void told.push(`turned away, ${site.logins()} sign-ins`),
      };
      await vault.fetchWithSecret(get(id), caller(), { watch });
      expect(told.splice(0)).toEqual(["sending, 1 sign-ins"]);
      site.signOutAll();
      await vault.fetchWithSecret(get(id), caller(), { watch });
      expect(told).toEqual(["sending, 1 sign-ins", ...between, "sending, 2 sign-ins"]);
    });
  });

  it("without a named session cookie, takes an error-free answer that set a cookie as signed in", async () => {
    await withSql("login-default-check", async (sql) => {
      const site = forum();
      const { sessionCookie: _, ...withoutCookie } = LOGIN;
      const { vault, id } = await seeded(sql, site, { login: withoutCookie });
      expect(await vault.fetchWithSecret(get(id), caller())).toMatchObject({
        kind: "response",
        status: 200,
      });

      const wrong = await seeded(sql, forum(), { login: withoutCookie });
      await wrong.vault.updateBotSecret(wrong.id, { value: "not-the-password" });
      expect(await wrong.vault.fetchWithSecret(get(wrong.id), caller())).toMatchObject({
        kind: "refused",
        reason: expect.stringMatching(/the site refused the sign-in \(status 401\)/),
      });
    });
  });

  it("scrubs a session value the site rotated during the call", async () => {
    await withSql("login-rotated", async (sql) => {
      const { vault, id } = await seeded(sql, forum({ rotate: true }));
      const result = await vault.fetchWithSecret(get(id), caller());
      expect(result).toMatchObject({ kind: "response", status: 200 });
      if (result.kind !== "response") return;
      expect(result.body).toBe(`rotated from [REDACTED:${id}] to [REDACTED:${id}]`);
      expect(JSON.stringify(result)).not.toContain(SESSION);
    });
  });

  it("doesn't take a cookie from the login page, a failed answer, or a redirect back to the form as a sign-in", async () => {
    await withSql("login-false-success", async (sql) => {
      // The page set an anonymous `sid`; the form refused: still not signed in.
      const anonymous = await seeded(sql, forum({ anonymousSid: true }));
      await anonymous.vault.updateBotSecret(anonymous.id, { value: "not-the-password" });
      expect(await anonymous.vault.fetchWithSecret(get(anonymous.id), caller())).toMatchObject({
        kind: "refused",
        reason: expect.stringMatching(/status 401/),
      });
      // The form succeeds, and sets `sid` itself: signed in.
      const real = await seeded(sql, forum({ anonymousSid: true }));
      expect(await real.vault.fetchWithSecret(get(real.id), caller())).toMatchObject({
        kind: "response",
        status: 200,
      });

      // No session cookie named: a 302 back to the login page with a flash cookie is a failure.
      const { sessionCookie: _, ...withoutCookie } = LOGIN;
      const bounced = await seeded(sql, forum({ failByRedirect: true }), { login: withoutCookie });
      await bounced.vault.updateBotSecret(bounced.id, { value: "not-the-password" });
      expect(await bounced.vault.fetchWithSecret(get(bounced.id), caller())).toEqual({
        kind: "refused",
        reason:
          "couldn't sign in to Forum 3: the site sent the form back to the login page: the username or password may be wrong.",
      });
    });
  });

  it("returns a change's 403 as it is and never sends it twice; a read's 403 signs in once more", async () => {
    await withSql("login-forbidden", async (sql) => {
      const site = forum({ forbidden: true });
      const { vault, id } = await seeded(sql, site);
      const post: SecretCall = {
        secretId: id,
        intent: "change",
        method: "POST",
        url: `https://${HOST}/posts`,
        body: "hi",
      };
      const changed = await vault.fetchWithSecret(post, caller("secret_request"), {
        approved: true,
      });
      expect(changed).toMatchObject({ kind: "response", status: 403 });
      expect(site.seen.filter(({ path }) => path === "/posts")).toHaveLength(1);
      expect(site.logins()).toBe(1);

      const read = await vault.fetchWithSecret(get(id, "/private"), caller());
      expect(read).toMatchObject({ kind: "response", status: 403 });
      expect(site.seen.filter(({ path }) => path === "/private")).toHaveLength(2);
      expect(site.logins()).toBe(2);
    });
  });

  it("returns a 401 right after a fresh sign-in as the site's answer: no second sign-in, no second send", async () => {
    await withSql("login-cold-401", async (sql) => {
      const site = forum();
      const { id } = await seeded(sql, site);
      const unauthorized = new Vault(sql, {
        fetch: async (request) =>
          new URL(request.url).pathname === "/posts"
            ? (site.seen.push({
                method: request.method,
                path: "/posts",
                cookie: null,
                authorization: null,
                body: "",
              }),
              new Response("no", { status: 401 }))
            : site.fetch(request),
      });
      await unauthorized.open({ current: KEY, previous: undefined });
      const post: SecretCall = {
        secretId: id,
        intent: "change",
        method: "POST",
        url: `https://${HOST}/posts`,
        body: "hi",
      };
      expect(
        await unauthorized.fetchWithSecret(post, caller("secret_request"), { approved: true }),
      ).toMatchObject({ kind: "response", status: 401 });
      expect(site.logins()).toBe(1);
      expect(site.seen.filter(({ path }) => path === "/posts")).toHaveLength(1);
    });
  });

  it("ends a site login's session when it is edited, and keeps its kind", async () => {
    await withSql("login-edit", async (sql) => {
      const site = forum();
      const { vault, id } = await seeded(sql, site);
      await vault.fetchWithSecret(get(id), caller());
      const stored = vault.botSecret(id)!;
      expect(vault.updatePolicy(id, stored.policy)).toEqual({ ok: true });
      await vault.fetchWithSecret(get(id), caller());
      expect(site.logins()).toBe(2);

      const { login: _, ...asHeader } = stored.policy;
      expect(
        vault.updatePolicy(id, {
          ...asHeader,
          inject: { header: "Authorization", template: "{}" },
        }),
      ).toEqual({ ok: false, reason: "a login can't become a secret: add a new secret instead" });

      const header = await vault.saveBotSecret({
        category: "token",
        name: "Token",
        value: "header-token-value",
        policy: {
          botAccess: "auto",
          bots: [BOT],
          hosts: [HOST],
          methods: ["GET"],
          inject: { header: "Authorization", template: "Bearer {}" },
        },
      });
      if (!header.ok) throw new Error(header.reason);
      expect(await vault.updateBotSecret(header.id, { policy: POLICY })).toMatchObject({
        ok: false,
        reason: "a secret can't become a login: add a new login instead",
      });
    });
  });

  it("signs in again when the password a provider resolves changes", async () => {
    await withSql("login-provider-rotate", async (sql) => {
      const site = forum();
      let password = PASSWORD;
      const store: VaultProvider = {
        provider: "store",
        label: "Store",
        resolve: async () => password,
      };
      const vault = new Vault(sql, {
        fetch: site.fetch,
        providers: createVaultProviders([
          {
            owner: "store",
            registration: { provider: "store", label: "Store", create: () => store },
          },
        ]),
      });
      await vault.open({ current: KEY, previous: undefined });
      enableProviders(vault);
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: "ref-uuid",
        provider: "store",
      });
      if (!saved.ok) throw new Error(saved.reason);
      await vault.fetchWithSecret(get(saved.id), caller());
      await vault.fetchWithSecret(get(saved.id), caller());
      expect(site.logins()).toBe(1);
      password = "rotated-in-the-store";
      await vault.fetchWithSecret(get(saved.id), caller());
      expect(site.logins()).toBe(2);
    });
  });

  it("signs in again after the password changes", async () => {
    await withSql("login-rotate", async (sql) => {
      const site = forum();
      const { vault, id } = await seeded(sql, site);
      await vault.fetchWithSecret(get(id), caller());
      const updated = await vault.updateBotSecret(id, { value: PASSWORD });
      expect(updated.ok).toBe(true);
      await vault.fetchWithSecret(get(id), caller());
      expect(site.logins()).toBe(2);
    });
  });

  it("refuses a wrong password, a CAPTCHA and a missing CSRF token with the reason, never a value", async () => {
    await withSql("login-refusals", async (sql) => {
      const diag: DiagInput[] = [];
      const { vault, id } = await seeded(sql, forum(), {}, { diag });
      const wrong = await vault.updateBotSecret(id, { value: "not-the-password" });
      expect(wrong.ok).toBe(true);
      expect(await vault.fetchWithSecret(get(id), caller())).toEqual({
        kind: "refused",
        reason:
          "couldn't sign in to Forum: the site refused the sign-in (status 401): check the username and password, or the form's field names.",
      });
      expect(diag.some((event) => event.kind === "vault.login_failed")).toBe(true);
      expect(JSON.stringify(diag)).not.toContain("not-the-password");

      const captcha = await seeded(
        sql,
        forum({ page: '<form><div class="g-recaptcha" data-sitekey="x"></div></form>' }),
      );
      const refused = await captcha.vault.fetchWithSecret(get(captcha.id), caller());
      expect(refused).toMatchObject({ kind: "refused" });
      expect(refused.kind === "refused" && refused.reason).toBe(
        `couldn't sign in to Forum 2: the site asks for a CAPTCHA; ${BROWSER_ROUTE}`,
      );
      // It points at the browser sign-in, not at a browser that doesn't exist (MIPI-118 PR 3d).
      expect(BROWSER_ROUTE).toContain("browser_sign_in");
      expect(BROWSER_ROUTE).not.toContain("has no browser turned on");

      const noToken = await seeded(
        sql,
        forum({ page: '<form><input type="password" name="pass"></form>' }),
      );
      expect(await noToken.vault.fetchWithSecret(get(noToken.id), caller())).toEqual({
        kind: "refused",
        reason:
          'couldn\'t sign in to Forum 3: the login page has no "csrf_token" input for the CSRF token',
      });
    });
  });

  it("refuses a sign-in that gets no answer within the deadline", async () => {
    await withSql("login-timeout", async (sql) => {
      const vault = new Vault(sql, {
        timeoutMs: 50,
        fetch: (request) =>
          new Promise((_, reject) =>
            request.signal.addEventListener("abort", () => reject(request.signal.reason)),
          ),
      });
      await vault.open({ current: KEY, previous: undefined });
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: PASSWORD,
      });
      if (!saved.ok) throw new Error(saved.reason);
      expect(await vault.fetchWithSecret(get(saved.id), caller())).toEqual({
        kind: "refused",
        reason: "couldn't sign in to Forum: no answer within 0 seconds",
      });
    });
  });

  it("stops when the site signs MiPi out right after signing in", async () => {
    await withSql("login-loop", async (sql) => {
      const site = forum();
      const { vault, id } = await seeded(sql, site);
      const signingOut = new Vault(sql, {
        fetch: async (request) => {
          const response = await site.fetch(request);
          if (new URL(request.url).pathname === "/me") site.signOutAll();
          return new URL(request.url).pathname === "/me"
            ? new Response(null, { status: 302, headers: { Location: "/login" } })
            : response;
        },
      });
      await signingOut.open({ current: KEY, previous: undefined });
      expect(await signingOut.fetchWithSecret(get(id), caller())).toEqual({
        kind: "failed",
        reason: "Forum's site signed MiPi out right after it signed in",
      });
      // A cold start signed in once, and the redirect right after it isn't retried.
      expect(site.logins()).toBe(1);
      void vault;
    });
  });

  it("still asks before a change, and signs in only once approved", async () => {
    await withSql("login-ask", async (sql) => {
      const site = forum();
      const { vault, id } = await seeded(sql, site);
      const post: SecretCall = {
        secretId: id,
        intent: "change",
        method: "POST",
        url: `https://${HOST}/posts`,
        body: "hi",
      };
      expect(await vault.fetchWithSecret(post, caller("secret_request"))).toMatchObject({
        kind: "ask",
      });
      expect(site.seen).toEqual([]);
    });
  });
});

describe("a provider's value MiPi can't scrub", () => {
  it("names the rule it broke, never the value", async () => {
    await withSql("login-provider-rule", async (sql) => {
      const multiline: VaultProvider = {
        provider: "store",
        label: "Store",
        resolve: async () => "line-one-value\nline-two-value",
      };
      const vault = new Vault(sql, {
        providers: createVaultProviders([
          {
            owner: "store",
            registration: { provider: "store", label: "Store", create: () => multiline },
          },
        ]),
        fetch: async () => new Response("ok"),
      });
      await vault.open({ current: KEY, previous: undefined });
      enableProviders(vault);
      const saved = await vault.saveBotSecret({
        category: "token",
        name: "Multi",
        policy: {
          botAccess: "auto",
          bots: [BOT],
          hosts: [HOST],
          methods: ["GET"],
          inject: { header: "Authorization", template: "Bearer {}" },
        },
        value: "ref",
        provider: "store",
      });
      if (!saved.ok) throw new Error(saved.reason);
      const result = await vault.fetchWithSecret(get(saved.id), caller());
      expect(result).toEqual({
        kind: "refused",
        reason:
          "Store returned a value MiPi can't use for Multi: a secret can't contain line breaks or NUL",
      });
      expect(JSON.stringify(result)).not.toContain("line-one");
    });
  });
});

describe("a short site-login password (MIPI-109)", () => {
  const SHORT = "pw4!";
  const HEADER_POLICY = {
    botAccess: "auto",
    bots: [BOT],
    hosts: [HOST],
    methods: ["GET"],
    inject: { header: "Authorization", template: "Bearer {}" },
  };

  /** A provider that answers whatever `value` holds now. */
  function storeVault(sql: SqlStorage, site: ReturnType<typeof forum>, value: { now: string }) {
    const store: VaultProvider = {
      provider: "store",
      label: "Store",
      resolve: async () => value.now,
    };
    return new Vault(sql, {
      providers: createVaultProviders([
        {
          owner: "store",
          registration: { provider: "store", label: "Store", create: () => store },
        },
      ]),
      fetch: site.fetch,
    });
  }

  it("saves, signs in, and scrubs it where it stands alone", async () => {
    await withSql("login-short-builtin", async (sql) => {
      const site = forum({ password: SHORT });
      const vault = new Vault(sql, { fetch: site.fetch });
      await vault.open({ current: KEY, previous: undefined });
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: SHORT,
      });
      if (!saved.ok) throw new Error(saved.reason);
      const result = await vault.fetchWithSecret(get(saved.id), caller());
      expect(result.kind).toBe("response");
      expect(site.logins()).toBe(1);
      const text = JSON.stringify(result);
      expect(text).toContain(`password [REDACTED:${saved.id}]`);
      expect(text).not.toContain(SHORT);
    });
  });

  it("keeps a short cookie and the password inside a longer word unredacted", async () => {
    await withSql("login-short-cookie", async (sql) => {
      const site = forum({ password: SHORT, extra: ` theme dark, word x${SHORT}y` });
      const { vault, id } = await seeded(sql, site);
      expect(await vault.updateBotSecret(id, { value: SHORT })).toMatchObject({ ok: true });
      // The first call signs in and sets the cookie; the second sends it back and echoes it again.
      await vault.fetchWithSecret(get(id), caller());
      const text = JSON.stringify(await vault.fetchWithSecret(get(id), caller()));
      expect(text).toContain(`password [REDACTED:${id}]`);
      expect(text).toContain("theme dark");
      expect(text).toContain(`word x${SHORT}y`);
    });
  });

  it("is refused for a header secret, and an empty value is refused for both, naming the rule only", async () => {
    await withSql("login-short-refusals", async (sql) => {
      const vault = new Vault(sql, { fetch: forum().fetch });
      await vault.open({ current: KEY, previous: undefined });
      const save = (policy: Record<string, unknown>, value: string) =>
        vault.saveBotSecret({ category: "token", name: "X", policy, value });
      const short = await save(HEADER_POLICY, SHORT);
      expect(short).toEqual({
        ok: false,
        kind: "invalid",
        reason: "the value is shorter than 8 characters",
      });
      for (const policy of [HEADER_POLICY, POLICY]) {
        expect(await save(policy, "")).toEqual({
          ok: false,
          kind: "invalid",
          reason: "the value is empty",
        });
        expect(await save(policy, "password\nnext")).toMatchObject({
          ok: false,
          reason: "a secret can't contain line breaks or NUL",
        });
      }
      expect(JSON.stringify(short)).not.toContain(SHORT);
      expect(JSON.stringify(short)).not.toContain(String(SHORT.length));
    });
  });

  it("is used when a provider resolves it for a site login, refused for a header secret", async () => {
    await withSql("login-short-provider", async (sql) => {
      const site = forum({ password: SHORT });
      const value = { now: SHORT };
      const vault = storeVault(sql, site, value);
      await vault.open({ current: KEY, previous: undefined });
      enableProviders(vault);
      const login = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: POLICY,
        value: "ref",
        provider: "store",
      });
      const header = await vault.saveBotSecret({
        category: "token",
        name: "Token",
        policy: HEADER_POLICY,
        value: "ref",
        provider: "store",
      });
      if (!login.ok || !header.ok) throw new Error("not saved");
      expect((await vault.fetchWithSecret(get(login.id), caller())).kind).toBe("response");
      expect(site.logins()).toBe(1);
      const refused = await vault.fetchWithSecret(get(header.id), caller());
      expect(refused).toEqual({
        kind: "refused",
        reason:
          "Store returned a value MiPi can't use for Token: the value is shorter than 8 characters. Token sends its value in a header, so it must be a whole token or cookie. If it holds a password, the owner can add it in Vault as a Login instead",
      });
      expect(JSON.stringify(refused)).not.toContain(SHORT);
      value.now = "";
      expect(await vault.fetchWithSecret(get(login.id), caller())).toEqual({
        kind: "refused",
        reason: "Store returned a value MiPi can't use for Forum: the value is empty",
      });
    });
  });

  it("can be rotated in alone on a site login, never on a header secret", async () => {
    await withSql("login-short-rotate", async (sql) => {
      const site = forum({ password: SHORT });
      const { vault, id } = await seeded(sql, site);
      expect(await vault.updateBotSecret(id, { value: SHORT })).toMatchObject({ ok: true });
      expect((await vault.fetchWithSecret(get(id), caller())).kind).toBe("response");
      // A new policy and a short value together, still a login.
      expect(
        await vault.updateBotSecret(id, { policy: { ...POLICY, paths: ["/me"] }, value: "pw5" }),
      ).toMatchObject({ ok: true });
      const header = await vault.saveBotSecret({
        category: "token",
        name: "Token",
        policy: HEADER_POLICY,
        value: "long-enough-token",
      });
      if (!header.ok) throw new Error(header.reason);
      expect(await vault.updateBotSecret(header.id, { value: SHORT })).toEqual({
        ok: false,
        kind: "invalid",
        reason: "the value is shorter than 8 characters",
      });
    });
  });
});

describe("two logins for one site (MIPI-116)", () => {
  it("need different names, checked when a name or a site changes, and an older duplicate stays editable", async () => {
    await withSql("login-names", async (sql) => {
      const { vault, id: first } = await seeded(sql, forum());
      const second = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum (work)",
        policy: POLICY,
        value: PASSWORD,
      });
      if (!second.ok) throw new Error(second.reason);
      const clash = expect.stringMatching(/^another login for .* is already named "forum"/);
      expect(await vault.updateBotSecret(second.id, { name: "forum" })).toMatchObject({
        ok: false,
        reason: clash,
      });
      // A login for another site may share the name.
      const other = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum",
        policy: {
          ...POLICY,
          hosts: ["other.example.com"],
          login: {
            ...LOGIN,
            page: "https://other.example.com/login",
            action: "https://other.example.com/login",
          },
        },
        value: PASSWORD,
      });
      expect(other).toMatchObject({ ok: true });
      // A duplicate written before this rule: edits that keep its name and site still save.
      sql.exec("UPDATE app_vault_items SET name = 'Forum' WHERE id = ?", second.id);
      expect(await vault.updateBotSecret(second.id, { hint: "old duplicate" })).toMatchObject({
        ok: true,
      });
      expect(vault.updatePolicy(second.id, { ...POLICY, botAccess: "none" })).toEqual({ ok: true });
      expect(vault.botSecret(first)?.name).toBe("Forum");
    });
  });

  it("count a site's variants as one site, and an older duplicate always asks (MIPI-116 review)", async () => {
    await withSql("login-names-variants", async (sql) => {
      const { vault, id: first } = await seeded(sql, forum());
      const variant = (site: string, name: string) =>
        vault.saveBotSecret({
          category: "site-login",
          name,
          policy: {
            ...POLICY,
            hosts: [site],
            login: { ...LOGIN, page: `https://${site}/login`, action: `https://${site}/login` },
          },
          value: PASSWORD,
        });
      const clash = expect.stringMatching(/is already named "Forum"/);
      // www. and a subdomain are the same site as the bare host; a sibling isn't.
      expect(await variant(`www.${HOST}`, "Forum")).toMatchObject({ ok: false, reason: clash });
      expect(await variant(`old.${HOST}`, "Forum")).toMatchObject({ ok: false, reason: clash });
      expect(await variant("example.com", "Forum")).toMatchObject({ ok: false, reason: clash });
      expect(await variant("other.example.com", "Forum")).toMatchObject({ ok: true });
      const second = await variant(`www.${HOST}`, "Forum (work)");
      if (!second.ok) throw new Error(second.reason);
      expect(vault.loginNameShared(first)).toBe(false);
      // A duplicate written before the rule: both are marked, and an "auto" login asks instead of signing in.
      sql.exec("UPDATE app_vault_items SET name = 'forum' WHERE id = ?", second.id);
      expect(vault.loginNameShared(first)).toBe(true);
      expect(vault.loginNameShared(second.id)).toBe(true);
      expect(await vault.fetchWithSecret(get(first), caller())).toMatchObject({ kind: "ask" });
    });
  });

  it("never remember a site for an older duplicate, whose every use asks (MIPI-116 review)", async () => {
    await withSql("login-names-remember", async (sql) => {
      const { vault, id: first } = await seeded(sql, forum(), { botAccess: "first-use" });
      const second = await vault.saveBotSecret({
        category: "site-login",
        name: "Forum (work)",
        policy: { ...POLICY, botAccess: "first-use" },
        value: PASSWORD,
      });
      if (!second.ok) throw new Error(second.reason);
      sql.exec("UPDATE app_vault_items SET name = 'Forum' WHERE id = ?", second.id);
      // The owner approves a clean read and it works, but the site isn't remembered: the next read asks again.
      expect(await vault.fetchWithSecret(get(first), caller(), { approved: true })).toMatchObject({
        kind: "response",
        status: 200,
      });
      expect(vault.botSecret(first)?.policy.approvedHosts ?? []).toEqual([]);
      expect(await vault.fetchWithSecret(get(first), caller())).toMatchObject({ kind: "ask" });
    });
  });
});

describe("a Login stays a Login and a Secret a Secret (MIPI-116)", () => {
  const HEADER_POLICY = {
    botAccess: "auto",
    bots: [BOT],
    hosts: [HOST],
    methods: ["GET"],
    paths: ["/me"],
    inject: { header: "Authorization", template: "Bearer {}" },
  };
  const TOKEN = "header-token-value";

  it("refuses a kind change with or without a new value, in updatePolicy, and keeps both rows as they were", async () => {
    await withSql("kind-locked", async (sql) => {
      const site = forum();
      const { vault, id: login } = await seeded(sql, site);
      const header = await vault.saveBotSecret({
        category: "token",
        name: "Token",
        policy: HEADER_POLICY,
        value: TOKEN,
      });
      if (!header.ok) throw new Error(header.reason);
      const toSecret = "a login can't become a secret: add a new secret instead";
      const toLogin = "a secret can't become a login: add a new login instead";

      expect(await vault.updateBotSecret(login, { policy: HEADER_POLICY })).toEqual({
        ok: false,
        kind: "invalid",
        reason: toSecret,
      });
      expect(
        await vault.updateBotSecret(login, {
          category: "token",
          policy: HEADER_POLICY,
          value: TOKEN,
        }),
      ).toEqual({ ok: false, kind: "invalid", reason: toSecret });
      expect(await vault.updateBotSecret(header.id, { policy: POLICY })).toEqual({
        ok: false,
        kind: "invalid",
        reason: toLogin,
      });
      expect(
        await vault.updateBotSecret(header.id, {
          category: "site-login",
          policy: POLICY,
          value: PASSWORD,
        }),
      ).toEqual({ ok: false, kind: "invalid", reason: toLogin });
      expect(vault.updatePolicy(login, HEADER_POLICY)).toEqual({ ok: false, reason: toSecret });
      expect(vault.updatePolicy(header.id, POLICY)).toEqual({ ok: false, reason: toLogin });

      expect(vault.botSecret(header.id)?.policy.login).toBeUndefined();
      expect(vault.botSecret(login)?.policy.login).toBeDefined();
      // The login still signs in with its password; nothing crossed.
      expect((await vault.fetchWithSecret(get(login), caller())).kind).toBe("response");
      expect(site.logins()).toBe(1);
    });
  });
});

describe("ask on first use (MIPI-116)", () => {
  const untrusted = (): SecretCaller => ({
    ...caller(),
    facts: {
      untrustedRun: true,
      nonOwnerInput: false,
      externalInput: false,
      externalSources: [],
      automated: false,
      privateOrigins: [],
    },
  });

  it("asks before the first read on the login's site, remembers the approval, and still asks for changes and untrusted runs", async () => {
    await withSql("first-use-login", async (sql) => {
      const site = forum();
      const { vault, id } = await seeded(sql, site, { botAccess: "first-use" });
      expect(await vault.fetchWithSecret(get(id), caller())).toMatchObject({
        kind: "ask",
        host: HOST,
      });
      expect(site.logins()).toBe(0);
      expect(vault.botSecret(id)?.policy.approvedHosts).toBeUndefined();

      expect((await vault.fetchWithSecret(get(id), caller(), { approved: true })).kind).toBe(
        "response",
      );
      expect(vault.botSecret(id)?.policy.approvedHosts).toEqual([HOST]);
      // Approved: a clean owner read goes without asking.
      expect((await vault.fetchWithSecret(get(id), caller())).kind).toBe("response");
      // An untrusted run, and every change, still ask.
      expect((await vault.fetchWithSecret(get(id), untrusted())).kind).toBe("ask");
      expect(
        (
          await vault.fetchWithSecret(
            { ...get(id, "/posts"), intent: "change", method: "POST", body: "x" },
            caller("secret_request"),
          )
        ).kind,
      ).toBe("ask");
      const decisions = (vault.readSecretAudit(id) ?? []).map(({ decision }) => decision);
      expect(decisions.sort()).toEqual(["allowed", "approved"]);
    });
  });

  it("never takes approvals from an edit: a saved or edited policy may only drop them", async () => {
    await withSql("first-use-edit", async (sql) => {
      const site = forum();
      const { vault, id } = await seeded(sql, site, {
        botAccess: "first-use",
        approvedHosts: [HOST],
      });
      // Saving can't approve a host by itself.
      expect(vault.botSecret(id)?.policy.approvedHosts).toBeUndefined();
      expect(
        await vault.updateBotSecret(id, {
          policy: { ...POLICY, botAccess: "first-use", approvedHosts: [HOST] },
        }),
      ).toMatchObject({ ok: true });
      expect(vault.botSecret(id)?.policy.approvedHosts).toBeUndefined();

      await vault.fetchWithSecret(get(id), caller(), { approved: true });
      expect(vault.botSecret(id)?.policy.approvedHosts).toEqual([HOST]);
      // An edit that doesn't mention approvals keeps them; one that leaves the host out forgets it.
      await vault.updateBotSecret(id, { policy: { ...POLICY, botAccess: "first-use" } });
      expect(vault.botSecret(id)?.policy.approvedHosts).toEqual([HOST]);
      await vault.updateBotSecret(id, {
        policy: { ...POLICY, botAccess: "first-use", approvedHosts: [] },
      });
      expect(vault.botSecret(id)?.policy.approvedHosts).toBeUndefined();
      expect((await vault.fetchWithSecret(get(id), caller())).kind).toBe("ask");
    });
  });

  it("keeps Ask every time asking after an approval, and records nothing", async () => {
    await withSql("first-use-every-time", async (sql) => {
      const site = forum();
      const { vault, id } = await seeded(sql, site, { botAccess: "approve" });
      await vault.fetchWithSecret(get(id), caller(), { approved: true });
      expect(vault.botSecret(id)?.policy.approvedHosts).toBeUndefined();
      expect((await vault.fetchWithSecret(get(id), caller())).kind).toBe("ask");
    });
  });
});

describe("a login card's cover (MIPI-117 review)", () => {
  it("ends when a relay or bot message, or a reminder, joins the run after the card", async () => {
    await withSql("card-cover-joined", async (sql) => {
      const { vault, id } = await seeded(sql, forum(), { botAccess: "first-use" });
      vault.putCardGrant({
        coversFirstRead: true,
        coversSignIn: true,
        secretId: id,
        conversationId: BOT,
        botId: BOT,
        host: HOST,
        run: { runFirst: 1, sinceEntry: null },
      });
      const card = { sameRun: true, cleanSinceCard: true };
      for (const joined of [{ nonOwnerInput: true }, { automated: true, privateOrigins: [] }]) {
        const facts = {
          untrustedRun: false,
          nonOwnerInput: false,
          externalInput: false,
          externalSources: [],
          automated: false,
          privateOrigins: [],
          ...joined,
        };
        expect(await vault.fetchWithSecret(get(id), { ...caller(), card, facts })).toMatchObject({
          kind: "ask",
        });
      }
      // Nothing joined: the card covers the first read.
      expect(await vault.fetchWithSecret(get(id), { ...caller(), card })).not.toMatchObject({
        kind: "ask",
      });
    });
  });
});
