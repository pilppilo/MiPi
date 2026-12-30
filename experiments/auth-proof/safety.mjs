// Local proof of restore, first-claim and rate-limit safety (MDIST-34). Deploys nothing.
//   node --test safety.mjs
import { createHash } from "node:crypto";
import { setupLink, acceptSetupLink } from "./handoff.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getMigrations } from "better-auth/db/migration";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { origin } from "./auth.mjs";
import { device } from "./device.mjs";
import { MODEL_TABLES, PREFIX, models, passkeys } from "./owner.mjs";

const root = mkdtempSync(join(tmpdir(), "mdist-safety-"));
const ticket = crypto.randomUUID();
const installer = crypto.randomUUID();
const secret = crypto.randomUUID();
const owner = { name: "Example Owner", email: "owner@example.test", password: crypto.randomUUID() };
const LOOSE = {
  address: { window: 60, max: 1000 },
  installation: { window: 60, max: 1000 },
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

const labs = new Set();
after(async () => {
  for (const lab of labs) await lab.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** One installation on disk. `restart` stops workerd and starts it on the same files. */
async function installation(limits = LOOSE) {
  const files = mkdtempSync(join(root, "lab-"));
  const expires = Date.now() + 300000;
  let mf, base;
  const start = async () => {
    mf = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        modules: true,
        script: bundle.outputFiles[0].text,
        compatibilityDate: "2026-09-23",
        resourcePersistencePath: files,
        durableObjects: {
          FLOW: { className: "Lifecycle", useSQLite: true },
          AUTH: { className: "OwnerAuth", useSQLite: true },
          AGENT: { className: "Agent", useSQLite: true },
          SHARED: { className: "SharedAgent", useSQLite: true },
        },
        bindings: {
          TICKET_HASH: createHash("sha256").update(ticket).digest("hex"),
          EXPIRES: expires,
          DDL: ddl,
          SECRET: secret,
          INSTALLER: installer,
          LIMITS: JSON.stringify(limits),
          MIPI_OWNER: "owner",
          MIPI_ENV: "production",
          MIPI_MODEL: "deepseek-v4.1-flash",
          MIPI_TIMEZONE: "America/Chicago",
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
    restart: async () => {
      await mf.dispose();
      await start();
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
  const enrollment = async (phone, headers) => {
    const offer = await send("/api/auth/passkey/generate-register-options", {
      headers: { origin, ...headers },
    });
    assert.equal(offer.status, 200, await offer.clone().text());
    const body = JSON.stringify({ response: phone.register(await offer.json()) });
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
  const login = async (phone) => {
    const ask = await send("/api/auth/passkey/generate-authenticate-options", {
      headers: { origin },
    });
    assert.equal(ask.status, 200);
    return send("/api/auth/passkey/verify-authentication", {
      method: "POST",
      headers: { origin, "content-type": "application/json", cookie: cookieOf(ask) },
      body: JSON.stringify({ response: phone.sign(await ask.json()) }),
    });
  };
  return { send, handoff, codes, enrollment, login };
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
  assert.ok(statuses.every((s) => [204, 403, 429].includes(s)));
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

test("two passkey claims verified at the same time, without the lab's lock, make one owner", async () => {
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

test("one recovery code verified twice at the same time, without the lab's lock, works once", async () => {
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
