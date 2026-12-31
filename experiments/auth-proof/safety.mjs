// Local proof of restore, first-claim and rate-limit safety (MDIST-34). Deploys nothing.
//   node --test safety.mjs
import { createHash } from "node:crypto";
import { setupLink, acceptSetupLink } from "./handoff.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getMigrations } from "better-auth/db/migration";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { origin } from "./auth.mjs";
import { openChat } from "./chat-client.mjs";
import { device } from "./device.mjs";
import { network } from "./lifecycle.mjs";
import { MODEL_TABLES, PREFIX, models, passkeys } from "./owner.mjs";

const root = mkdtempSync(join(tmpdir(), "mdist-safety-"));
const ticket = crypto.randomUUID();
const installer = crypto.randomUUID();
const secret = crypto.randomUUID();
const owner = { name: "Example Owner", email: "owner@example.test", password: crypto.randomUUID() };
const LOOSE = {
  address: { window: 60, max: 1000 },
  installation: { window: 60, max: 1000 },
  challenge: { window: 60, max: 1000 },
  pending: 500,
  networks: 1000,
};

const memory = new DatabaseSync(":memory:");
const ddl = await (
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
const labs = new Set();
after(async () => {
  for (const lab of labs) await lab.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** One installation on disk. `restart` stops workerd and starts it on the same files, with a new ticket if given one. */
async function installation(limits = LOOSE) {
  const files = mkdtempSync(join(root, "lab-"));
  let provisioned = { ticket, expires: Date.now() + 300000 };
  let mf, base;
  const start = async () => {
    const hash =
      "digest" in provisioned
        ? provisioned.digest
        : createHash("sha256").update(provisioned.ticket).digest("hex");
    mf = new Miniflare(
      convertV4MiniflareOptions({
        name: NAME,
        cf: false,
        modules: true,
        script: bundle.outputFiles[0].text,
        // Nothing in here may reach the network: MiPi would ask its model provider for the model list.
        outboundService: () => new Response(null, { status: 503 }),
        compatibilityDate: "2026-09-23",
        resourcePersistencePath: files,
        durableObjects: {
          FLOW: { className: "Lifecycle", useSQLite: true },
          AUTH: { className: "OwnerAuth", useSQLite: true },
          AGENT: { className: "Agent", useSQLite: true },
          SHARED: { className: "SharedAgent", useSQLite: true },
        },
        bindings: {
          ...(hash === undefined ? {} : { TICKET_HASH: hash }),
          EXPIRES: provisioned.expires,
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
      }),
    );
    base = (await mf.ready).origin;
  };
  await start();
  const lab = {
    stop: async () => {
      labs.delete(lab);
      await mf.dispose();
    },
    restart: async (next) => {
      provisioned = next ?? provisioned;
      await mf.dispose();
      await start();
    },
    /** Takes the agent out of memory with its chats left open, as Cloudflare does with one that is idle. */
    hibernate: () =>
      mf.unsafeEvictDurableObject(NAME, "Agent", { name: "default", webSockets: "hibernate" }),
    /** Reads the database of one sign-in object, the passkey-only one unless `table` is the other's. Only after `stop`. */
    stored: (sql, table = "tickets") => {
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
    at: (layout) => {
      const send = (path, init) => fetch(`${base}/${layout}${path}`, init);
      const auth = (path, body, headers = {}) =>
        send(`/api/auth${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { origin, "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      const admin = async (cookie, method, ...args) => {
        const response = await send(`/admin/${method}`, {
          method: "POST",
          headers: { cookie },
          body: JSON.stringify(args),
        });
        const text = await response.text();
        return { status: response.status, ...(text === "" ? {} : JSON.parse(text)) };
      };
      return {
        send,
        auth,
        admin,
        chat: (cookie, options) => openChat(`${base}/${layout}/chat`, cookie, options),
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

const cookieOf = (response) =>
  response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
const codeOf = async (response) => (await response.json()).code;

async function backup(at, cookie) {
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

// ---- 1. Restore ----

test("restore, sign-in in its own object: the owner retains access and the signed-out session stays revoked", async (t) => {
  const lab = await installation();
  const at = lab.at("separate");
  const lost = cookieOf(await at.claim());
  const cookie = cookieOf(await at.signIn());
  assert.equal((await at.admin(cookie, "note", "in the backup")).result, "in the backup");
  const saved = await backup(at, cookie);
  assert.ok(!JSON.stringify(saved).includes(PREFIX), "the backup names no sign-in table");
  // Both after the backup, so an old copy of sign-in would bring the lost device back.
  assert.equal((await at.auth("/sign-out", {}, { cookie: lost })).status, 200);
  await at.admin(cookie, "note", "after the backup");

  const half = Math.ceil(saved.rows.length / 2);
  const steps = [
    ["restoreBegin", saved.header, saved.confirm],
    ["restoreRows", saved.rows.slice(0, half)],
    ["restoreRows", saved.rows.slice(half)],
    ["restoreEnd", saved.counts],
  ];
  const stillOwned = async () => {
    assert.equal((await at.admin(lost, "adminStatus")).status, 401, "the lost device stays out");
    assert.equal(await codeOf(await at.claim()), "CLAIMED");
    assert.equal((await at.signIn()).status, 200);
  };
  for (const stopAfter of [1, 2, 3]) {
    await t.test(`stopped after step ${stopAfter} of 4, then started again`, async () => {
      for (const step of steps.slice(0, stopAfter))
        assert.equal((await at.admin(cookie, ...step)).status, 200);
      await lab.restart();
      const { status, result } = await at.admin(cookie, "adminStatus");
      assert.equal(status, 200, "the same session still reaches the agent");
      assert.equal(result.state.kind, "maintenance", "the agent stays closed");
      await stillOwned();
    });
  }
  await t.test("finished", async () => {
    for (const step of steps) {
      const answer = await at.admin(cookie, ...step);
      assert.equal(answer.status, 200, `${step[0]}: ${answer.error}`);
    }
    assert.equal((await at.admin(cookie, "adminStatus")).result.state.kind, "open");
    assert.equal((await at.admin(cookie, "note")).result, "in the backup");
    await lab.restart();
    await stillOwned();
  });
  await lab.stop();
});

test("restore, sign-in in the agent's object: today's restore erases the owner", async () => {
  const lab = await installation();
  const at = lab.at("shared");
  const cookie = cookieOf(await at.claim());
  const saved = await backup(at, cookie);
  assert.ok(!JSON.stringify(saved).includes(PREFIX), "the backup names no sign-in table");
  assert.equal((await at.admin(cookie, "restoreBegin", saved.header, saved.confirm)).status, 200);
  // Its first step wipes the storage, so nobody is left who may finish it.
  assert.equal((await at.admin(cookie, "restoreRows", saved.rows)).status, 401);
  assert.equal(await codeOf(await at.signIn()), "UNCLAIMED");
  // And the installation takes a new owner.
  const other = { name: "Other", email: "other@example.test", password: crypto.randomUUID() };
  assert.equal((await at.claim({}, other)).status, 200);
  await lab.stop();
});

// ---- 2. First claim ----

test("a claim that is refused can be tried again", async () => {
  const lab = await installation();
  const at = lab.at("separate");
  assert.equal(await codeOf(await at.auth("/sign-up/email", owner)), "NOT_THE_INSTALLER");
  assert.equal((await at.claim({ "x-installer": "guess" })).status, 403);
  assert.equal(await codeOf(await at.signIn()), "UNCLAIMED");
  assert.equal((await at.claim({}, { ...owner, password: "short" })).status, 400);
  assert.equal((await at.claim({}, { ...owner, email: "not an address" })).status, 400);
  assert.equal((await at.claim({}, {})).status, 400);
  assert.equal((await at.claim({}, { ...owner, name: "x".repeat(20_000) })).status, 413);
  assert.equal((await at.claim()).status, 200);
  assert.equal(await codeOf(await at.claim({}, { ...owner, email: "b@example.test" })), "CLAIMED");
  assert.equal((await at.signIn()).status, 200);
  await lab.stop();
});

test("claims at the same time make one owner", async () => {
  for (let round = 0; round < 5; round++) {
    const lab = await installation();
    const at = lab.at("separate");
    const people = Array.from({ length: 8 }, (_, n) => ({
      ...owner,
      email: `owner${n}@example.test`,
    }));
    const answers = await Promise.all(people.map((person) => at.claim({}, person)));
    const statuses = answers.map(({ status }) => status);
    assert.equal(statuses.filter((status) => status === 200).length, 1, statuses.join());
    assert.ok(
      statuses.every((status) => [200, 409, 429].includes(status)),
      statuses.join(),
    );
    const winner = people[statuses.indexOf(200)];
    const signIns = [];
    for (const { email, password } of people)
      signIns.push((await at.auth("/sign-in/email", { email, password })).status === 200 && email);
    assert.deepEqual(signIns.filter(Boolean), [winner.email]);
    await lab.stop();
  }
});

for (const [point, owned] of [
  ["hashed", false],
  ["user written", false],
  ["account written", false],
  ["owned", true],
]) {
  test(`a claim that crashes at "${point}" leaves ${owned ? "an owner who can sign in" : "it open to a retry"}`, async () => {
    const lab = await installation();
    const at = lab.at("separate");
    assert.equal((await at.claim({ "x-lab-stop": point })).status, 500);
    await lab.restart();
    if (!owned) {
      assert.equal(await codeOf(await at.signIn()), "UNCLAIMED");
      assert.equal((await at.claim()).status, 200);
    }
    assert.equal(await codeOf(await at.claim()), "CLAIMED");
    assert.equal((await at.signIn()).status, 200);
    await lab.stop();
  });
}

// ---- 3. Rate limits ----

const from = (address, more = {}) => ({ "cf-connecting-ip": address, ...more });

test("one address is limited, across a restart, whatever else it sends", async () => {
  const lab = await installation({
    ...LOOSE,
    address: { window: 60, max: 5 },
    installation: { window: 60, max: 1000 },
  });
  const at = lab.at("separate");
  assert.equal((await at.claim(from("203.0.113.1"))).status, 200);
  for (let n = 0; n < 5; n++)
    assert.equal((await at.signIn("wrong password", from("203.0.113.9"))).status, 401);
  const refused = await at.signIn(owner.password, from("203.0.113.9"));
  assert.equal(refused.status, 429, "the right password is refused too");
  assert.ok(Number(refused.headers.get("x-retry-after")) > 0);
  await lab.restart();
  const spoofed = from("203.0.113.9", { "x-forwarded-for": "198.51.100.7" });
  assert.equal((await at.signIn(owner.password, spoofed)).status, 429);
  assert.equal((await at.signIn(owner.password, from("203.0.113.10"))).status, 200);
  await lab.stop();
});

test("the installation is limited over all addresses, and a passkey still gets in", async () => {
  const lab = await installation({
    ...LOOSE,
    address: { window: 60, max: 3 },
    installation: { window: 8, max: 10 },
  });
  const at = lab.at("separate");
  const claimed = await at.claim(from("203.0.113.1"));
  const cookie = cookieOf(claimed);
  const phone = device("owner.test");
  const offer = await at.auth("/passkey/generate-register-options", undefined, { cookie });
  const added = await at.auth(
    "/passkey/verify-registration",
    { response: phone.register(await offer.json()), name: "Phone" },
    { cookie: `${cookie}; ${cookieOf(offer)}` },
  );
  assert.equal(added.status, 200);

  // One address used up can't spend the installation's share: only 3 of its 20 count.
  const statuses = [];
  for (let n = 0; n < 20; n++)
    statuses.push((await at.signIn("wrong password", from("203.0.113.2"))).status);
  assert.equal(statuses.filter((status) => status === 401).length, 3);
  // The claim and those 3 leave 6 of 10.
  statuses.length = 0;
  for (let n = 0; n < 12; n++)
    statuses.push((await at.signIn("wrong password", from(`198.51.100.${n}`))).status);
  assert.deepEqual(statuses, [...Array(6).fill(401), ...Array(6).fill(429)]);
  await lab.restart();
  assert.equal((await at.signIn(owner.password, from("192.0.2.1"))).status, 429);

  const ask = await at.auth("/passkey/generate-authenticate-options", undefined, from("192.0.2.1"));
  const entered = await at.auth(
    "/passkey/verify-authentication",
    { response: phone.sign(await ask.json()) },
    from("192.0.2.1", { cookie: cookieOf(ask) }),
  );
  assert.equal(entered.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 8_000));
  assert.equal((await at.signIn(owner.password, from("192.0.2.1"))).status, 200);
  await lab.stop();
});

test("one password is checked at a time, and a slow sender holds nothing", async (t) => {
  const lab = await installation();
  const at = lab.at("separate");
  const cookie = cookieOf(await at.claim());
  const once = async () => {
    const started = performance.now();
    assert.equal((await at.signIn()).status, 200);
    return performance.now() - started;
  };
  const one = Math.min(await once(), await once(), await once());
  const started = performance.now();
  const answers = await Promise.all(Array.from({ length: 20 }, () => at.signIn()));
  const all = performance.now() - started;
  const statuses = answers.map(({ status }) => status);
  const checked = statuses.filter((status) => status === 200).length;
  t.diagnostic(
    `one sign-in ${one.toFixed(0)} ms; 20 at once ${all.toFixed(0)} ms, ${checked} checked, ${20 - checked} told to retry`,
  );
  assert.ok(checked >= 1 && checked < 20, statuses.join());
  assert.ok(statuses.every((status) => status === 200 || status === 429));
  assert.equal(answers.find(({ status }) => status === 429).headers.get("retry-after"), "1");

  let finish;
  const slow = fetch(new URL(answers[0].url), {
    method: "POST",
    duplex: "half",
    headers: { origin, "content-type": "application/json" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        finish = () => {
          controller.enqueue(new TextEncoder().encode("}"));
          controller.close();
        };
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await at.signIn()).status, 200);
  finish();
  assert.equal((await slow).status, 400);
  assert.equal((await at.admin(cookie, "adminStatus")).status, 200);
  await lab.stop();
});

test("only paths under /api/auth/ reach the password check", async () => {
  const lab = await installation();
  const at = lab.at("separate");
  assert.equal((await at.claim()).status, 200);
  for (const path of ["/api/XXXX/sign-in/email", "/api/authsign-in/email", "/api/auth"]) {
    const refused = await at.send(path, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email: owner.email, password: owner.password }),
    });
    assert.equal(refused.status, 404, path);
    // MiPi's own answer: the request never got as far as Better Auth or the one password check at a time.
    assert.match(await refused.text(), /NOT_FOUND/, path);
  }
  assert.equal((await at.signIn()).status, 200);
  await lab.stop();
});

test("every Better Auth table carries the prefix MiPi's export leaves out", () => {
  const made = [...ddl.matchAll(/create table "([^"]+)"/gi)].map(([, name]) => name);
  assert.deepEqual(made.toSorted(), MODEL_TABLES.toSorted());
});

// ---- 4. Passkey-only setup and recovery ----
/** The passkey-only flow of `lifecycle.mjs`, as a client. */
function passkeyFlow(lab) {
  const { send } = lab.at("lifecycle");
  const handoff = (value, headers = {}) =>
    send("/handoff", { method: "POST", headers: { origin, "x-ticket": value, ...headers } });
  const codes = (cookie, headers = {}) =>
    send("/codes", { method: "POST", headers: { origin, cookie, ...headers } });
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
  /** Sets up the first passkey and signs in with it. */
  const claimed = async (phone) => {
    const claim = await enrollment(phone, { cookie: cookieOf(await handoff(ticket)) });
    assert.equal((await claim()).status, 204);
    return cookieOf(await login(phone));
  };
  return { send, handoff, codes, enrollment, ask, answer, login, listed, remove, claimed };
}

test("installer ticket, passkey-only claim, lost response and recovery race", async () => {
  const lab = await installation();
  const { send, handoff, codes, enrollment, login } = passkeyFlow(lab);
  assert.equal((await handoff("unknown")).status, 403);
  assert.equal((await handoff(ticket, { "x-lab-later": "300001" })).status, 403);
  assert.equal((await handoff(ticket, { origin: "https://wrong.test" })).status, 403);
  const browser = {
    location: { href: setupLink(ticket) },
    history: {
      replaceState(_state, _title, path) {
        browser.location.href = new URL(path, origin).href;
      },
    },
    fetch(path, init) {
      assert.equal(browser.location.href, origin + "/setup");
      assert.equal(path, "/handoff");
      assert.equal(init.redirect, "error");
      return send(path, { ...init, headers: { origin, ...init.headers } });
    },
  };
  await assert.rejects(
    acceptSetupLink({ ...browser, location: { href: "https://wrong.test/setup#ticket" } }),
  );
  const exchanged = await acceptSetupLink(browser);
  await assert.rejects(acceptSetupLink(browser));
  assert.equal(exchanged.status, 204);
  assert.match(exchanged.headers.get("set-cookie"), /Secure; HttpOnly; SameSite=Strict/);
  const setup = { cookie: cookieOf(exchanged) };
  await lab.restart();
  assert.equal((await handoff(ticket)).status, 403);
  for (const headers of [{}, { ...setup, "x-lab-later": "300001" }])
    assert.equal(
      (
        await send("/api/auth/passkey/generate-register-options", {
          headers: { origin, ...headers },
        })
      ).status,
      403,
    );
  const lost = device("owner.test");
  const first = await enrollment(lost, setup);
  assert.equal((await first("credential")).status, 500);
  await lab.restart();
  const second = await enrollment(lost, setup);
  assert.equal((await second("committed")).status, 500);
  await lab.restart();
  assert.equal((await handoff(ticket)).status, 403);
  const signedIn = await login(lost);
  assert.equal(signedIn.status, 200);
  const old = cookieOf(signedIn);
  const issued = await codes(old);
  assert.equal(issued.status, 200);
  const values = await issued.json();
  assert.equal(new Set(values).size, 10);
  const recovery = { "x-recovery": values[0] };
  const phones = [device("owner.test"), device("owner.test")];
  const crash = await enrollment(phones[0], recovery);
  assert.equal((await crash("credential")).status, 500);
  await lab.restart();
  assert.equal((await login(lost)).status, 200);
  assert.ok((await login(phones[0])).status >= 400);
  const pending = [await enrollment(phones[0], recovery), await enrollment(phones[1], recovery)];
  const result = await Promise.all(pending.map((finish) => finish()));
  const statuses = result.map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 204).length, 1, statuses.join());
  assert.ok(statuses.every((s) => [204, 403].includes(s)));
  await lab.restart();
  for (const value of values.slice(0, 2))
    assert.equal(
      (
        await send("/api/auth/passkey/generate-register-options", {
          headers: { origin, "x-recovery": value },
        })
      ).status,
      403,
    );
  assert.equal((await codes(old)).status, 403);
  assert.ok((await login(lost)).status >= 400);
  const winner = statuses.indexOf(204);
  assert.ok((await login(phones[1 - winner])).status >= 400);
  const fresh = await login(phones[winner]);
  assert.equal(fresh.status, 200);
  const replacement = await codes(cookieOf(fresh));
  assert.equal(replacement.status, 200);
  const finalPhone = device("owner.test");
  const replace = await enrollment(finalPhone, { "x-recovery": (await replacement.json())[0] });
  assert.equal((await replace("committed")).status, 500);
  await lab.restart();
  assert.equal((await codes(cookieOf(fresh))).status, 403);
  assert.ok((await login(phones[winner])).status >= 400);
  assert.equal((await login(finalPhone)).status, 200);
  await lab.stop();
});

const together = { "x-lab-meet": "credential" };

test("two passkey claims verified at the same time make one owner", async () => {
  const lab = await installation();
  const { handoff, enrollment, login } = passkeyFlow(lab);
  const setup = { cookie: cookieOf(await handoff(ticket)) };
  const phones = [device("owner.test"), device("owner.test")];
  const finish = [await enrollment(phones[0], setup), await enrollment(phones[1], setup)];
  const statuses = (await Promise.all(finish.map((done) => done("", together)))).map(
    (r) => r.status,
  );
  assert.deepEqual(statuses.toSorted(), [204, 403]);
  await lab.restart();
  const winner = statuses.indexOf(204);
  assert.equal((await login(phones[winner])).status, 200);
  assert.ok((await login(phones[1 - winner])).status >= 400);
  await lab.stop();
});

test("one recovery code verified twice at the same time works once", async () => {
  const lab = await installation();
  const { handoff, codes, enrollment, login } = passkeyFlow(lab);
  const lost = device("owner.test");
  const claim = await enrollment(lost, { cookie: cookieOf(await handoff(ticket)) });
  assert.equal((await claim()).status, 204);
  const cookie = cookieOf(await login(lost));
  const [code] = await (await codes(cookie)).json();
  const phones = [device("owner.test"), device("owner.test")];
  const finish = [];
  for (const phone of phones) finish.push(await enrollment(phone, { "x-recovery": code }));
  const statuses = (await Promise.all(finish.map((done) => done("", together)))).map(
    (r) => r.status,
  );
  assert.deepEqual(statuses.toSorted(), [204, 403]);
  await lab.restart();
  const winner = statuses.indexOf(204);
  assert.equal((await login(phones[winner])).status, 200);
  assert.ok((await login(phones[1 - winner])).status >= 400);
  assert.ok((await login(lost)).status >= 400);
  assert.equal((await codes(cookie)).status, 403);
  await lab.stop();
});

test("a ticket used just before it expires still leaves time to finish setup", async () => {
  const lab = await installation();
  const { send, handoff, codes, enrollment, login } = passkeyFlow(lab);
  const later = (ms) => ({ "x-lab-later": String(ms) });
  const setup = { cookie: cookieOf(await handoff(ticket, later(290_000))) };
  const offer = (ms) =>
    send("/api/auth/passkey/generate-register-options", {
      headers: { origin, ...setup, ...later(ms) },
    });
  assert.equal((await offer(310_000)).status, 200);
  assert.equal((await offer(600_000)).status, 403);
  const phone = device("owner.test");
  const claim = await enrollment(phone, { ...setup, ...later(310_000) });
  assert.equal((await claim()).status, 204);
  // New recovery codes need a sign-in from the last five minutes, not only a live session.
  const cookie = cookieOf(await login(phone));
  assert.equal((await codes(cookie, later(300_001))).status, 403);
  assert.equal((await codes(cookie)).status, 200);
  await lab.stop();
});

// ---- 5. A lost installer ticket ----
test("a new installer ticket replaces one whose exchange got lost, until there is an owner", async () => {
  const lab = await installation();
  const { send, handoff, enrollment, login } = passkeyFlow(lab);
  const fresh = () => ({ ticket: crypto.randomUUID(), expires: Date.now() + 300_000 });
  const offer = (cookie) =>
    send("/api/auth/passkey/generate-register-options", { headers: { origin, cookie } });
  const lost = await handoff(ticket);
  assert.equal(lost.status, 204);
  const held = cookieOf(lost);
  // A ceremony that whoever has the lost cookie already started.
  const stale = await enrollment(device("owner.test"), { cookie: held });

  // The same ticket again changes nothing, whatever expiry comes with it.
  await lab.restart({ ticket, expires: Date.now() + 900_000 });
  assert.equal((await handoff(ticket)).status, 403);
  assert.equal((await offer(held)).status, 200);

  const second = fresh();
  await lab.restart(second);
  assert.equal((await handoff(ticket)).status, 403);
  assert.equal((await offer(held)).status, 403);
  assert.equal((await stale()).status, 403);

  // One that ran out unused is replaced too, and going back to an earlier one doesn't bring it back.
  assert.equal((await handoff(second.ticket, { "x-lab-later": "300001" })).status, 403);
  const third = fresh();
  await lab.restart(third);
  // The object starts, and so reads its ticket, at its first request.
  assert.equal((await handoff("unknown")).status, 403);
  await lab.restart(second);
  assert.equal((await handoff(second.ticket)).status, 403);
  await lab.restart(third);
  const setup = { cookie: cookieOf(await handoff(third.ticket)) };
  const phone = device("owner.test");
  assert.equal((await (await enrollment(phone, setup))()).status, 204);

  const late = fresh();
  await lab.restart(late);
  assert.equal((await handoff(late.ticket)).status, 403);
  assert.equal((await login(phone)).status, 200);
  await lab.stop();
});

test("a ticket digest that is missing or malformed lets nobody in, and a good one still works after", async () => {
  const lab = await installation();
  const { handoff } = passkeyFlow(lab);
  for (const digest of ["", "short", undefined]) {
    await lab.restart({ digest, expires: Date.now() + 300_000 });
    for (const value of [ticket, "", "short"])
      assert.equal((await handoff(value)).status, 403, `${digest} / ${value}`);
  }
  await lab.restart({ ticket, expires: Date.now() + 300_000 });
  assert.equal((await handoff(ticket)).status, 204);
  await lab.stop();
});

test("a start without a usable ticket digest leaves a setup under way alone", async () => {
  const lab = await installation();
  const { send, handoff, enrollment, login } = passkeyFlow(lab);
  const setup = { cookie: cookieOf(await handoff(ticket)) };
  const phone = device("owner.test");
  const finish = await enrollment(phone, setup);
  for (const digest of [undefined, "", "short", "A".repeat(64)]) {
    await lab.restart({ digest, expires: Date.now() + 300_000 });
    const offer = await send("/api/auth/passkey/generate-register-options", {
      headers: { origin, ...setup },
    });
    assert.equal(offer.status, 200, String(digest));
  }
  // The challenge from before the restarts still counts too.
  assert.equal((await finish()).status, 204);
  assert.equal((await login(phone)).status, 200);
  await lab.stop();
  assert.equal(lab.stored(`SELECT * FROM ${PREFIX}tickets`).length, 1);
});

test("a start without a usable ticket digest leaves an unused ticket good", async () => {
  const lab = await installation();
  const { handoff } = passkeyFlow(lab);
  // The object reads its ticket at its first request.
  assert.equal((await handoff("unknown")).status, 403);
  for (const digest of [undefined, "", "short"]) {
    await lab.restart({ digest, expires: Date.now() + 300_000 });
    assert.equal((await handoff("unknown")).status, 403);
  }
  assert.equal((await handoff(ticket)).status, 204);
  await lab.stop();
});

test("a ticket without a usable expiry lets nobody in, cancels nothing and isn't used up", async () => {
  const lab = await installation();
  const { send, handoff } = passkeyFlow(lab);
  const setup = { cookie: cookieOf(await handoff(ticket)) };
  const next = crypto.randomUUID();
  for (const expires of ["soon", "", null]) {
    await lab.restart({ ticket: next, expires });
    assert.equal((await handoff(next)).status, 403, String(expires));
    const offer = await send("/api/auth/passkey/generate-register-options", {
      headers: { origin, ...setup },
    });
    assert.equal(offer.status, 200, String(expires));
  }
  await lab.restart({ ticket: next, expires: Date.now() + 300_000 });
  assert.equal((await handoff(next)).status, 204);
  await lab.stop();
});

test("an object that never had a usable ticket digest refuses setup without an error", async () => {
  for (const digest of [undefined, "", "short"]) {
    const lab = await installation();
    // The object first starts at its first request, so it has only ever seen this digest.
    await lab.restart({ digest, expires: Date.now() + 300_000 });
    const { send, handoff } = passkeyFlow(lab);
    assert.equal((await handoff(ticket)).status, 403, String(digest));
    const cookie = "__Host-setup=made-up";
    for (const path of ["generate-register-options", "verify-registration"]) {
      const method = path.startsWith("generate") ? "GET" : "POST";
      const response = await send(`/api/auth/passkey/${path}`, {
        method,
        headers: { origin, cookie },
      });
      assert.equal(response.status, 403, `${digest} / ${path}`);
    }
    await lab.stop();
    assert.equal(lab.stored(`SELECT * FROM ${PREFIX}tickets`).length, 0);
  }
});

// ---- 6. Limits on strangers ----
test("a network is one IPv4 address or one IPv6 /64", () => {
  assert.equal(network("203.0.113.7"), "203.0.113.7");
  assert.equal(network("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(network("2001:db8:0:1::5"), network("2001:0db8:0:1:ffff:1:2:3"));
  assert.notEqual(network("2001:db8:0:1::5"), network("2001:db8:0:2::5"));
  assert.equal(network("::1"), "0:0:0:0::/64");
  assert.equal(network("2001:db8:0:1:0:0:203.0.113.7"), network("2001:db8:0:1::5"));
  // Outside Cloudflare anyone can send this header, so nonsense must not throw or make a key of its own.
  for (const bad of [null, "", "x", "1:2:3:4:5::6:7:8:9", "1::2::3", "g::1", "1:2:3", "999.1.1.1"])
    assert.equal(network(bad), "unknown", String(bad));
});

test("a stranger who uses up the limit can't lock the owner out, across a restart", async () => {
  const lab = await installation({ ...LOOSE, challenge: { window: 600, max: 3 } });
  const { codes, enrollment, ask, login, claimed, listed } = passkeyFlow(lab);
  const phone = device("owner.test");
  const cookie = await claimed(phone);
  const [code] = await (await codes(cookie)).json();
  const stranger = from("203.0.113.7");
  for (let i = 0; i < 3; i++) assert.equal((await ask(stranger)).status, 200);
  await lab.restart();
  const refused = await ask(stranger);
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  // The owner elsewhere signs in, an open session keeps working, and a recovery code works even from the same address.
  assert.equal((await login(phone, from("198.51.100.2"))).status, 200);
  assert.equal((await listed(cookie)).status, 200);
  const next = device("owner.test");
  const recover = await enrollment(next, { "x-recovery": code, ...stranger });
  assert.equal((await recover()).status, 204);
  assert.equal((await login(next, from("198.51.100.2"))).status, 200);
  await lab.stop();
});

test("strangers from many addresses can't fill the storage or push out a recovery", async () => {
  const lab = await installation({ ...LOOSE, pending: 5, networks: 8 });
  const { codes, enrollment, ask, answer, login, claimed } = passkeyFlow(lab);
  const phone = device("owner.test");
  const [code] = await (await codes(await claimed(phone))).json();
  const next = device("owner.test");
  const recover = await enrollment(next, { "x-recovery": code });
  const early = await ask();
  for (let i = 0; i < 30; i++) assert.equal((await ask(from(`203.0.113.${i}`))).status, 200);
  // The price: a sign-in that five newer ones overtook starts again, and then works.
  assert.equal((await answer(phone, early)).status, 400);
  assert.equal((await login(phone)).status, 200);
  for (let i = 0; i < 30; i++) await ask(from(`203.0.113.${i}`));
  assert.equal((await recover()).status, 204);
  assert.equal((await login(next)).status, 200);
  for (let i = 0; i < 30; i++) await ask(from(`203.0.113.${i}`));
  await lab.stop();
  assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}verification`)[0].n, 5);
  assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}limits`)[0].n, 8);
});

test("a flood from many addresses can't reset the limit on passwords over all of them", async () => {
  const lab = await installation({
    ...LOOSE,
    installation: { window: 600, max: 3 },
    networks: 5,
  });
  const at = lab.at("separate");
  assert.equal((await at.claim(from("198.51.100.1"))).status, 200);
  for (let i = 0; i < 2; i++)
    assert.equal((await at.signIn("wrong password", from(`198.51.100.${i + 2}`))).status, 401);
  assert.equal((await at.signIn("wrong password", from("198.51.100.9"))).status, 429);
  for (let i = 0; i < 20; i++)
    await at.auth("/passkey/generate-authenticate-options", undefined, from(`203.0.113.${i}`));
  assert.equal((await at.signIn("wrong password", from("198.51.100.10"))).status, 429);
  await lab.stop();
});

test("a sign-in challenge allows one check, right or wrong", async () => {
  const lab = await installation();
  const { send, ask, claimed } = passkeyFlow(lab);
  const phone = device("owner.test");
  await claimed(phone);
  const post = (cookie, response) =>
    send("/api/auth/passkey/verify-authentication", {
      method: "POST",
      headers: { origin, "content-type": "application/json", cookie },
      body: JSON.stringify({ response }),
    });
  const asked = await ask();
  const right = phone.sign(await asked.json());
  const signature = Buffer.from(right.response.signature, "base64url");
  signature[signature.length - 1] ^= 1;
  const wrong = {
    ...right,
    response: { ...right.response, signature: signature.toString("base64url") },
  };
  assert.equal((await post(cookieOf(asked), wrong)).status, 401);
  const again = await post(cookieOf(asked), right);
  assert.deepEqual([again.status, (await again.json()).code], [400, "CHALLENGE_NOT_FOUND"]);

  const next = await ask();
  const answer = phone.sign(await next.json());
  const statuses = await Promise.all(
    Array.from({ length: 8 }, async () => (await post(cookieOf(next), answer)).status),
  );
  assert.deepEqual(statuses.toSorted(), [200, ...Array(7).fill(400)]);
  await lab.stop();
});

test("a recovery code works in a browser that is still signed in", async () => {
  const lab = await installation();
  const { codes, enrollment, login, listed, claimed } = passkeyFlow(lab);
  const lost = device("owner.test");
  const cookie = await claimed(lost);
  const [first] = await (await codes(cookie)).json();
  // Signed in too long ago to add a passkey, which is when a code is needed.
  const late = { "x-lab-later": "300001" };
  const next = device("owner.test");
  const recover = await enrollment(next, { "x-recovery": first, cookie, ...late });
  assert.equal((await recover()).status, 204);
  assert.equal((await listed(cookie)).status, 403);
  assert.ok((await login(lost)).status >= 400);
  assert.equal((await login(next)).status, 200);
  await lab.stop();
});

test("wrong codes and tickets write nothing, and never stop the right code", async () => {
  const lab = await installation({ ...LOOSE, challenge: { window: 600, max: 3 } });
  const { send, codes, enrollment, handoff, login, claimed } = passkeyFlow(lab);
  const [code] = await (await codes(await claimed(device("owner.test")))).json();
  const guess = (method, path, body) =>
    send(path, {
      method,
      headers: { origin, "x-recovery": crypto.randomUUID(), ...from("203.0.113.7") },
      body,
    });
  const tables = ["limits", "verification", "session", "passkey", "codes"];
  const sizes = () =>
    tables.map((name) => lab.stored(`SELECT count(*) AS n FROM ${PREFIX}${name}`)[0].n);
  await lab.stop();
  const before = sizes();
  await lab.restart();
  for (let i = 0; i < 40; i++) {
    const answers = [
      await guess("GET", "/api/auth/passkey/generate-register-options"),
      await guess("POST", "/api/auth/passkey/verify-registration", "{}"),
      await handoff(crypto.randomUUID()),
    ];
    assert.deepEqual(
      answers.map((r) => r.status),
      [403, 403, 403],
    );
  }
  await lab.stop();
  assert.deepEqual(sizes(), before);
  await lab.restart();
  const next = device("owner.test");
  const recover = await enrollment(next, { "x-recovery": code, ...from("203.0.113.7") });
  assert.equal((await recover()).status, 204);
  assert.equal((await login(next)).status, 200);
  await lab.stop();
});

test("a stranger's slow, oversized or broken sign-in holds nothing", async () => {
  const lab = await installation();
  const { send, login, claimed } = passkeyFlow(lab);
  const phone = device("owner.test");
  await claimed(phone);
  const post = (body, more = {}) =>
    send("/api/auth/passkey/verify-authentication", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body,
      ...more,
    });
  let finish;
  const slow = post(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        finish = () => {
          controller.enqueue(new TextEncoder().encode("}"));
          controller.close();
        };
      },
    }),
    { duplex: "half" },
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await login(phone)).status, 200);
  finish();
  assert.equal((await slow).status, 400);
  assert.equal((await post("x".repeat(20_000))).status, 413);
  for (const body of ["", "nonsense", "null", "1", "{}"])
    assert.equal((await post(body)).status, 400);
  await lab.stop();
});

// ---- 7. Several passkeys ----
test("a second device signs in, and removing the lost one ends all it could use", async () => {
  const lab = await installation();
  const { codes, enrollment, login, listed, remove, claimed, send } = passkeyFlow(lab);
  const [phone, laptop] = [device("owner.test"), device("owner.test")];
  const first = await claimed(phone);
  const late = { "x-lab-later": "300001" };
  // Adding needs a recent sign-in, and nothing else opens it.
  for (const headers of [{}, { cookie: first, ...late }])
    assert.equal(
      (
        await send("/api/auth/passkey/generate-register-options", {
          headers: { origin, ...headers },
        })
      ).status,
      403,
    );
  const add = await enrollment(laptop, { cookie: first }, "  Laptop  ");
  assert.equal((await add("credential")).status, 500);
  await lab.restart();
  assert.ok((await login(laptop)).status >= 400);
  const again = await enrollment(laptop, { cookie: first }, "  Laptop  ");
  assert.equal((await again("committed")).status, 500);
  await lab.restart();
  // Adding ends nothing: the first device and its session go on.
  const second = cookieOf(await login(laptop));
  assert.equal((await login(phone)).status, 200);
  const devices = await (await listed(second)).json();
  assert.deepEqual(
    devices.map(({ name, current }) => [name, current]),
    [
      [null, false],
      ["Laptop", true],
    ],
  );
  // The same passkey can't be added twice.
  assert.equal((await (await enrollment(laptop, { cookie: second }))()).status, 409);
  assert.equal((await login(laptop)).status, 200);

  // The lost phone was still signed in and had just made the recovery codes.
  const [stolen] = await (await codes(first)).json();
  const lost = devices[0].id;
  assert.equal((await remove(second, lost, late)).status, 403);
  assert.equal((await remove("", lost)).status, 403);
  assert.equal((await remove(second, "unknown")).status, 404);
  const removed = await remove(second, lost);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { codes: 0 });
  await lab.restart();
  assert.ok((await login(phone)).status >= 400);
  assert.equal((await listed(first)).status, 403);
  assert.equal((await codes(first)).status, 403);
  assert.equal(
    (
      await send("/api/auth/passkey/generate-register-options", {
        headers: { origin, "x-recovery": stolen },
      })
    ).status,
    403,
  );
  assert.equal((await listed(second)).status, 200);
  // The last one stays, or nobody could sign in.
  assert.equal((await remove(second, devices[1].id)).status, 409);
  assert.equal((await login(laptop)).status, 200);
  await lab.stop();
});

test("codes from a device that stays survive removing another, and recovery removes them all", async () => {
  const lab = await installation();
  const { codes, enrollment, login, listed, remove, claimed } = passkeyFlow(lab);
  const phones = [device("owner.test"), device("owner.test"), device("owner.test")];
  const cookie = await claimed(phones[0]);
  for (const phone of phones.slice(1))
    assert.equal((await (await enrollment(phone, { cookie }))()).status, 204);
  const [code] = await (await codes(cookie)).json();
  const devices = await (await listed(cookie)).json();
  assert.equal(devices.length, 3);
  assert.deepEqual(await (await remove(cookie, devices[2].id)).json(), { codes: 10 });
  const next = device("owner.test");
  assert.equal((await (await enrollment(next, { "x-recovery": code }))()).status, 204);
  await lab.restart();
  for (const phone of phones) assert.ok((await login(phone)).status >= 400);
  assert.equal((await listed(cookie)).status, 403);
  const left = await (await listed(cookieOf(await login(next)))).json();
  assert.equal(left.length, 1);
  await lab.stop();
});

test("removing a device beats a sign-in or an enrollment it has under way", async () => {
  const lab = await installation();
  const { enrollment, ask, answer, login, listed, remove, claimed } = passkeyFlow(lab);
  const [keep, lost, planted] = [device("owner.test"), device("owner.test"), device("owner.test")];
  const cookie = await claimed(keep);
  const pause = () => new Promise((resolve) => setTimeout(resolve, 300));
  const lostId = async () => (await (await listed(cookie)).json()).find((d) => !d.current).id;
  const release = { "x-lab-meet": "removed" };

  assert.equal((await (await enrollment(lost, { cookie }))()).status, 204);
  const signingIn = answer(lost, await ask(), { "x-lab-meet": "signed in" });
  await pause();
  assert.equal((await remove(cookie, await lostId(), release)).status, 200);
  const late = await signingIn;
  assert.equal(late.status, 401);
  assert.equal(late.headers.get("set-cookie"), null);

  assert.equal((await (await enrollment(lost, { cookie }))()).status, 204);
  const theirs = cookieOf(await login(lost));
  const adding = (await enrollment(planted, { cookie: theirs }))("", {
    "x-lab-meet": "credential",
  });
  await pause();
  // Until it is confirmed, a passkey being enrolled doesn't sign in.
  assert.equal((await login(planted)).status, 401);
  assert.equal((await remove(cookie, await lostId(), release)).status, 200);
  assert.equal((await adding).status, 403);
  assert.equal((await login(planted)).status, 401);
  assert.equal((await (await listed(cookie)).json()).length, 1);
  await lab.stop();
  for (const [table, rows] of [
    ["passkey", 1],
    ["signins", 1],
    ["session", 1],
  ])
    assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}${table}`)[0].n, rows, table);
});

test("a device removed while it asks for the list doesn't get it", async () => {
  const lab = await installation();
  const { enrollment, login, listed, remove, claimed } = passkeyFlow(lab);
  const [keep, lost] = [device("owner.test"), device("owner.test")];
  const cookie = await claimed(keep);
  assert.equal((await (await enrollment(lost, { cookie }))()).status, 204);
  const theirs = cookieOf(await login(lost));
  const { id } = (await (await listed(cookie)).json()).find((d) => !d.current);
  // The lost device's session has been looked up when the other one removes it.
  const asking = listed(theirs, { "x-lab-meet": "session" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await remove(cookie, id, { "x-lab-meet": "removed" })).status, 200);
  const answer = await asking;
  assert.equal(answer.status, 403);
  assert.equal(await answer.text(), "");
  await lab.stop();
});

test("two devices removing each other at the same time leave one that works", async () => {
  const lab = await installation();
  const { enrollment, login, listed, remove, claimed } = passkeyFlow(lab);
  const phones = [device("owner.test"), device("owner.test")];
  const cookies = [await claimed(phones[0])];
  assert.equal((await (await enrollment(phones[1], { cookie: cookies[0] }))()).status, 204);
  cookies.push(cookieOf(await login(phones[1])));
  const [a, b] = await (await listed(cookies[0])).json();
  // Both have had their session looked up before either removes anything.
  const meet = { "x-lab-meet": "session" };
  const statuses = (
    await Promise.all([remove(cookies[0], b.id, meet), remove(cookies[1], a.id, meet)])
  ).map((r) => r.status);
  assert.deepEqual(statuses.toSorted(), [200, 403]);
  const signIns = [];
  for (const phone of phones) signIns.push((await login(phone)).status);
  assert.equal(signIns.filter((status) => status === 200).length, 1, signIns.join());
  await lab.stop();
});

// ---- 8. Open chats end with their session ----
/** Waits until `check` holds, and fails with `what` when it doesn't in time. */
async function until(what, check, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Not in time: ${what}`);
}
const signedOut = (chat, ms) => until("the chat closes with 4401", () => chat.closed === 4401, ms);

test("only the owner's session opens a chat, and signing out closes that session's chats alone", async () => {
  const lab = await installation();
  const at = lab.at("separate");
  const phone = cookieOf(await at.claim());
  const laptop = cookieOf(await at.signIn());
  assert.equal((await at.chat("")).status, 401);
  assert.equal((await at.chat(phone, { headers: { origin: "https://wrong.test" } })).status, 403);
  // Whose chat it is, is the Worker's word and not the client's.
  const claimsOther = { headers: { "x-mipi-session": "someone else's" } };
  const phones = [await at.chat(phone), await at.chat(phone, claimsOther)];
  const other = await at.chat(laptop);
  for (const chat of [...phones, other]) {
    assert.equal(chat.status, 101);
    await until("the first snapshot", () => chat.events.length > 0);
  }
  // Which session a chat belongs to must outlast the agent's memory.
  await lab.hibernate();
  assert.equal((await at.auth("/sign-out", {}, { cookie: phone })).status, 200);
  for (const chat of phones) await signedOut(chat);
  assert.equal((await at.chat(phone)).status, 401);
  assert.equal(other.closed, undefined);
  assert.equal((await at.chat(laptop)).status, 101);
  await lab.stop();
  assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}ended`, "owner")[0].n, 0);
});

