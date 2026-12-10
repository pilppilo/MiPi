/**
 * Browser sign-in, before the spike (MIPI-141, MIPI-118 Slice 1): the browser-only login, the GET form probe, site
 * sign-in memory, and the browser sessions with their monthly meter. No browser backend exists yet, so every browser
 * sign-in still refuses with `BROWSER_ROUTE`. The vault runs on a real Durable Object's SQLite; sites are faked.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { checkPolicy } from "../src/agent/vault-policy.ts";
import { BROWSER_ROUTE, hasPasswordForm } from "../src/agent/vault-login.ts";
import { type SecretCaller, Vault, VAULT_TABLES } from "../src/agent/vault.ts";
import { SITE_SIGNIN_TABLE, SiteSignIns, providerHostOf } from "../src/agent/site-signin.ts";
import {
  BROWSER_METER_TABLE,
  BROWSER_SESSIONS_TABLE,
  BrowserSessions,
  utcMonth,
} from "../src/agent/browser-sessions.ts";
import { isUnexportedTable } from "../src/agent/maintenance.ts";
import { toBase64 } from "../src/lib/vault-key.ts";

const KEY = toBase64(new Uint8Array(32).fill(7));
const BOT = 7;
const HOST = "app.example.com";

const BROWSER_POLICY = {
  botAccess: "approve",
  bots: [BOT],
  hosts: [HOST],
  methods: ["GET"],
  login: { mode: "browser", username: "jerome@example.com" },
};

const FORM_LOGIN = {
  username: "jerome",
  page: `https://${HOST}/login`,
  action: `https://${HOST}/login`,
  usernameField: "user",
  passwordField: "pass",
};

const caller: SecretCaller = {
  conversationId: BOT,
  botId: BOT,
  tool: "secret_get",
  facts: { untrustedRun: false, nonOwnerInput: false, automated: false, privateOrigins: [] },
};

const TABLES = [...VAULT_TABLES, SITE_SIGNIN_TABLE, BROWSER_SESSIONS_TABLE, BROWSER_METER_TABLE];

function withSql<T>(owner: string, run: (sql: SqlStorage) => Promise<T>): Promise<T> {
  return runInDurableObject(env.AGENT.getByName(owner), async (_instance, state) => {
    for (const table of TABLES) state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    return run(state.storage.sql);
  });
}

async function opened(sql: SqlStorage, fetch: (request: Request) => Promise<Response>) {
  const vault = new Vault(sql, { fetch });
  await vault.open({ current: KEY, previous: undefined });
  return vault;
}

/** A site whose login page is `page` (status `status`); counts every request by method and path. */
function site(page: string, init: ResponseInit = {}, read = () => new Response("hello")) {
  const seen: string[] = [];
  return {
    seen,
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/login" && request.method === "GET") {
        return new Response(page, init);
      }
      if (url.pathname === "/login" && request.method === "POST") {
        return new Response(null, {
          status: 302,
          headers: { Location: "/", "Set-Cookie": "sid=session-value-123456; Path=/" },
        });
      }
      return read();
    },
  };
}

