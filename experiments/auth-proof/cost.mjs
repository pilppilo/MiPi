// What owner sign-in costs on Cloudflare's free plan (MDIST-34). See "Free plan cost" in README.md.
//   node cost.mjs                        runs every step locally; deploys nothing
//   node cost.mjs --deploy <account id>  deploys a throwaway Worker, measures it, deletes it
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { getMigrations } from "better-auth/db/migration";
import { passkey } from "@better-auth/passkey";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { origin } from "./auth.mjs";
import { profile } from "./benchmark-password.mjs";
import { device } from "./device.mjs";
import { eventsFrom, report } from "./cost-report.mjs";

const NAME = "mdist-34-auth-cost";
const PROFILE = "mdist-34";
const ROUNDS = 30;
const BURST = 10;
const COMPATIBILITY_DATE = "2026-09-23";

const here = dirname(fileURLToPath(import.meta.url));
const wranglerBin = join(here, "../../node_modules/wrangler/bin/wrangler.js");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const at = process.argv.indexOf("--deploy");
const account = at === -1 ? undefined : process.argv[at + 1];
if (at !== -1 && !/^[0-9a-f]{32}$/.test(account ?? "")) {
  console.error("Say which account: node cost.mjs --deploy <32-character account id>");
  process.exit(1);
}

const dir = mkdtempSync(join(tmpdir(), "mdist-cost-"));
const lab = crypto.randomUUID();
const installer = crypto.randomUUID();
const owner = { name: "Example Owner", email: "owner@example.test", password: crypto.randomUUID() };
const secrets = { LAB: lab, INSTALLER: installer, SECRET: crypto.randomUUID() };

// ---- Wrangler, always with its own sign-in, never the owner's usual one ----

const wranglerEnv = {
  ...process.env,
  CLOUDFLARE_ACCOUNT_ID: account,
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_OUTPUT_FILE_PATH: join(dir, "output.ndjson"),
};
// A token in the environment would win over the profile and could belong to another account.
for (const key of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"])
  delete wranglerEnv[key];
const wranglerArgs = (args) => [wranglerBin, ...args, "--profile", PROFILE, "--cwd", dir];
const wrangler = (args, stdio = "pipe") =>
  spawnSync(process.execPath, wranglerArgs(args), { env: wranglerEnv, stdio, encoding: "utf8" });

/** True or false when Cloudflare says so; anything unclear stops the run. */
function hasWorker(name) {
  const found = wrangler(["deployments", "list", "--name", name, "--json"]);
  if (found.status === 0) return true;
  if (/does not exist|10007/i.test(found.stdout + found.stderr)) return false;
  throw new Error(
    `Can't check account ${account}. Sign in with: wrangler auth create ${PROFILE}\n${found.stderr.trim()}`,
  );
}

async function confirmAccount() {
  for (const name of ["mipi", "mipi-staging"])
    if (hasWorker(name))
      throw new Error(`This account has a Worker named ${name}. Use a separate free account.`);
  if (hasWorker(NAME))
    throw new Error(`${NAME} is already there. Delete it first, then run again.`);
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await ask.question(
    `Deploy ${NAME} to account ${account}, measure it and delete it? Type yes: `,
  );
  ask.close();
  if (answer.trim() !== "yes") throw new Error("Nothing was deployed.");
}

// ---- The steps, the same locally and deployed ----

const samples = [];

async function measure(base, step, path, init = {}) {
  const url = new URL(base + path);
  url.searchParams.set("step", step);
  const headers = { origin, "x-lab": lab, "content-type": "application/json", ...init.headers };
  const started = performance.now();
  const response = await fetch(url, {
    method: init.body === undefined ? "GET" : "POST",
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  samples.push({ step, status: response.status, wall: performance.now() - started });
  return { status: response.status, text, cookies: response.headers.getSetCookie() };
}

const cookie = (...answers) => ({
  cookie: answers.flatMap(({ cookies }) => cookies.map((line) => line.split(";")[0])).join("; "),
});

async function steps(base) {
  const call = (step, path, init) => measure(base, step, path, init);
  const auth = (step, path, init) => call(step, "/api/auth" + path, init);
  const rounds = async (work) => {
    for (let n = 0; n < ROUNDS; n++) await work();
  };

  const claim = await auth("claim", "/sign-up/email", {
    body: owner,
    headers: { "x-installer": installer },
  });
  assert.equal(claim.status, 200, `The first claim failed: ${claim.status}`);

  // What each place allows. Failures here are results, not errors.
  for (const place of ["worker", "object"])
    for (const work of ["none", "pbkdf2", "scrypt", "scrypt-js"])
      await rounds(() => call(`${place} ${work}`, `/lab/${place}/${work}`));

  // Better Auth itself, in the object.
  await rounds(() => auth("sign-in", "/sign-in/email", { body: owner }));
  await rounds(() =>
    auth("wrong password", "/sign-in/email", { body: { ...owner, password: "not-the-password" } }),
  );
  await rounds(() => auth("session check", "/get-session", { headers: cookie(claim) }));

  const phone = device("owner.test");
  const offer = await auth("passkey setup", "/passkey/generate-register-options", {
    headers: cookie(claim),
  });
  if (offer.status === 200) {
    const added = await auth("passkey setup", "/passkey/verify-registration", {
      body: { response: phone.register(JSON.parse(offer.text)), name: "Test" },
      headers: cookie(claim, offer),
    });
    if (added.status === 200)
      await rounds(async () => {
        const ask = await auth("passkey options", "/passkey/generate-authenticate-options");
        if (ask.status !== 200) return;
        await auth("passkey sign-in", "/passkey/verify-authentication", {
          body: { response: phone.sign(JSON.parse(ask.text)) },
          headers: cookie(ask),
        });
      });
  }

  // Many sign-ins at once share one object, and so its memory, with everything else the agent does.
  await Promise.all([
    ...Array.from({ length: BURST }, () =>
      auth("burst sign-in", "/sign-in/email", { body: owner }),
    ),
    ...Array.from({ length: BURST }, async (_, n) => {
      await pause(n * 50);
      await call("work during burst", "/lab/object/none");
    }),
  ]);
  await call("after burst", "/lab/object/none");
}

// ---- Running it ----

async function bundle() {
  const db = new DatabaseSync(":memory:");
  const ddl = await (
    await getMigrations({ database: db, plugins: [passkey()] })
  ).compileMigrations();
  db.close();
  const { outputFiles } = await build({
    absWorkingDir: here,
    entryPoints: ["cost-worker.mjs"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker"],
    external: ["node:*", "cloudflare:*"],
    minify: true,
  });
  return { script: outputFiles[0].text, ddl };
}

async function local({ script, ddl }) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      cf: false,
      modules: true,
      script,
      compatibilityDate: COMPATIBILITY_DATE,
      durableObjects: { AUTH: { className: "CostProfile", useSQLite: true } },
      bindings: { ...secrets, DDL: ddl },
    }),
  );
  try {
    await steps((await mf.ready).origin);
  } finally {
    await mf.dispose();
  }
  return undefined;
}