test("removing a device and recovering close the chats they sign out", async () => {
  const lab = await installation();
  const { codes, enrollment, login, listed, remove, claimed } = passkeyFlow(lab);
  const { chat } = lab.at("lifecycle");
  const [keep, lost, next] = [device("owner.test"), device("owner.test"), device("owner.test")];
  const cookie = await claimed(keep);
  assert.equal((await (await enrollment(lost, { cookie }))()).status, 204);
  const mine = await chat(cookie);
  const theirs = await chat(cookieOf(await login(lost)));
  assert.deepEqual([mine.status, theirs.status], [101, 101]);
  const { id } = (await (await listed(cookie)).json()).find((d) => !d.current);
  assert.equal((await remove(cookie, id)).status, 200);
  await signedOut(theirs);
  assert.equal(mine.closed, undefined);
  const [code] = await (await codes(cookie)).json();
  assert.equal((await (await enrollment(next, { "x-recovery": code }))()).status, 204);
  await signedOut(mine);
  await lab.stop();
});

test("a chat closes when its session runs out, with no request to notice it", async () => {
  const lab = await installation({ ...LOOSE, session: 3 });
  const at = lab.at("separate");
  const chat = await at.chat(cookieOf(await at.claim()));
  assert.equal(chat.status, 101);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(chat.closed, undefined);
  await signedOut(chat);
  await lab.stop();
});