describe("a browser-only login's policy", () => {
  it("is accepted with no password, form action or field names, and keeps its mode", () => {
    const checked = checkPolicy(BROWSER_POLICY);
    expect(checked).toMatchObject({
      ok: true,
      policy: {
        login: { mode: "browser", username: "jerome@example.com" },
        inject: { header: "Cookie", template: "[site login session]" },
      },
    });
    const withPage = checkPolicy({
      ...BROWSER_POLICY,
      login: { mode: "browser", page: `https://${HOST}/signin`, sessionCookie: "sid" },
    });
    expect(withPage.ok && withPage.policy.login).toEqual({
      mode: "browser",
      page: `https://${HOST}/signin`,
      sessionCookie: "sid",
    });
  });

  it("refuses any part of a form, a page off its host, and an unknown mode", () => {
    for (const part of [
      { action: `https://${HOST}/login` },
      { usernameField: "user" },
      { passwordField: "pass" },
      { fields: { a: "b" } },
      { csrf: { from: "cookie", name: "c", to: "header", as: "X-C" } },
    ]) {
      const checked = checkPolicy({
        ...BROWSER_POLICY,
        login: { mode: "browser", ...part },
      });
      expect(checked.ok).toBe(false);
      expect(!checked.ok && checked.reason).toMatch(/a browser login has no/);
    }
    expect(
      checkPolicy({
        ...BROWSER_POLICY,
        login: { mode: "browser", page: "https://evil.example.net/" },
      }).ok,
    ).toBe(false);
    expect(checkPolicy({ ...BROWSER_POLICY, login: { mode: "magic" } })).toMatchObject({
      ok: false,
      reason: 'login: mode is "form" or "browser"',
    });
  });

  it("stores a form login without a mode, as before, so older builds read it the same", () => {
    const checked = checkPolicy({ ...BROWSER_POLICY, login: FORM_LOGIN });
    expect(checked.ok && checked.policy.login).toEqual(FORM_LOGIN);
    const explicit = checkPolicy({ ...BROWSER_POLICY, login: { ...FORM_LOGIN, mode: "form" } });
    expect(explicit.ok && explicit.policy.login).toEqual(FORM_LOGIN);
  });
});

describe("a browser-only login in the vault", () => {
  it("saves with an empty value only, as MiPi's own, and needs no username", () =>
    withSql("browser-login-save", async (sql) => {
      const vault = await opened(sql, async () => new Response("never"));
      const base = { category: "site-login", name: "App" };
      expect(
        await vault.saveBotSecret({ ...base, policy: BROWSER_POLICY, value: "a-password" }),
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/has no password/) });
      expect(
        await vault.saveBotSecret({
          ...base,
          policy: BROWSER_POLICY,
          provider: "bitwarden",
          value: "",
        }),
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/has no provider item/) });
      const unlabelled = await vault.saveBotSecret({
        ...base,
        policy: { ...BROWSER_POLICY, login: { mode: "browser" } },
        value: "",
      });
      expect(unlabelled.ok).toBe(true);
      const listed = vault.listBotSecrets();
      expect(listed).toHaveLength(1);
      expect(listed[0]!.policy.login).toEqual({ mode: "browser" });
    }));

  it("refuses a use before asking or decrypting, with the browser route, and audits it", () =>
    withSql("browser-login-use", async (sql) => {
      const target = site("<form></form>");
      const vault = await opened(sql, target.fetch);
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "App",
        policy: BROWSER_POLICY,
        value: "",
      });
      if (!saved.ok) throw new Error(saved.reason);
      const result = await vault.fetchWithSecret(
        { secretId: saved.id, intent: "read", method: "GET", url: `https://${HOST}/me` },
        caller,
      );
      // "approve" would ask for every use: the refusal comes first, so the owner never approves what can't happen.
      expect(result).toEqual({ kind: "refused", reason: `App: ${BROWSER_ROUTE}` });
      for (const [override, reason] of [
        [{ method: "DELETE" }, /method|DELETE/i],
        [{ url: "https://elsewhere.example.com/" }, /not a host/],
        [{ headers: { Cookie: "other=value" } }, /cookie/i],
      ] as const) {
        expect(
          await vault.fetchWithSecret(
            {
              secretId: saved.id,
              intent: "read",
              method: "GET",
              url: `https://${HOST}/me`,
              ...override,
            },
            caller,
          ),
        ).toMatchObject({ kind: "refused", reason: expect.stringMatching(reason) });
      }
      expect(target.seen).toEqual([]);
      expect(
        vault.readAudit().find(({ reason }) => reason === `App: ${BROWSER_ROUTE}`),
      ).toMatchObject({
        secretId: saved.id,
        decision: "refused",
        reason: `App: ${BROWSER_ROUTE}`,
      });
    }));

  it("never turns into a form login, or a form login into one, in an edit", () =>
    withSql("browser-login-kind", async (sql) => {
      const vault = await opened(sql, async () => new Response("never"));
      const browser = await vault.saveBotSecret({
        category: "site-login",
        name: "App",
        policy: BROWSER_POLICY,
        value: "",
      });
      const form = await vault.saveBotSecret({
        category: "site-login",
        name: "App form",
        policy: { ...BROWSER_POLICY, login: FORM_LOGIN },
        value: "a-password",
      });
      if (!browser.ok || !form.ok) throw new Error("save failed");
      expect(
        await vault.updateBotSecret(browser.id, {
          policy: { ...BROWSER_POLICY, login: FORM_LOGIN },
          value: "a-password",
        }),
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/browser login can't become/) });
      expect(await vault.updateBotSecret(form.id, { policy: BROWSER_POLICY })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/form login can't become/),
      });
      // A label change on the browser login is fine.
      expect(
        (
          await vault.updateBotSecret(browser.id, {
            policy: { ...BROWSER_POLICY, login: { mode: "browser", username: "work" } },
          })
        ).ok,
      ).toBe(true);
    }));
});

