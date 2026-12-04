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
  type CookieJar,
  inputValue,
  personNeeded,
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
  paths: ["/me", "/posts"],
  login: LOGIN,
};

const caller = (tool = "secret_get"): SecretCaller => ({
  conversationId: BOT,
  botId: BOT,
  tool,
  facts: { untrustedRun: false, nonOwnerInput: false, automated: false },
});
const get = (id: string, path = "/me"): SecretCall => ({
  secretId: id,
  intent: "read",
  method: "GET",
  url: `https://${HOST}${path}`,
});

type Seen = { method: string; path: string; cookie: string | null; body: string };

/**
 * A forum with a form login: `/login` sets a pre-session cookie and a hidden CSRF input, the POST checks the
 * username, password and token and sets `sid`. `/me` needs `sid` and echoes the session and password back (so the
 * scrubber has something to do). `page` replaces the login page's HTML.
 */
function forum(options: { page?: string; answer?: string; sessions?: string[] } = {}) {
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
      seen.push({ method: request.method, path: url.pathname, cookie, body });
      const cookies = new Map(
        (cookie ?? "")
          .split(";")
          .map((part) => part.trim().split("="))
          .filter((pair) => pair.length === 2) as [string, string][],
      );
      if (url.pathname === "/login" && request.method === "GET") {
        const headers = new Headers({ "Content-Type": "text/html" });
        headers.append("Set-Cookie", "pre=pre-session-cookie-1; Path=/; HttpOnly");
        return new Response(
          options.page ??
            `<form><input type="hidden" name="csrf_token" value="${CSRF}"><input name="user"></form>`,
          { headers },
        );
      }
      if (url.pathname === "/login" && request.method === "POST") {
        const form = new URLSearchParams(body);
        if (
          form.get("user") !== "jerome" ||
          form.get("pass") !== PASSWORD ||
          form.get("csrf_token") !== CSRF ||
          cookies.get("pre") !== "pre-session-cookie-1"
        ) {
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
        return new Response(null, { status: 302, headers: { Location: `https://${HOST}/login` } });
      }
      const headers = new Headers({ "Content-Type": "text/plain" });
      headers.append("Set-Cookie", `seen=1-renewed-value; Path=/`);
      return new Response(`hello jerome, session ${sid}, password ${PASSWORD}`, { headers });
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
  const saved = await vault.saveBotSecret({
    category: "site-login",
    name: "Forum",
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

  it("recognizes a CAPTCHA, a bot challenge and a second factor", () => {
    expect(personNeeded('<div class="g-recaptcha">', 200)).toMatch(/CAPTCHA.*Vault 9/);
    expect(personNeeded("<title>Just a moment...</title>", 403)).toMatch(/bot challenge/);
    expect(personNeeded('<input name="otp">', 200)).toMatch(/second factor/);
    expect(personNeeded("<form>plain</form>", 200)).toBeUndefined();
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
          "couldn't sign in to Forum: the site refused the sign-in (status 401): check the username and password, or the form's field names",
      });
      expect(diag.some((event) => event.kind === "vault.login_failed")).toBe(true);
      expect(JSON.stringify(diag)).not.toContain("not-the-password");

      const captcha = await seeded(
        sql,
        forum({ page: '<form><div class="g-recaptcha" data-sitekey="x"></div></form>' }),
      );
      const refused = await captcha.vault.fetchWithSecret(get(captcha.id), caller());
      expect(refused).toMatchObject({ kind: "refused" });
      expect(refused.kind === "refused" && refused.reason).toMatch(
        /^couldn't sign in to Forum: the site asks for a CAPTCHA; this site needs the browser route \(Vault 9\)$/,
      );

      const noToken = await seeded(sql, forum({ page: "<form></form>" }));
      expect(await noToken.vault.fetchWithSecret(get(noToken.id), caller())).toEqual({
        kind: "refused",
        reason:
          'couldn\'t sign in to Forum: the login page has no "csrf_token" input for the CSRF token',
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
      expect(site.logins()).toBe(2);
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
          "Store returned a value MiPi can't scrub safely: a secret can't contain line breaks or NUL",
      });
      expect(JSON.stringify(result)).not.toContain("line-one");
    });
  });
});
