import { browser } from "./browser.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { passkey } from "@better-auth/passkey";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { install, origin } from "./auth.mjs";

const dir = mkdtempSync(join(tmpdir(), "mdist-proof-"));
const owner = { name: "Example Owner", email: "owner@example.test", password: crypto.randomUUID() };
const installer = crypto.randomUUID(),
  secret = crypto.randomUUID();
const url = origin + "/api/auth";
const registration = "/sign-up/email",
  login = "/sign-in/email";
const key = { "x-installer": installer };
const cookie = (r) =>
  r.headers
    .getSetCookie()
    .map((x) => x.split(";")[0])
    .join("; ");
const request = (path, data, headers = {}) =>
  new Request(url + path, {
    method: data ? "POST" : "GET",
    headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(data),
  });
async function exercise(send, label) {
  const call = (...args) => send(request(...args));
  assert.equal((await call(registration, owner)).status, 403);
  assert.equal(
    (await call(registration, owner, { "x-installer": crypto.randomUUID() })).status,
    403,
  );
  const race = await Promise.all([call(registration, owner, key), call(registration, owner, key)]);
  assert.deepEqual(race.map((x) => x.status).sort(), [200, 409]);
  assert.equal(
    (await call(registration, { ...owner, email: "other@example.test" }, key)).status,
    409,
  );
  for (const foreign of [
    "https://untrusted.test",
    "http://tauri.localhost",
    "tauri://localhost",
    "https://tauri.localhost",
  ])
    assert.equal((await call(login, owner, { origin: foreign })).status, 403);
  assert.equal((await call(login, { ...owner, password: "invalid-password" })).status, 401);
  const cpu = process.cpuUsage(),
    start = performance.now();
  const result = await call(login, owner);
  const elapsed = performance.now() - start,
    usage = process.cpuUsage(cpu);
  console.log(label, "login wall ms", Math.round(elapsed));
  if (label === "Node") console.log("Node CPU ms", Math.round((usage.user + usage.system) / 1000));
  assert.equal(result.status, 200);
  for (const flag of ["Secure", "HttpOnly", "SameSite=Lax"])
    assert.ok(result.headers.get("set-cookie").includes(flag));
  const headers = { cookie: cookie(result) };
  assert.equal(
    (await (await call("/get-session", undefined, headers)).json()).user.email,
    owner.email,
  );
  console.log(label, "claim, race, origin, password and session passed");
  return headers;
}
let mf;
const databases = [];
try {
  const db = new DatabaseSync(join(dir, "local.sqlite"));
  databases.push(db);
  const migration = await getMigrations({ database: db, plugins: [passkey()] });
  const ddl = await migration.compileMigrations();
  await migration.runMigrations();
  let token;
  function local(database, signingKey) {
    database.exec("CREATE TABLE IF NOT EXISTS claim(id INTEGER PRIMARY KEY)");
    return install({
      betterAuth,
      database,
      secret: signingKey,
      installer,
      reserve: () => database.prepare("INSERT OR IGNORE INTO claim VALUES(1)").run().changes === 1,
      deliver: (value) => {
        token = value;
      },
      closeSockets: () => {},
    });
  }
  let a = local(db, secret);
  const headers = await exercise(a.handle, "Node");
  const second = new DatabaseSync(join(dir, "second.sqlite"));
  databases.push(second);
  second.exec(ddl);
  const b = local(second, crypto.randomUUID());
  assert.equal((await b.handle(request("/get-session", undefined, headers))).status, 200);
  assert.equal(await (await b.handle(request("/get-session", undefined, headers))).json(), null);
  assert.equal((await a.handle(request("/get-session", undefined, headers), false)).status, 403);
  db.close();
  const reopened = new DatabaseSync(join(dir, "local.sqlite"));
  databases.push(reopened);
  a = local(reopened, secret);
  assert.equal(
    (await (await a.handle(request("/get-session", undefined, headers))).json()).user.email,
    owner.email,
  );
  await a.auth.api.requestPasswordReset({ body: { email: owner.email } });
  assert.ok(token);
  const reset = { token, newPassword: crypto.randomUUID() };
  assert.equal((await a.handle(request("/reset-password", reset))).status, 200);
  assert.equal((await a.handle(request("/reset-password", reset))).status, 400);
  assert.equal(await (await a.handle(request("/get-session", undefined, headers))).json(), null);
  assert.equal((await a.handle(request(login, owner))).status, 401);
  assert.equal(
    (await a.handle(request(login, { ...owner, password: reset.newPassword }))).status,
    200,
  );
  console.log("Node restart, profile, simulated Access and offline reset passed");

  const bundle = await build({
    entryPoints: ["worker.mjs"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker"],
    external: ["node:*", "cloudflare:*"],
    minify: true,
  });
  const script = bundle.outputFiles[0].text;
  console.log("Worker bytes", bundle.outputFiles[0].contents.length, "imports", [
    ...new Set(script.match(/node:[a-z_]+/g)),
  ]);
  const run = () =>
    new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        modules: true,
        script,
        compatibilityDate: "2026-09-23",
        durableObjects: { AUTH: { className: "Profile", useSQLite: true } },
        resourcePersistencePath: join(dir, "objects"),
        bindings: { SECRET: secret, INSTALLER: installer, DDL: ddl },
      }),
    );
  mf = run();
  const send = async (r) =>
    mf.dispatchFetch(r.url, {
      headers: Object.fromEntries(r.headers),
      method: r.method,
      body: r.body ? await r.text() : undefined,
    });
  const workerHeaders = await exercise(send, "workerd");
  await mf.dispose();
  mf = run();
  assert.equal((await send(request(registration, owner, key))).status, 409);
  assert.equal(
    (await (await send(request("/get-session", undefined, workerHeaders))).json()).user.email,
    owner.email,
  );
  const socket = async (extra) =>
    mf.dispatchFetch(origin + "/socket", {
      headers: { upgrade: "websocket", origin, ...workerHeaders, ...extra },
    });
  assert.equal((await socket({ origin: "https://untrusted.test" })).status, 403);
  const ws = (await socket()).webSocket;
  ws.accept();
  const closed = new Promise((resolve) =>
    ws.addEventListener("close", (e) => {
      resolve(e.code);
      ws.close();
    }),
  );
  assert.equal((await send(request("/sign-out", {}, workerHeaders))).status, 200);
  const closeCode = await Promise.race([
    closed,
    new Promise((resolve) => setTimeout(resolve, 30000, "timeout").unref()),
  ]);
  console.log("Socket close", closeCode);
  assert.equal((await socket()).status, 401);
  await browser(send, { cookie: cookie(await send(request(login, owner))) });
  assert.equal(closeCode, 4401);
  console.log("workerd restart, socket revocation and reconnect denial passed");
} finally {
  await mf?.dispose();
  for (const db of databases) if (db.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