describe("the GET form probe", () => {
  it("finds a form with a password field, and nothing in a JavaScript shell", () => {
    expect(hasPasswordForm('<form><input type="password" name="x"></form>', "pass")).toBe(true);
    expect(hasPasswordForm("<form><input type=PASSWORD></form>", "pass")).toBe(true);
    expect(hasPasswordForm('<form><input name="pass"></form>', "pass")).toBe(true);
    expect(hasPasswordForm('<div id="root"></div><script src="/app.js"></script>', "pass")).toBe(
      false,
    );
    expect(hasPasswordForm('<input type="password">', "pass")).toBe(false);
    expect(hasPasswordForm('<form><input data-type="password"></form>', "pass")).toBe(false);
    expect(hasPasswordForm('<form><input name="user"></form><input type="password">', "pass")).toBe(
      false,
    );
    expect(hasPasswordForm('<!-- <form><input type="password"></form> -->', "pass")).toBe(false);
    expect(
      hasPasswordForm(
        "<form><script>const html = '<input type=\"password\">';</script></form>",
        "pass",
      ),
    ).toBe(false);
  });

  const signInWith = (
    owner: string,
    target: ReturnType<typeof site>,
    ownHosts: readonly string[] = [],
  ) =>
    withSql(owner, async (sql) => {
      const vault = await opened(sql, target.fetch);
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "App",
        policy: { ...BROWSER_POLICY, botAccess: "auto", login: FORM_LOGIN },
        value: "a-password",
      });
      if (!saved.ok) throw new Error(saved.reason);
      const result = await vault.fetchWithSecret(
        { secretId: saved.id, intent: "read", method: "GET", url: `https://${HOST}/me` },
        { ...caller, ownHosts },
      );
      return { result, seen: target.seen, memory: vault.siteSignIns.get(HOST) };
    });

  it("refuses a page with no form to fill, with the browser route, and never POSTs", async () => {
    const { result, seen, memory } = await signInWith(
      "probe-js-shell",
      site('<div id="root"></div><script src="/app.js"></script>'),
    );
    expect(result).toMatchObject({ kind: "refused" });
    expect(result.kind === "refused" && result.reason).toContain("no sign-in form");
    expect(result.kind === "refused" && result.reason).toContain(BROWSER_ROUTE);
    expect(seen).toEqual(["GET /login"]);
    expect(memory).toBeUndefined();
  });

  it("refuses a login page that isn't there, and never POSTs", async () => {
    const { result, seen, memory } = await signInWith(
      "probe-404",
      site("Not found", { status: 404 }),
    );
    expect(result.kind === "refused" && result.reason).toMatch(/answered 404.*somewhere else/);
    expect(seen).toEqual(["GET /login"]);
    expect(memory).toBeUndefined();
  });

  it("signs in through a real form, and remembers the form and its page for the site", async () => {
    const { result, seen, memory } = await signInWith(
      "probe-form",
      site('<form method="post"><input name="user"><input type="password" name="pass"></form>'),
    );
    expect(result).toMatchObject({ kind: "response", status: 200 });
    expect(seen).toEqual(["GET /login", "POST /login", "GET /me"]);
    expect(memory).toMatchObject({ method: "form", loginPage: `https://${HOST}/login` });
  });

  it("routes a cross-host GET redirect without following it or recording a browser method", async () => {
    const { result, seen, memory } = await signInWith(
      "probe-cross-host",
      site("", { status: 302, headers: { Location: "https://sso.example.net/" } }),
    );
    expect(result).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining(BROWSER_ROUTE),
    });
    expect(seen).toEqual(["GET /login"]);
    expect(memory).toBeUndefined();
  });

  it.each([
    ["http", "http://sso.example.net/"],
    ["an IP address", "https://127.0.0.1/login"],
    ["MiPi's own host", "https://mipi.example.org/login"],
  ])(
    "refuses a cross-host GET redirect to %s without the browser route",
    async (_name, location) => {
      const { result, seen, memory } = await signInWith(
        `probe-unsafe-${_name.replaceAll(/\W/g, "-")}`,
        site("", { status: 302, headers: { Location: location } }),
        ["mipi.example.org"],
      );
      expect(result).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("refused address"),
      });
      expect(result.kind === "refused" && result.reason).not.toContain(BROWSER_ROUTE);
      expect(seen).toEqual(["GET /login"]);
      expect(memory).toBeUndefined();
    },
  );

  it.each([302, 401, 403])(
    "doesn't record form sign-in when the first read returns %s",
    async (status) => {
      const { result, seen, memory } = await signInWith(
        `probe-unconfirmed-${status}`,
        site(
          '<form><input type="password"></form>',
          {},
          () =>
            new Response(null, {
              status,
              ...(status === 302 ? { headers: { Location: "/login" } } : {}),
            }),
        ),
      );
      if (status === 302)
        expect(result).toMatchObject({
          kind: "failed",
          reason: expect.stringContaining("signed MiPi out"),
        });
      else expect(result).toMatchObject({ kind: "response", status });
      expect(seen).toEqual(["GET /login", "POST /login", "GET /me"]);
      expect(memory).toBeUndefined();
    },
  );

  it("records a form session from a write only once a later read confirms it", () =>
    withSql("probe-write-then-read", async (sql) => {
      const target = site('<form><input type="password"></form>');
      const vault = await opened(sql, target.fetch);
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "App",
        policy: {
          ...BROWSER_POLICY,
          botAccess: "auto",
          methods: ["GET", "POST"],
          login: FORM_LOGIN,
        },
        value: "a-password",
      });
      if (!saved.ok) throw new Error(saved.reason);
      const request = { secretId: saved.id, url: `https://${HOST}/me` };
      const change = await vault.fetchWithSecret(
        { ...request, intent: "change", method: "POST" },
        { ...caller, tool: "secret_request" },
        { approved: true },
      );
      expect(change).toMatchObject({ kind: "response", status: 200 });
      expect(vault.siteSignIns.get(HOST)).toBeUndefined();
      const read = await vault.fetchWithSecret(
        { ...request, intent: "read", method: "GET" },
        caller,
      );
      expect(read).toMatchObject({ kind: "response", status: 200 });
      expect(vault.siteSignIns.get(HOST)?.method).toBe("form");
      expect(target.seen).toEqual(["GET /login", "POST /login", "POST /me", "GET /me"]);
    }));

  it("doesn't treat generic 2FA help on a wrong-password response as a challenge", () =>
    withSql("probe-wrong-password", async (sql) => {
      const vault = await opened(sql, async (request) => {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/login") {
          return new Response('<form><input type="password" name="pass"></form>');
        }
        return new Response("Wrong username or password. See our 2FA help page.", { status: 401 });
      });
      const saved = await vault.saveBotSecret({
        category: "site-login",
        name: "App",
        policy: { ...BROWSER_POLICY, botAccess: "auto", login: FORM_LOGIN },
        value: "a-password",
      });
      if (!saved.ok) throw new Error(saved.reason);
      const result = await vault.fetchWithSecret(
        { secretId: saved.id, intent: "read", method: "GET", url: `https://${HOST}/me` },
        caller,
      );
      expect(result).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("status 401"),
      });
      expect(result.kind === "refused" && result.reason).not.toContain(BROWSER_ROUTE);
      expect(vault.siteSignIns.get(HOST)).toBeUndefined();
    }));
});