test("a crash right after a session ended still closes its chats, with no request to wake sign-in", async (t) => {
  await t.test("Better Auth ended it, at sign-out", async () => {
    const lab = await installation();
    const at = lab.at("separate");
    const cookie = cookieOf(await at.claim());
    const chat = await at.chat(cookie);
    const stop = { cookie, "x-lab-stop": "signed out" };
    assert.equal((await at.auth("/sign-out", {}, stop)).status, 500);
    await signedOut(chat, 15_000);
    await lab.stop();
  });
  await t.test("MiPi ended it, by removing the device", async () => {
    const lab = await installation();
    const { enrollment, login, listed, remove, claimed } = passkeyFlow(lab);
    const [keep, lost] = [device("owner.test"), device("owner.test")];
    const cookie = await claimed(keep);
    assert.equal((await (await enrollment(lost, { cookie }))()).status, 204);
    const chat = await lab.at("lifecycle").chat(cookieOf(await login(lost)));
    const { id } = (await (await listed(cookie)).json()).find((d) => !d.current);
    assert.equal((await remove(cookie, id, { "x-lab-stop": "removed" })).status, 500);
    await signedOut(chat, 15_000);
    await lab.stop();
  });
});

test("an agent that can't be reached is asked again until the chats are closed", async () => {
  const lab = await installation();
  const at = lab.at("separate");
  const lost = cookieOf(await at.claim());
  const cookie = cookieOf(await at.signIn());
  const chat = await at.chat(lost);
  assert.equal((await at.admin(cookie, "deafen", 2)).status, 200);
  assert.equal((await at.auth("/sign-out", {}, { cookie: lost })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(chat.closed, undefined, "the first try failed");
  await signedOut(chat, 15_000);
  await lab.stop();
  assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}ended`, "owner")[0].n, 0);
});

test("a chat still opening when its session ends doesn't open", async () => {
  const lab = await installation();
  const at = lab.at("separate");
  const cookie = cookieOf(await at.claim());
  // The session was checked, and it ends before the agent has the socket: nothing to close at that moment.
  const opening = at.chat(cookie, { headers: { "x-lab-wait": "1000" } });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await at.auth("/sign-out", {}, { cookie })).status, 200);
  assert.equal((await opening).status, 401);
  await lab.stop();
});

test("the alarm waits for the next session to run out, and is gone when none is left", async () => {
  const lab = await installation();
  const at = lab.at("separate");
  const alarm = async () => (await at.send("/alarm")).json();
  const first = cookieOf(await at.claim());
  const expiry = await alarm();
  assert.ok(expiry > Date.now() + 86_400_000, "set for when the session runs out");
  // A stranger's sign-out ends nothing, so it changes nothing.
  await at.auth("/sign-out", {}, { cookie: "" });
  assert.equal(await alarm(), expiry);
  const second = cookieOf(await at.signIn());
  assert.equal((await at.auth("/sign-out", {}, { cookie: first })).status, 200);
  await until("no retry is left behind", async () => (await alarm()) > Date.now() + 86_400_000);
  assert.equal((await at.auth("/sign-out", {}, { cookie: second })).status, 200);
  // Within the second after which the retry would have run anyway.
  await until("no alarm is left", async () => (await alarm()) === null, 700);
  await lab.stop();
});

test("a client that ignores the close can't use the chat any more", async () => {
  const lab = await installation();
  const at = lab.at("separate");
  const lost = cookieOf(await at.claim());
  const cookie = cookieOf(await at.signIn());
  const chat = await at.chat(lost, { polite: false });
  const other = await at.chat(cookie);
  const rename = (ownerName, from = chat) =>
    from.send({
      type: "settings.update",
      requestId: crypto.randomUUID(),
      ownerProfile: { ownerName, timeZone: "Asia/Tokyo" },
    });
  const profile = async () => {
    const look = await at.chat(cookie);
    look.send({ type: "options.list", requestId: "profile" });
    const answer = () => look.events.find((event) => event.requestId === "profile");
    await until("the options", answer);
    look.end();
    return answer().options.ownerProfile;
  };
  // A new installation sets no name or time zone (MDIST-6): they are the owner's settings.
  assert.deepEqual(await profile(), { ownerName: "Owner", timeZone: "UTC" });
  rename("Before");
  await until("the name changes", async () => (await profile()).ownerName === "Before");
  assert.equal((await at.auth("/sign-out", {}, { cookie: lost })).status, 200);
  await signedOut(chat);
  const seen = chat.events.length;
  rename("After");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal((await profile()).ownerName, "Before");
  // The next message starts the agent again, which then has the socket from storage and not from memory.
  await lab.hibernate();
  rename("After");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal((await profile()).ownerName, "Before");
  // Every open chat is told of a change like this one, but not this chat.
  rename("Third", other);
  await until("the other chat hears of it", () =>
    other.events.some(
      ({ type, options }) =>
        type === "options.updated" && options.ownerProfile?.ownerName === "Third",
    ),
  );
  assert.equal(chat.events.length, seen, "and it is sent nothing");
  chat.end();
  await lab.stop();
});

// ---- 9. The agent refuses to start ----
test("while the agent refuses its data, the owner signs in, sees why and restores a backup", async () => {
  const lab = await installation();
  const at = lab.at("separate");
  const before = cookieOf(await at.claim());
  await at.admin(before, "note", "in the backup");
  const saved = await backup(at, before);
  await at.admin(before, "outdate");
  await lab.restart();

  const { result } = await at.admin(before, "adminStatus");
  assert.equal(result.state.kind, "refused");
  assert.match(result.state.reason, /newer than this build/);
  assert.equal((await at.chat(before)).status, 503);
  // Nobody else gets as far as that answer, and the installation can't be claimed again.
  assert.equal((await at.chat("")).status, 401);
  assert.equal((await at.admin("", "adminStatus")).status, 401);
  assert.equal(await codeOf(await at.claim()), "CLAIMED");
  const signedIn = await at.signIn();
  assert.equal(signedIn.status, 200);
  const cookie = cookieOf(signedIn);
  assert.equal((await at.auth("/sign-out", {}, { cookie: before })).status, 200);
  assert.equal((await at.admin(before, "adminStatus")).status, 401);

  for (const step of [
    ["restoreBegin", saved.header, saved.confirm],
    ["restoreRows", saved.rows],
    ["restoreEnd", saved.counts],
  ]) {
    const answer = await at.admin(cookie, ...step);
    assert.equal(answer.status, 200, `${step[0]}: ${answer.error}`);
  }
  assert.equal((await at.admin(cookie, "adminStatus")).result.state.kind, "open");
  assert.equal((await at.admin(cookie, "note")).result, "in the backup");
  assert.equal((await at.chat(cookie)).status, 101);
  await lab.stop();
  assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}ended`, "owner")[0].n, 0);
});
