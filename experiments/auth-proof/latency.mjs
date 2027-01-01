// What each place for sign-in costs an ordinary chat (MDIST-39). Local workerd, MiPi's real agent, a scripted model,
// made-up accounts. Deploys nothing. See "Where sign-in lives" in README.md.
//   node latency.mjs                 10 rounds, writes latency-results.json
//   node latency.mjs --rounds 2      a quick look, writes nothing
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { getMigrations } from "better-auth/db/migration";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { workerdCpuMs } from "../../bench/cpu.ts";
import { intervalOf, median } from "../../bench/interval.ts";
import { origin } from "./auth.mjs";
import { device } from "./device.mjs";
import { cookies, model, openMain, until } from "./latency-lab.mjs";
import { models, passkeys } from "./owner.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const at = process.argv.indexOf("--rounds");
const ROUNDS = at === -1 ? 10 : Number(process.argv[at + 1]);
const HASH = process.argv.includes("--default-hash") ? "default" : "owasp";
const OPS = 5;
const TURNS = 10;
const BURST = 10;
/** Wide windows, so that none cuts a phase short. The gate that lets one password be hashed at a time stays. */
const LIMITS = {
  address: { window: 60, max: 10_000 },
  installation: { window: 60, max: 10_000 },
  challenge: { window: 60, max: 10_000 },
  pending: 500,
  networks: 1000,
};
const ARMS = [
  { name: "same object", layout: "shared" },
  { name: "own object", layout: "object" },
  { name: "own Worker", layout: "worker" },
  { name: "own object, check each message", layout: "object", check: "message" },
  { name: "own Worker, check each message", layout: "worker", check: "message" },
  // Not a layout that can be deployed: the flood goes to a second workerd process. It shows what a thread of its own
  // would give.
  { name: "second process (reference)", layout: "object", apart: true },
];

const memory = new DatabaseSync(":memory:");
const ddl = await (
  await getMigrations({ database: memory, ...models, plugins: [passkeys()] })
).compileMigrations();
memory.close();

const options = {
  absWorkingDir: here,
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  conditions: ["workerd", "worker"],
  external: ["node:*", "cloudflare:*"],
  loader: { ".wasm": "empty" },
  logLevel: "error",
};
const script = (await build({ ...options, entryPoints: ["latency-worker.mjs"] })).outputFiles[0]
  .text;

/** Minified and gzipped, as a lab bundle. Not what Wrangler would upload. */
async function sizes() {
  const app = `export { default, MipiAgent } from "../../src/worker/index.ts";`;
  const auth = `export { ownerAuth } from "./owner.mjs"; export { lifecycle } from "./lifecycle.mjs";
    export { chatCloser } from "./chats.mjs"; export { notifier } from "./notices.mjs";
    export { drizzle } from "drizzle-orm/durable-sqlite"; export { drizzleAdapter } from "better-auth/adapters/drizzle";`;
  const size = async (contents) => {
    const [file] = (
      await build({ ...options, minify: true, stdin: { contents, resolveDir: here } })
    ).outputFiles;
    return { bytes: file.contents.length, gzip: gzipSync(file.contents).length };
  };
  return {
    "MiPi's Worker alone": await size(app),
    "sign-in alone (own Worker)": await size(auth),
    "both in one Worker": await size(`${app}\n${auth}`),
  };
}

const secrets = { SECRET: crypto.randomUUID(), INSTALLER: crypto.randomUUID() };
const account = {
  name: "Example Owner",
  email: "owner@example.test",
  password: crypto.randomUUID(),
};
const root = mkdtempSync(join(tmpdir(), "mdist-latency-"));