async function deployed({ script, ddl }) {
  await confirmAccount();
  writeFileSync(join(dir, "worker.mjs"), script);
  writeFileSync(join(dir, "secrets.json"), JSON.stringify(secrets));
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: NAME,
      main: "worker.mjs",
      compatibility_date: COMPATIBILITY_DATE,
      workers_dev: true,
      preview_urls: false,
      durable_objects: { bindings: [{ name: "AUTH", class_name: "CostProfile" }] },
      migrations: [{ tag: "lab", new_sqlite_classes: ["CostProfile"] }],
      vars: { DDL: ddl },
    }),
  );
  let tail;
  let raw = "";
  const remove = () => {
    tail?.kill();
    const gone = wrangler(["delete", NAME, "--force"], "inherit");
    if (gone.status !== 0)
      console.error(
        `\nNOT DELETED, unless it never got there. Run: wrangler delete ${NAME} --profile ${PROFILE}`,
      );
  };
  // Ctrl+C must not leave the Worker behind.
  const interrupted = () => {
    remove();
    rmSync(dir, { recursive: true, force: true });
    process.exit(1);
  };
  process.once("SIGINT", interrupted);
  try {
    const deploy = wrangler(
      ["deploy", "--no-bundle", "--secrets-file", join(dir, "secrets.json")],
      "inherit",
    );
    assert.equal(deploy.status, 0, "The deploy failed");
    const output = readFileSync(wranglerEnv.WRANGLER_OUTPUT_FILE_PATH, "utf8");
    const target = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find(({ type }) => type === "deploy")?.targets?.[0];
    assert.ok(target, "The deploy named no address");
    const base = target.startsWith("http") ? target : `https://${target}`;

    tail = spawn(process.execPath, wranglerArgs(["tail", NAME, "--format", "json"]), {
      env: wranglerEnv,
      stdio: ["ignore", "pipe", "inherit"],
    });
    tail.stdout.setEncoding("utf8").on("data", (chunk) => (raw += chunk));

    // A new address and a new tail both take a while. Measure only once both answer.
    let ready = false;
    for (let n = 0; n < 60 && !ready; n++) {
      await pause(2_000);
      await measure(base, "warm-up", "/lab/object/none").catch(() => undefined);
      ready = eventsFrom(raw).some(({ place }) => place === "object");
    }
    assert.ok(ready, "Cloudflare's log showed nothing in two minutes, so CPU can't be measured");
    console.log("Measuring. This takes a few minutes.");
    await steps(base);
    await pause(15_000);
  } finally {
    process.removeListener("SIGINT", interrupted);
    remove();
  }
  return eventsFrom(raw);
}

try {
  const code = await bundle();
  const events = account === undefined ? await local(code) : await deployed(code);
  const kept = samples.filter(({ step }) => step !== "warm-up");
  console.log(report(kept, events, { tableOnly: true }));
  // CPU logs are sampled. Check every HTTP outcome independently of the controls.
  for (const [step, status] of [
    ["sign-in", 200],
    ["wrong password", 401],
    ["session check", 200],
    ["passkey sign-in", 200],
  ]) {
    const passed = kept.filter((s) => s.step === step && s.status === status).length;
    console.log(step, passed, "of", ROUNDS, "expected responses");
    if (passed !== ROUNDS) process.exitCode = 1;
  }
  if (events !== undefined) {
    const { N, r, p } = profile;
    const file = join(here, "cost-owasp-results.json");
    writeFileSync(file, JSON.stringify({ scrypt: { N, r, p }, samples: kept, events }, null, 2));
    console.log(`\nSaved ${file}: steps, times and outcomes only.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