describe("site sign-in memory", () => {
  it("records a site, merges provider hosts, keeps fields left out, and clears", () =>
    withSql("site-memory", async (sql) => {
      let now = 1_000;
      const memory = new SiteSignIns(sql, () => now);
      memory.ensureTable();
      expect(
        memory.record("App.Example.com", {
          method: "browser",
          providerHosts: ["accounts.google.com", "*.Okta.com", HOST],
          needsOwner: "sso",
        }),
      ).toBeUndefined();
      now = 2_000;
      expect(
        memory.record(HOST, {
          providerHosts: ["accounts.google.com", "login.microsoftonline.com"],
        }),
      ).toBeUndefined();
      expect(memory.get(HOST)).toEqual({
        host: HOST,
        method: "browser",
        // The site's own host is never a provider host, and a host is kept once.
        providerHosts: ["accounts.google.com", "*.okta.com", "login.microsoftonline.com"],
        needsOwner: "sso",
        updatedAt: 2_000,
      });
      expect(memory.record(HOST, { needsOwner: null, method: "form" })).toBeUndefined();
      expect(memory.get(HOST)).toMatchObject({ method: "form", providerHosts: expect.any(Array) });
      expect(memory.get(HOST)?.needsOwner).toBeUndefined();
      expect(memory.list().map(({ host }) => host)).toEqual([HOST]);
      expect(memory.clear(HOST)).toBe(true);
      expect(memory.get(HOST)).toBeUndefined();
      expect(memory.clearAll()).toBe(0);
    }));

  it("refuses a login page off the site and a host that isn't one, writing nothing", () =>
    withSql("site-memory-refused", async (sql) => {
      const memory = new SiteSignIns(sql);
      memory.ensureTable();
      expect(memory.record(HOST, { loginPage: "https://evil.example.net/login" })).toMatch(
        /safe https address on app.example.com/,
      );
      expect(memory.record(HOST, { loginPage: `http://${HOST}/login` })).toBeDefined();
      expect(memory.record(HOST, { providerHosts: ["*google.com"] })).toMatch(/host name/);
      expect(memory.get(HOST)).toBeUndefined();
      expect(providerHostOf("*.Example.COM.")).toBe("*.example.com");
      expect(providerHostOf("evil*.example.com")).toBeUndefined();
      for (const host of [
        "127.0.0.1",
        "169.254.169.254",
        "printer.local",
        "metadata.google.internal",
      ]) {
        expect(memory.record(host, { method: "form" })).toBeDefined();
        expect(memory.record(HOST, { providerHosts: [host] })).toBeDefined();
        expect(providerHostOf(`*.${host}`)).toBeUndefined();
      }
      expect(memory.record(HOST, { loginPage: `https://name@${HOST}/login` })).toBeDefined();
      expect(memory.record(HOST, { loginPage: `https://${HOST}/a/../login` })).toBeDefined();
      expect(memory.list()).toEqual([]);
      expect(memory.record(HOST, { method: "form" })).toBeUndefined();
      const old = memory.get(HOST);
      const hosts = Array.from({ length: 17 }, (_, i) => `sso-${i}.example.net`);
      expect(memory.record(HOST, { method: "browser", providerHosts: hosts })).toMatch(
        /at most 16/,
      );
      expect(memory.get(HOST)).toEqual(old);
    }));

  it("reads a broken row back as data: unknown values are dropped", () =>
    withSql("site-memory-broken", async (sql) => {
      const memory = new SiteSignIns(sql);
      memory.ensureTable();
      sql.exec(
        `INSERT INTO ${SITE_SIGNIN_TABLE} VALUES (?, 'teleport', 'https://app.example.com/%2e%2e/login', '["ok.example.com", 3, "*bad", "metadata.google.internal", "*.127.0.0.1"]', 'psychic', 5)`,
        HOST,
      );
      sql.exec(
        `INSERT INTO ${SITE_SIGNIN_TABLE} VALUES ('127.0.0.1', 'form', NULL, NULL, NULL, 5)`,
      );
      expect(memory.get("127.0.0.1")).toBeUndefined();
      expect(memory.list()).toHaveLength(1);
      expect(memory.get(HOST)).toEqual({
        host: HOST,
        providerHosts: ["ok.example.com"],
        updatedAt: 5,
      });
    }));

  it("is exported; the open browsers are not", () => {
    expect(isUnexportedTable(SITE_SIGNIN_TABLE)).toBe(false);
    expect(isUnexportedTable(BROWSER_METER_TABLE)).toBe(false);
    expect(isUnexportedTable(BROWSER_SESSIONS_TABLE)).toBe(true);
  });
});