async function installation({ layout, check }) {
  const bindings = {
    ...secrets,
    DDL: ddl,
    LAYOUT: layout,
    CHECK: check ?? "connection",
    HASH,
    LIMITS: JSON.stringify(LIMITS),
    MIPI_ENV: "production",
    MIPI_MODEL: "deepseek-v4.1-flash",
    MIPI_PROFILE: "default",
    MIPI_DAILY_RUN_CAP: "100",
    MIPI_DAILY_SPEND_CAP: "0",
    MIPI_PAUSED: "0",
    OPENCODE_API_KEY: "lab",
  };
  const shared = {
    cf: false,
    modules: true,
    script,
    compatibilityDate: "2026-09-23",
    bindings,
    outboundService: model,
  };
  const own = (className) => ({ className, useSQLite: true });
  const agentClass = layout === "shared" ? "SharedAgent" : "Agent";
  const main = {
    ...shared,
    name: "main",
    durableObjects: {
      AGENT: own(agentClass),
      AUTH:
        layout === "worker"
          ? { className: "OwnerAuth", scriptName: "sign-in", useSQLite: true }
          : own("OwnerAuth"),
    },
  };
  const signIn = {
    ...shared,
    name: "sign-in",
    durableObjects: {
      AUTH: own("OwnerAuth"),
      AGENT: { className: "Agent", scriptName: "main", useSQLite: true },
    },
  };
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      resourcePersistencePath: mkdtempSync(join(root, "run-")),
      ...(layout === "worker" ? { workers: [main, signIn] } : main),
    }),
  );
  const base = String(await mf.ready).replace(/\/$/, "");
  const call = async (path, body, headers = {}) => {
    const response = await fetch(`${base}/api/auth${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, text: await response.text(), headers: response.headers };
  };
  return { base, call, stop: () => mf.dispose() };
}

const password = (lab, value = account.password, address = "192.0.2.1") =>
  lab.call(
    "/sign-in/email",
    { email: account.email, password: value },
    { "cf-connecting-ip": address },
  );

const samples = [];
const failures = [];

async function run(arm, round, order) {
  const lab = await installation(arm);
  const other = arm.apart ? await installation(arm) : undefined;
  const flooded = other ?? lab;
  const record = (metric, value, unit = "ms") =>
    samples.push({ arm: arm.name, round, order, metric, value, unit, status: "ok" });
  const timed = async (metric, work, status = 200) => {
    const from = performance.now();
    const answer = await work();
    record(metric, performance.now() - from);
    assert.equal(answer.status, status, `${metric}: ${answer.status} ${answer.text}`);
    return answer;
  };
  const batch = async (metric, work) => {
    const before = workerdCpuMs();
    for (let n = 0; n < OPS; n++) await work(n);
    if (before !== undefined) record(`${metric}, CPU per call`, (workerdCpuMs() - before) / OPS);
  };
  try {
    const claim = async (target) =>
      assert.equal(
        (await target.call("/sign-up/email", account, { "x-installer": secrets.INSTALLER })).status,
        200,
      );
    await claim(lab);
    if (other) await claim(other);
    const signedIn = await password(lab);
    assert.equal(signedIn.status, 200);
    const cookie = cookies(signedIn);

    const phone = device("owner.test");
    const offer = await lab.call("/passkey/generate-register-options", undefined, { cookie });
    assert.equal(
      (
        await lab.call(
          "/passkey/verify-registration",
          { response: phone.register(JSON.parse(offer.text)), name: "Lab" },
          { cookie: `${cookie}; ${cookies(offer)}` },
        )
      ).status,
      200,
    );

    const chat = await openMain(lab, cookie);
    for (let n = 0; n < 3; n++) await chat.turn();

    if (!arm.apart) {
      await batch("password sign-in", () => timed("password sign-in", () => password(lab)));
      await batch("wrong password", () =>
        timed("wrong password", () => password(lab, "not-the-password"), 401),
      );
      const offers = [];
      await batch("passkey options", async () =>
        offers.push(
          await timed("passkey options", () => lab.call("/passkey/generate-authenticate-options")),
        ),
      );
      await batch("passkey verify", (n) =>
        timed("passkey verify", () =>
          lab.call(
            "/passkey/verify-authentication",
            { response: phone.sign(JSON.parse(offers[n].text)) },
            { cookie: cookies(offers[n]) },
          ),
        ),
      );
      const check = async (metric, value, signed) => {
        const answer = await timed(metric, () =>
          lab.call("/get-session", undefined, { cookie: value }),
        );
        assert.equal(JSON.parse(answer.text) !== null, signed, metric);
      };
      await batch("valid session", () => check("valid session", cookie, true));
      const gone = cookies(await password(lab));
      assert.equal((await lab.call("/sign-out", {}, { cookie: gone })).status, 200);
      await batch("revoked session", () => check("revoked session", gone, false));
      // Signing out with a chat open. The control has no way to close it.
      if (arm.layout !== "shared") {
        const leaving = cookies(await password(lab));
        const second = await openMain(lab, leaving);
        const from = performance.now();
        assert.equal((await lab.call("/sign-out", {}, { cookie: leaving })).status, 200);
        await until("the chat closes", () => second.socket.closed === 4401);
        record("sign-out until the chat closes", performance.now() - from);
      }
    }

    for (let n = 0; n < TURNS; n++) record("message round trip, idle", await chat.ping());
    for (let n = 0; n < TURNS; n++) record("chat turn, idle", await chat.turn());
    for (let n = 0; n < OPS; n++) {
      const again = await openMain(lab, cookie);
      record("reconnect, idle", again.connectedMs);
      again.socket.end();
    }

    /** Many sign-ins at once, each from its own address: one is hashed, the others are told to wait. */
    const volley = () =>
      Array.from({ length: BURST }, (_, n) =>
        password(flooded, "not-the-password", `198.51.100.${n + 1}`).then(({ status }) => status),
      );
    const afterStart = () => new Promise((resolve) => setTimeout(resolve, 5));
    const tally = async (sent) => {
      const statuses = await Promise.all(sent);
      assert.ok(
        statuses.every((status) => status === 401 || status === 429),
        String(statuses),
      );
      record("hashes per volley", statuses.filter((status) => status === 401).length, "count");
    };
    for (let n = 0; n < TURNS; n++) {
      const sent = volley();
      await afterStart();
      record("chat turn, during a volley", await chat.turn());
      await tally(sent);
    }
    for (let n = 0; n < OPS; n++) {
      const sent = volley();
      await afterStart();
      const again = await openMain(lab, cookie);
      record("reconnect, during a volley", again.connectedMs);
      again.socket.end();
      await tally(sent);
    }

    // One attempt after another for as long as the chat works: the worst a stranger gets with the gate in place.
    let flooding = true;
    let hashes = 0;
    const flood = (async () => {
      while (flooding) {
        const { status } = await password(flooded, "not-the-password", "203.0.113.9");
        if (status === 401) hashes += 1;
      }
    })();
    const from = performance.now();
    for (let n = 0; n < TURNS; n++) record("chat turn, during a steady flood", await chat.turn());
    const span = performance.now() - from;
    flooding = false;
    await flood;
    record("hashes per second of flood", (hashes * 1000) / span, "count");
    chat.socket.end();
  } catch (error) {
    failures.push({ arm: arm.name, round, order, error: String(error?.stack ?? error) });
    console.error(arm.name, round, error);
  } finally {
    await lab.stop();
    await other?.stop();
  }
}

const p95 = (values) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const round1 = (value) => Math.round(value * 10) / 10;

function summary() {
  const metrics = [...new Set(samples.map((sample) => sample.metric))];
  return metrics.flatMap((metric) =>
    ARMS.flatMap(({ name: arm }) => {
      const mine = samples.filter((s) => s.metric === metric && s.arm === arm);
      if (mine.length === 0) return [];
      const values = mine.map((s) => s.value);
      const perRound = (of) =>
        Array.from({ length: ROUNDS }, (_, round) => {
          const found = samples.filter(
            (s) => s.metric === of.metric && s.arm === of.arm && s.round === round,
          );
          return found.length === 0 ? undefined : median(found.map((s) => s.value));
        });
      // Paired by round against the control, as in MiPi Bench.
      const control = perRound({ metric, arm: "same object" });
      const differences = perRound({ metric, arm }).flatMap((value, i) =>
        value === undefined || control[i] === undefined ? [] : [value - control[i]],
      );
      const paired =
        arm === "same object" || differences.length === 0 ? undefined : intervalOf(differences);
      return [
        {
          metric,
          arm,
          n: values.length,
          median: round1(median(values)),
          p95: round1(p95(values)),
          min: round1(Math.min(...values)),
          max: round1(Math.max(...values)),
          ...(paired === undefined
            ? {}
            : {
                againstControl: {
                  median: round1(paired.median),
                  low: round1(paired.low),
                  high: round1(paired.high),
                },
              }),
        },
      ];
    }),
  );
}

try {
  const bundleSizes = await sizes();
  for (let round = 0; round < ROUNDS; round++) {
    // A different arm starts each round, and every other round runs backwards.
    const turned = [...ARMS.slice(round % ARMS.length), ...ARMS.slice(0, round % ARMS.length)];
    for (const [order, arm] of (round % 2 === 1 ? turned.toReversed() : turned).entries())
      await run(arm, round, order);
    console.log(`round ${round + 1} of ${ROUNDS}`);
  }
  const table = summary();
  console.table(
    table.map(({ againstControl: d, ...row }) => ({
      ...row,
      "vs same object": d === undefined ? "" : `${d.median} [${d.low}, ${d.high}]`,
    })),
  );
  console.table(bundleSizes);
  console.log(`${failures.length} failed runs`);
  if (failures.length > 0) process.exitCode = 1;
  if (ROUNDS >= 6) {
    const git = (...args) => execFileSync("git", args, { cwd: here, encoding: "utf8" }).trim();
    const results = {
      runId: crypto.randomUUID(),
      base: git("merge-base", "HEAD", "origin/mdist"),
      environment: {
        node: process.versions.node,
        os: `${process.platform} ${release()}`,
        cpu: cpus()[0]?.model,
        cores: cpus().length,
      },
      settings: {
        rounds: ROUNDS,
        ops: OPS,
        turns: TURNS,
        burst: BURST,
        hash: HASH,
        limits: LIMITS,
      },
      bundleSizes,
      summary: table,
      failures,
      // [arm, round, order, metric, value, unit]
      samples: samples.map((s) => [
        s.arm,
        s.round,
        s.order,
        s.metric,
        Math.round(s.value * 1000) / 1000,
        s.unit,
      ]),
    };
    const file = join(
      here,
      HASH === "owasp" ? "latency-results.json" : "latency-results-default.json",
    );
    writeFileSync(file, JSON.stringify(results) + "\n");
    console.log(`Saved ${file}`);
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
