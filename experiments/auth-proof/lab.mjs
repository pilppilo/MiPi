// The local lab of the safety tests: MiPi's real agent and both sign-in flows in workerd. Deploys nothing.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { getMigrations } from "better-auth/db/migration";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { origin } from "./auth.mjs";
import { openChat } from "./chat-client.mjs";
import { PREFIX, models, passkeys } from "./owner.mjs";
import { SETTING } from "./reset.mjs";

const root = mkdtempSync(join(tmpdir(), "mdist-safety-"));
const installer = crypto.randomUUID();
const secret = crypto.randomUUID();
export const owner = {
  name: "Example Owner",
  email: "owner@example.test",
  password: crypto.randomUUID(),
};
export const LOOSE = {
  address: { window: 60, max: 1000 },
  installation: { window: 60, max: 1000 },
  challenge: { window: 60, max: 1000 },
  pending: 500,
  networks: 1000,
};

const memory = new DatabaseSync(":memory:");
export const ddl = await (
  await getMigrations({ database: memory, ...models, plugins: [passkeys()] })
).compileMigrations();
memory.close();
const bundle = await build({
  absWorkingDir: dirname(fileURLToPath(import.meta.url)),
  entryPoints: ["safety-worker.mjs"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  conditions: ["workerd", "worker"],
  external: ["node:*", "cloudflare:*"],
  // Pi Durable's image resizer, which nothing here reaches.
  loader: { ".wasm": "empty" },
  logLevel: "error",
});

const NAME = "safety";
/** `SIGN_IN_WORKER=1` puts both sign-in classes in a second Worker, which MiPi's own reaches by binding (MDIST-39). */
const APART = "sign-in";
export const signInApart = process.env.SIGN_IN_WORKER === "1";
/** `HASH_APART=1` gives the password hash an object of its own in every test. Some tests ask for it themselves. */
const hashApart = process.env.HASH_APART === "1";
const labs = new Set();
after(async () => {
  for (const lab of labs) await lab.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/**
 * One installation on disk. `restart` stops workerd and starts it on the same files. `given` is what the owner's
 * hosting account sets: `reset`, the setting of `reset.mjs`, `address`, and `access`, the settings of Cloudflare Access.
 * `hasher` gives the password hash an object of its own, `hashMs` is how long sign-in waits for it.
 * `retry` is the first pause before the agent is asked again to close chats. What is left out stays as it was. `keys` are the ones the stand-in for the Access team publishes.
 */
export async function installation(limits = LOOSE, given = {}) {
  const files = mkdtempSync(join(root, "lab-"));
  let mf, base;
  const start = async () => {
    const shared = {
      cf: false,
      modules: true,
      script: bundle.outputFiles[0].text,
      // Nothing in here may reach the network: MiPi would ask its model provider for the model list.
      // The one exception is the stand-in for the Access team, which publishes the keys of the test's logins.
      outboundService: (request) =>
        given.keys !== undefined &&
        request.url === `${given.access?.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`
          ? Response.json({ keys: given.keys })
          : new Response(null, { status: 503 }),
      compatibilityDate: "2026-09-23",
      bindings: {
        ...(given.reset === undefined ? {} : { [SETTING]: given.reset }),
        ...(given.address === undefined ? {} : { ADDRESS: given.address }),
        ...given.access,
        ...(given.retry === undefined ? {} : { RETRY_MS: given.retry }),
        ...(given.hashMs === undefined ? {} : { HASH_MS: given.hashMs }),
        DDL: ddl,
        SECRET: secret,
        INSTALLER: installer,
        LIMITS: JSON.stringify(limits),
        MIPI_ENV: "production",
        MIPI_MODEL: "deepseek-v4.1-flash",
        MIPI_PROFILE: "default",
        MIPI_DAILY_RUN_CAP: "0",
        MIPI_DAILY_SPEND_CAP: "0",
        MIPI_PAUSED: "1",
        OPENCODE_API_KEY: "lab",
      },
    };
    const here = (className) => ({ className, useSQLite: true });
    const hasher = (given.hasher ?? hashApart) ? { HASHER: here("Hasher") } : {};
    const signIn = (className) =>
      signInApart ? { className, scriptName: APART, useSQLite: true } : here(className);
    const main = {
      ...shared,
      name: NAME,
      durableObjects: {
        FLOW: signIn("Lifecycle"),
        AUTH: signIn("OwnerAuth"),
        AGENT: here("Agent"),
        SHARED: here("SharedAgent"),
        ...hasher,
      },
    };
    const apart = {
      ...shared,
      name: APART,
      durableObjects: {
        FLOW: here("Lifecycle"),
        AUTH: here("OwnerAuth"),
        AGENT: { className: "Agent", scriptName: NAME, useSQLite: true },
        ...hasher,
      },
    };
    mf = new Miniflare(
      convertV4MiniflareOptions({
        resourcePersistencePath: files,
        ...(signInApart ? { workers: [main, apart] } : main),
      }),
    );
    base = (await mf.ready).origin;
  };
  await start();
  const lab = {
    get address() {
      return given.address ?? origin;
    },
    stop: async () => {
      labs.delete(lab);
      await mf.dispose();
    },
    restart: async (next) => {
      given = { ...given, ...next };
      await mf.dispose();
      await start();
    },
    /** Takes the agent out of memory with its chats left open, as Cloudflare does with one that is idle. */
    hibernate: () =>
      mf.unsafeEvictDurableObject(NAME, "Agent", { name: "default", webSockets: "hibernate" }),
    /** Reads the database of one sign-in object, the passkey-only one unless `table` is the other's. Only after `stop`. */
    stored: (sql, table = "resets") => {
      for (const file of readdirSync(files, { recursive: true })) {
        if (!file.endsWith(".sqlite")) continue;
        const db = new DatabaseSync(join(files, file));
        try {
          if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(PREFIX + table))
            return db.prepare(sql).all();
        } finally {
          db.close();
        }
      }
      throw new Error(`No database with ${table}`);
    },
    /** Everything the passkey-only object has stored, table by table. Only after `stop`. */
    everything: () =>
      Object.fromEntries(
        lab
          .stored("SELECT name FROM sqlite_master WHERE type = 'table'", "resets")
          .filter(({ name }) => name.startsWith(PREFIX))
          .map(({ name }) => [name, lab.stored(`SELECT * FROM ${name}`, "resets")]),
      ),
    /** `always` goes with every request, as Cloudflare adds an Access login to each one it lets through. */
    at: (layout, always = {}) => {
      const send = (path, init) =>
        fetch(`${base}/${layout}${path}`, { ...init, headers: { ...always, ...init?.headers } });
      const auth = (path, body, headers = {}) =>
        send(`/api/auth${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { origin, "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      /** `cookie`: undefined for a script, which sends neither a cookie nor an `Origin`. */
      const admin = async (cookie, method, ...args) => {
        const response = await send(`/admin/${method}`, {
          method: "POST",
          headers: cookie === undefined ? {} : { origin: lab.address, cookie },
          body: JSON.stringify(args),
        });
        const text = await response.text();
        return { status: response.status, ...(text === "" ? {} : JSON.parse(text)) };
      };
      return {
        send,
        auth,
        admin,
        chat: (cookie, options = {}) =>
          openChat(`${base}/${layout}/chat`, cookie, {
            ...options,
            headers: { origin: lab.address, ...always, ...options.headers },
          }),
        claim: (headers = {}, body = owner) =>
          auth("/sign-up/email", body, { "x-installer": installer, ...headers }),
        signIn: (password = owner.password, headers = {}) =>
          auth("/sign-in/email", { email: owner.email, password }, headers),
      };
    },
  };
  labs.add(lab);
  return lab;
}

export const cookieOf = (response) =>
  response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
export const codeOf = async (response) => (await response.json()).code;

export async function backup(at, cookie) {
  const ask = async (...args) => {
    const answer = await at.admin(cookie, ...args);
    assert.equal(answer.status, 200, `${args[0]}: ${answer.error}`);
    return answer.result;
  };
  const header = await ask("exportBegin");
  const rows = [];
  let next;
  do {
    const page = await ask("exportPage", ...(next === undefined ? [] : [next]));
    rows.push(...page.rows);
    next = page.next;
  } while (next !== undefined);
  assert.equal((await ask("exportEnd")).consistent, true);
  const counts = {};
  for (const { type, name } of header.schema) if (type === "table") counts[name] = 0;
  for (const { table } of rows) counts[table] += 1;
  return { header, rows, counts, confirm: header.meta.app_version };
}

export const from = (address, more = {}) => ({ "cf-connecting-ip": address, ...more });

/** The passkey-only flow of `lifecycle.mjs`, as a client. */
export function passkeyFlow(lab, always) {
  const origin = lab.address;
  const { send } = lab.at("lifecycle", always);
  const post = (path, headers = {}, body) =>
    send(path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  /** Asks for a reset, as a browser that keeps its cookie. `proof` are the headers to finish it with. */
  const reset = async (headers) => {
    const asked = await post("/reset/ask", headers);
    assert.equal(asked.status, 200);
    return { ...(await asked.json()), proof: { cookie: cookieOf(asked), "x-enroll": "reset" } };
  };
  const status = async (proof) => (await post("/reset/status", proof)).json();
  /** The owner saves the value in the Worker's settings, which starts everything again. */
  const save = (value) => lab.restart({ reset: value });
  const setPassword = (cookie, password, headers = {}) =>
    post("/password", { cookie, ...headers }, { password });
  const passwordLogin = (password, headers = {}) =>
    post("/api/auth/sign-in/email", headers, { email: "owner@example.test", password });
  const enrollment = async (phone, headers, name) => {
    const offer = await send("/api/auth/passkey/generate-register-options", {
      headers: { origin, ...headers },
    });
    assert.equal(offer.status, 200, await offer.clone().text());
    const body = JSON.stringify({ response: phone.register(await offer.json()), name });
    return (stop = "", lab = {}) =>
      send("/api/auth/passkey/verify-registration", {
        method: "POST",
        body,
        headers: {
          origin,
          "content-type": "application/json",
          ...headers,
          cookie: [headers.cookie, cookieOf(offer)].filter(Boolean).join("; "),
          "x-lab-stop": stop,
          ...lab,
        },
      });
  };
  const ask = (headers = {}) =>
    send("/api/auth/passkey/generate-authenticate-options", { headers: { origin, ...headers } });
  const answer = async (phone, asked, headers = {}) =>
    send("/api/auth/passkey/verify-authentication", {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        cookie: cookieOf(asked),
        ...headers,
      },
      body: JSON.stringify({ response: phone.sign(await asked.json()) }),
    });
  const login = async (phone, headers) => {
    const asked = await ask(headers);
    assert.equal(asked.status, 200);
    return answer(phone, asked, headers);
  };
  const listed = (cookie, headers = {}) =>
    send("/devices", { headers: { origin, cookie, ...headers } });
  const remove = (cookie, id, headers = {}) =>
    send(`/devices/${id}`, { method: "DELETE", headers: { origin, cookie, ...headers } });
  /** Finishes a reset, or the first setup, with this passkey. */
  const finish = async (phone, { value, proof }) => {
    await save(value);
    assert.equal((await (await enrollment(phone, proof))()).status, 204);
  };
  /** Sets up the first passkey and signs in with it. */
  const claimed = async (phone) => {
    await finish(phone, await reset());
    return cookieOf(await login(phone));
  };
  return {
    send,
    post,
    reset,
    status,
    save,
    setPassword,
    passwordLogin,
    enrollment,
    ask,
    answer,
    login,
    listed,
    remove,
    finish,
    claimed,
  };
}

/** Waits until `check` holds, and fails with `what` when it doesn't in time. */
export async function until(what, check, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Not in time: ${what}`);
}
export const signedOut = (chat, ms) =>
  until("the chat closes with 4401", () => chat.closed === 4401, ms);