describe("browser sessions and the monthly meter", () => {
  const MINUTE = 60_000;
  const DEC = Date.UTC(2026, 11, 9, 12);

  const sessions = (sql: SqlStorage) => {
    const kept = new BrowserSessions(sql);
    kept.ensureTables();
    return kept;
  };
  const open = (id: string, at: number, task = `task-${id}`) => ({
    sessionId: id,
    taskId: task,
    startedAt: at,
    idleUntil: at + 20 * MINUTE,
    waitUntil: at + 10 * MINUTE,
  });

  it("bills a session once, however many times it is closed", () =>
    withSql("browser-bill-once", async (sql) => {
      const kept = sessions(sql);
      kept.start(open("a", DEC));
      kept.start(open("a", DEC + MINUTE)); // the same id again changes nothing
      expect(kept.close("a", DEC + 90_000)).toBe(90);
      expect(kept.close("a", DEC + 5 * MINUTE)).toBeUndefined();
      expect(kept.touch("a", { waitUntil: DEC + 30 * MINUTE })).toBe(false);
      expect(kept.usedSeconds(DEC + 6 * MINUTE)).toBe(90);
      expect(kept.open()).toEqual([]);
    }));

  it("counts per UTC calendar month", () =>
    withSql("browser-month", async (sql) => {
      const kept = sessions(sql);
      const lastMinute = Date.UTC(2026, 10, 30, 23, 59);
      kept.start(open("nov", lastMinute - MINUTE));
      kept.close("nov", lastMinute);
      expect(utcMonth(lastMinute)).toBe("2026-11");
      expect(kept.usedSeconds(lastMinute)).toBe(60);
      expect(kept.usedSeconds(Date.UTC(2026, 11, 1, 0, 1))).toBe(0);
    }));

  it("meters an expired browser to its deadline even before reconciliation", () =>
    withSql("browser-overdue", async (sql) => {
      const kept = sessions(sql);
      kept.start({ ...open("a", DEC), linkExpiresAt: DEC + MINUTE });
      expect(kept.admit(DEC + 5 * MINUTE)).toMatchObject({ hold: "browsers-at-once" });
      const later = DEC + 2 * 24 * 60 * MINUTE;
      expect(kept.usedSeconds(later)).toBe(600);
      expect(kept.admit(later, { hoursPerMonth: 1, atOnce: 1 })).toEqual({ ok: true });
      expect(kept.close("a", later)).toBe(600);
      expect(kept.close("a", later)).toBeUndefined();
      expect(kept.usedSeconds(later)).toBe(600);
    }));

  it("holds a new browser at the monthly hours cap, counting live and billed time", () =>
    withSql("browser-admit-hours", async (sql) => {
      const kept = sessions(sql);
      for (let i = 0; i < 5; i++) {
        const at = DEC + i * 10 * MINUTE;
        const id = String(i);
        kept.start(open(id, at));
        kept.close(id, at + 10 * MINUTE);
      }
      const at = DEC + 50 * MINUTE;
      kept.start({ ...open("live", at), waitUntil: at + 15 * MINUTE });
      const limits = { hoursPerMonth: 1, atOnce: 2 };
      expect(kept.admit(at + 9 * MINUTE, limits)).toEqual({ ok: true });
      expect(kept.admit(at + 10 * MINUTE, limits)).toMatchObject({ hold: "browser-hours" });
      kept.close("live", at + 10 * MINUTE);
      expect(kept.admit(at + 11 * MINUTE, limits)).toMatchObject({ hold: "browser-hours" });
    }));

  it("limits concurrency to at most three live sessions", () =>
    withSql("browser-admit-concurrency", async (sql) => {
      const kept = sessions(sql);
      kept.start(open("a", DEC));
      expect(kept.admit(DEC)).toMatchObject({ hold: "browsers-at-once" });
      kept.start(open("b", DEC));
      const limits = { hoursPerMonth: 100, atOnce: 9 };
      expect(kept.admit(DEC, limits)).toEqual({ ok: true });
      kept.start(open("c", DEC));
      expect(kept.admit(DEC, limits)).toMatchObject({ hold: "browsers-at-once" });
    }));

  it("treats absent tables as empty during startup or maintenance", () =>
    withSql("browser-before-open", async (sql) => {
      const kept = new BrowserSessions(sql);
      expect(kept.open()).toEqual([]);
      expect(kept.usedSeconds(DEC)).toBe(0);
      expect(kept.admit(DEC)).toEqual({ ok: true });
      expect(kept.touch("a", { waitUntil: DEC + MINUTE })).toBe(false);
      expect(kept.close("a", DEC)).toBeUndefined();
      expect(kept.reconcile(DEC, () => true)).toEqual([]);
      expect(kept.nextDeadline()).toBeUndefined();
      expect(kept.pruneClosed(DEC)).toBe(0);
    }));

  it("prunes old closed sessions and preserves live sessions and billed usage", () =>
    withSql("browser-prune", async (sql) => {
      const kept = sessions(sql);
      kept.start(open("old", DEC));
      kept.start(open("recent", DEC + MINUTE));
      kept.start(open("live", DEC));
      kept.close("old", DEC + MINUTE);
      kept.close("recent", DEC + 2 * MINUTE);
      const cutoff = DEC + 2 * MINUTE;
      expect(kept.pruneClosed(cutoff)).toBe(1);
      expect(kept.pruneClosed(cutoff)).toBe(0);
      expect(kept.open().map(({ sessionId }) => sessionId)).toEqual(["live"]);
      expect(kept.usedSeconds(cutoff)).toBe(240);
    }));

  it("keeps a takeover the object woke in the middle of, and closes expired or orphaned ones", () =>
    withSql("browser-reconcile", async (sql) => {
      const kept = sessions(sql);
      kept.start(open("live", DEC, "parked"));
      kept.start(open("orphan", DEC, "gone"));
      kept.start(open("expired", DEC - 30 * MINUTE, "parked-too"));
      const parked = new Set(["parked", "parked-too"]);
      const closed = kept.reconcile(DEC + 2 * MINUTE, (task) => parked.has(task));
      expect(closed.sort()).toEqual(["expired", "orphan"]);
      expect(kept.open().map(({ sessionId }) => sessionId)).toEqual(["live"]);
      // The expired one is billed to its deadline (10 minutes), not to when the object woke.
      expect(kept.usedSeconds(DEC + 2 * MINUTE)).toBe(600 + 120 + 120);
      expect(kept.nextDeadline()).toBe(DEC + 10 * MINUTE);
      // A second reconcile closes nothing twice.
      expect(kept.reconcile(DEC + 3 * MINUTE, (task) => parked.has(task))).toEqual([]);
    }));
});
