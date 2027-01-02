// What only Cloudflare can show about owner sign-in (MDIST-34, MDIST-37, MDIST-39). See "Validating on Cloudflare" in
// README.md.
//   node validate.mjs                        rehearses every step locally; deploys nothing
//   node validate.mjs --deploy <account id>  deploys five throwaway Workers, measures, deletes them
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { getMigrations } from "better-auth/db/migration";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { median } from "../../bench/interval.ts";
import { origin } from "./auth.mjs";
import { openChat } from "./chat-client.mjs";
import { eventsFrom } from "./cost-report.mjs";
import { device } from "./device.mjs";
import { cookies, openMain, until } from "./latency-lab.mjs";
import { models, passkeys } from "./owner.mjs";
import { SETTING } from "./reset.mjs";
import { chatSpeed, gate, p95, underHash } from "./validate-verdict.mjs";

/** `--device` sign-ins only go into the default profile: `LAB_PROFILE=default` uses that one. */
const PROFILE = process.env.LAB_PROFILE ?? "mdist-34";
const COMPATIBILITY_DATE = "2026-09-23";
const CLASSES = ["Agent", "SharedAgent", "OwnerAuth", "Lifecycle", "Hasher"];
const NAMES = {
  shared: "mdist-39-lab-same",
  object: "mdist-39-lab-object",
  worker: "mdist-39-lab-worker",
  signIn: "mdist-39-lab-sign-in",
  split: "mdist-39-lab-split",
};
const LAYOUTS = ["shared", "object", "worker", "split"];
const LABELS = {
  shared: "same object",
  object: "own object",
  worker: "own Worker",
  split: "own object, hash apart",
};
const BURST = 10;
const EACH_MESSAGE = ", checked each message";

const at = process.argv.indexOf("--deploy");
const account = at === -1 ? undefined : process.argv[at + 1];
if (at !== -1 && !/^[0-9a-f]{32}$/.test(account ?? "")) {
  console.error("Say which account: node validate.mjs --deploy <32-character account id>");
  process.exit(1);
}
const deployed = account !== undefined;
// A deployed run takes more samples, since Cloudflare's log keeps only some of them.
const ROUNDS = deployed ? 3 : 1;
const TURNS = deployed ? 20 : 3;
const CHECKS = deployed ? 100 : 20;
const IDLE_MS = deployed ? 90_000 : 500;

const here = dirname(fileURLToPath(import.meta.url));
const wranglerBin = join(here, "../../node_modules/wrangler/bin/wrangler.js");
const dir = mkdtempSync(join(tmpdir(), "mdist-validate-"));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const secrets = {
  LAB: crypto.randomUUID(),
  SECRET: crypto.randomUUID(),
  INSTALLER: crypto.randomUUID(),
};
const owner = { name: "Example Owner", email: "owner@example.test", password: crypto.randomUUID() };
const wide = { window: 60, max: 10_000 };
const LIMITS = { address: wide, installation: wide, challenge: wide, pending: 500, networks: 1000 };

const samples = [];
const findings = [];
const record = (step, layout, value, unit = "ms") => samples.push({ step, layout, value, unit });
/**
 * `passed` is undefined when the run couldn't tell: then it exits with 2, so nothing unproven reads as a pass. A failure
 * exits with 1, and wins.
 */
const finding = (issue, name, passed, detail = "") => {
  findings.push({ issue, name, passed: passed ?? null, detail });
  const word = passed === undefined ? "????" : passed ? "ok  " : "FAIL";
  console.log(`${word} ${issue} ${name}${detail && `: ${detail}`}`);
  if (passed === false) process.exitCode = 1;
  else if (passed === undefined) process.exitCode ||= 2;
};
/** What the run saw and no expectation rests on. */
const saw = (issue, name, detail) => {
  findings.push({ issue, name, detail });
  console.log(`saw  ${issue} ${name}: ${detail}`);
};

// ---- What is deployed ----

const memory = new DatabaseSync(":memory:");
const ddl = await (
  await getMigrations({ database: memory, ...models, plugins: [passkeys()] })
).compileMigrations();
memory.close();
const script = (
  await build({
    absWorkingDir: here,
    entryPoints: ["validate-worker.mjs"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker"],
    external: ["node:*", "cloudflare:*"],
    loader: { ".wasm": "empty" },
    minify: true,
    logLevel: "error",
  })
).outputFiles[0].text;

const vars = (layout, address) => ({
  DDL: ddl,
  LAYOUT: layout,
  CHECK: "connection",
  HASH: "owasp",
  ADDRESS: address,
  LIMITS: JSON.stringify(LIMITS),
  MIPI_ENV: "production",
  MIPI_MODEL: "deepseek-v4.1-flash",
  MIPI_PROFILE: "default",
  MIPI_DAILY_RUN_CAP: "1000",
  MIPI_DAILY_SPEND_CAP: "0",
  MIPI_PAUSED: "0",
  OPENCODE_API_KEY: "lab",
});
const agentClass = (layout) => (layout === "shared" ? "SharedAgent" : "Agent");

// ---- Local: each layout is a workerd of its own, and a secret is saved by starting it again ----

async function localLayout(layout) {
  const files = mkdtempSync(join(dir, "local-"));
  const address = "https://flow.test";
  let mf, base, value;
  const start = async () => {
    const shared = {
      cf: false,
      modules: true,
      script,
      compatibilityDate: COMPATIBILITY_DATE,
      bindings: { ...secrets, ...vars(layout, address), ...(value ? { [SETTING]: value } : {}) },
      outboundService: () => new Response(null, { status: 503 }),
    };
    const own = (className) => ({ className, useSQLite: true });
    const far = (className, scriptName) => ({ className, scriptName, useSQLite: true });
    const main = {
      ...shared,
      name: NAMES[layout],
      durableObjects: {
        AGENT: own(agentClass(layout)),
        AUTH: layout === "worker" ? far("OwnerAuth", NAMES.signIn) : own("OwnerAuth"),
        FLOW: own("Lifecycle"),
        ...(layout === "split" ? { HASHER: own("Hasher") } : {}),
      },
    };
    const signIn = {
      ...shared,
      name: NAMES.signIn,
      durableObjects: { AUTH: own("OwnerAuth"), AGENT: far("Agent", NAMES[layout]) },
    };
    mf = new Miniflare(
      convertV4MiniflareOptions({
        resourcePersistencePath: files,
        ...(layout === "worker" ? { workers: [main, signIn] } : main),
      }),
    );
    base = String(await mf.ready).replace(/\/$/, "");
  };
  await start();
  return {
    get base() {
      return base;
    },
    address,
    worker: NAMES[layout],
    saveSecret: async (next) => {
      value = next;
      await mf.dispose();
      await start();
    },
    stop: () => mf.dispose(),
  };
}

// ---- Deployed: Wrangler with a sign-in of its own, as in `cost.mjs` ----

const wranglerEnv = {
  ...process.env,
  CLOUDFLARE_ACCOUNT_ID: account,
  WRANGLER_SEND_METRICS: "false",
};
// A token in the environment would win over the profile and could belong to another account.
for (const key of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"])
  delete wranglerEnv[key];
const wranglerArgs = (args) => [wranglerBin, ...args, "--profile", PROFILE, "--cwd", dir];
const wrangler = (args, { stdio = "pipe", input, env = {} } = {}) =>
  spawnSync(process.execPath, wranglerArgs(args), {
    env: { ...wranglerEnv, ...env },
    stdio: input === undefined ? stdio : ["pipe", "pipe", "pipe"],
    input,
    encoding: "utf8",
  });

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
  for (const name of Object.values(NAMES))
    if (hasWorker(name))
      throw new Error(`${name} is already there. Delete it first, then run again.`);
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await ask.question(
    `Deploy ${Object.values(NAMES).join(", ")} to account ${account}, measure and delete them? Type yes: `,
  );
  ask.close();
  if (answer.trim() !== "yes") throw new Error("Nothing was deployed.");
}

const made = new Set();
const tails = [];
let log = "";

function deploy(name, { bindings, address = "https://unknown.test", layout = "object" }) {
  const folder = join(dir, `${name}-files`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "worker.mjs"), script);
  writeFileSync(join(folder, "secrets.json"), JSON.stringify(secrets));
  writeFileSync(
    join(folder, "wrangler.json"),
    JSON.stringify({
      name,
      main: "worker.mjs",
      compatibility_date: COMPATIBILITY_DATE,
      compatibility_flags: ["nodejs_compat"],
      workers_dev: true,
      preview_urls: false,
      durable_objects: { bindings },
      migrations: [{ tag: "lab", new_sqlite_classes: CLASSES }],
      vars: vars(layout, address),
    }),
  );
  const output = join(folder, "output.ndjson");
  rmSync(output, { force: true });
  made.add(name);
  const done = wrangler(
    [
      "deploy",
      "--no-bundle",
      "--config",
      join(folder, "wrangler.json"),
      "--secrets-file",
      join(folder, "secrets.json"),
    ],
    { stdio: "inherit", env: { WRANGLER_OUTPUT_FILE_PATH: output } },
  );
  assert.equal(done.status, 0, `Deploying ${name} failed`);
  const target = readFileSync(output, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find(({ type }) => type === "deploy")?.targets?.[0];
  assert.ok(target, `${name} got no address`);
  return target.startsWith("http") ? target : `https://${target}`;
}

function removeAll() {
  for (const tail of tails) tail.kill();
  // The Worker that is bound to another one first.
  for (const name of [...made].toReversed())
    wrangler(["delete", name, "--force"], { stdio: "inherit" });
  if (made.size === 0) return;
  // Asked of the account, not taken from what `delete` said. One that can't be asked about counts as left.
  const left = Object.values(NAMES).filter((name) => {
    try {
      return hasWorker(name);
    } catch {
      return true;
    }
  });
  made.clear();
  if (left.length === 0) return console.log("Checked: none of the lab's Workers is left.");
  process.exitCode = 1;
  console.error(
    `\nNOT DELETED, or not checked: ${left.join(", ")}\nFor each: pnpm exec wrangler delete <name> --force --profile ${PROFILE}\nThen look under Workers & Pages in the dashboard.`,
  );
}

async function deployedLayout(layout) {
  const name = NAMES[layout];
  const own = (binding, className) => ({ name: binding, class_name: className });
  const far = (binding, className, script_name) => ({ ...own(binding, className), script_name });
  const local = [
    own("AGENT", agentClass(layout)),
    own("AUTH", "OwnerAuth"),
    own("FLOW", "Lifecycle"),
    ...(layout === "split" ? [own("HASHER", "Hasher")] : []),
  ];
  // The address isn't known before the first deploy, and `/flow` needs it.
  let address = deploy(name, { bindings: local, layout });
  let bindings = local;
  if (layout === "worker") {
    deploy(NAMES.signIn, {
      bindings: [own("AUTH", "OwnerAuth"), far("AGENT", "Agent", name)],
      layout,
    });
    bindings = [local[0], far("AUTH", "OwnerAuth", NAMES.signIn), local[2]];
  }
  address = deploy(name, { bindings, address, layout });
  for (const worker of layout === "worker" ? [name, NAMES.signIn] : [name]) {
    const tail = spawn(process.execPath, wranglerArgs(["tail", worker, "--format", "json"]), {
      env: wranglerEnv,
      stdio: ["ignore", "pipe", "inherit"],
    });
    // A whole object at a time, or two tails would mix their lines.
    let part = "";
    tail.stdout.setEncoding("utf8").on("data", (chunk) => {
      part += chunk;
      const end = part.lastIndexOf("\n}\n");
      if (end === -1) return;
      log += part.slice(0, end + 3);
      part = part.slice(end + 3);
    });
    tails.push(tail);
  }
  // A new address takes a while to answer.
  for (let n = 0; ; n++) {
    await pause(2_000);
    const ready = await fetch(`${address}/chat`, {
      headers: { "x-lab": secrets.LAB, origin },
    }).catch(() => undefined);
    if (ready?.status === 401) break;
    assert.ok(n < 60, `${name} didn't answer in two minutes`);
  }
  return {
    base: address,
    address,
    worker: name,
    saveSecret: async (value) => {
      const saved = wrangler(["secret", "put", SETTING, "--name", name], { input: value });
      assert.equal(saved.status, 0, saved.stderr);
    },
    stop: async () => {},
  };
}

// ---- The steps ----

const lab = () => ({ "x-lab": secrets.LAB });

async function call(target, step, path, body, headers = {}, from = origin) {
  const url = new URL(target.base + path);
  url.searchParams.set("step", step);
  const started = performance.now();
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...lab(), origin: from, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    headers: response.headers,
    wall: performance.now() - started,
  };
}
const auth = (target, layout, step, path, body, headers) =>
  call(target, `${LABELS[layout]}: ${step}`, `/api/auth${path}`, body, headers);

const password = (target, layout, step, value = owner.password) =>
  auth(target, layout, step, "/sign-in/email", { email: owner.email, password: value });

const chatAt = (target, cookie) => openMain(target, cookie, { headers: { origin, ...lab() } });

const switches = async (target, path) => {
  const response = await fetch(`${target.base}/lab/${path}`, { headers: lab() });
  assert.ok(response.ok, `/lab/${path}: ${response.status}`);
  return response.status === 204 ? undefined : response.json();
};

const wrongPassword = async (target, layout, step) => {
  const sent = performance.now();
  const answer = await password(target, layout, step, "not-the-password");
  return { sent, at: performance.now(), status: answer.status };
};
/** Chat turns while others try passwords, and proof from the answers that hashing went on meanwhile. */
async function underLoad(target, layout, chat, suffix, timing) {
  const shares = [];
  const turn = async (step, answersSoFar) => {
    const from = performance.now();
    const ms = await chat.turn();
    return { step, ms, from, to: performance.now(), answersSoFar };
  };
  const tally = (step, turns, answers) => {
    const during = turns.filter((one) => underHash(one, answers, timing));
    for (const one of turns) record(step + suffix, layout, one.ms);
    for (const one of during) record(`${step}, a hash running${suffix}`, layout, one.ms);
    const count = (name, value) => record(`${step}: ${name}${suffix}`, layout, value, "count");
    count("turns with a hash running", during.length);
    count("hashed (401)", answers.filter(({ status }) => status === 401).length);
    count("refused (429)", answers.filter(({ status }) => status === 429).length);
    const other = answers.filter(({ status }) => status !== 401 && status !== 429);
    count("other answers", other.length);
    shares.push({
      step,
      during: during.length,
      turns: turns.length,
      other: other.length,
    });
  };

  const volleys = [];
  const volleyAnswers = [];
  const volley = () => Array.from({ length: BURST }, () => wrongPassword(target, layout, "volley"));
  // With the gate holding, one hash is all a volley gives, so the turn must be there soon after it began. This one isn't
  // measured: it opens the connections, which takes a few round trips.
  await Promise.all(volley());
  for (let n = 0; n < TURNS; n++) {
    const sent = volley();
    await pause(timing.hashMs / 4);
    volleys.push(await turn("chat turn, during a volley"));
    volleyAnswers.push(await Promise.all(sent));
  }
  tally("chat turn, during a volley", volleys, volleyAnswers.flat());

  let flooding = true;
  const floodAnswers = [];
  const floods = Array.from({ length: 2 }, async () => {
    while (flooding) floodAnswers.push(await wrongPassword(target, layout, "steady flood"));
  });
  await pause(Math.max(5, 3 * timing.roundTrip));
  const flooded = [];
  for (let n = 0; n < TURNS; n++) flooded.push(await turn("chat turn, during a steady flood"));
  flooding = false;
  await Promise.all(floods);
  tally("chat turn, during a steady flood", flooded, floodAnswers);

  for (const { step, during, turns, other } of shares) {
    const name = `${LABELS[layout]}: ${step}${suffix}`;
    if (other > 0) finding("MDIST-39", name, false, `${other} attempts got neither 401 nor 429`);
    else if (during * 2 < turns)
      finding("MDIST-39", name, undefined, `a hash ran during only ${during} of ${turns} turns`);
  }
  // Of ten at once all but the first should be refused. With the hash in the sign-in object that failed on Cloudflare.
  const name = `${LABELS[layout]}: one password at a time${suffix}`;
  const { passed, detail } = gate(volleyAnswers);
  if (layout === "split") finding("MDIST-39", name, passed, detail);
  else saw("MDIST-39", name, detail);
}

/**
 * MDIST-39: whether chat stays as fast as idle while passwords are checked, over all rounds. Only the proposed layout
 * has to. Local workerd runs every object on one thread, so there it is slow in all of them and decides nothing.
 */
function speeds() {
  const of = (step, layout) =>
    samples.filter((one) => one.step === step && one.layout === layout).map(({ value }) => value);
  for (const layout of LAYOUTS)
    for (const suffix of layout === "shared" ? [""] : ["", EACH_MESSAGE])
      for (const step of ["chat turn, during a volley", "chat turn, during a steady flood"]) {
        const { passed, detail } = chatSpeed(
          of(`chat turn, idle${suffix}`, layout),
          of(`${step}, a hash running${suffix}`, layout),
          of(step + suffix, layout).length,
        );
        const name = `${LABELS[layout]}: ${step}${suffix} is as fast as idle`;
        if (deployed && layout === "split") finding("MDIST-39", name, passed, detail);
        else
          saw(
            "MDIST-39",
            name,
            `${passed === undefined ? "????" : passed ? "yes" : "no"}, ${detail}`,
          );
      }
}

/** MDIST-39: ordinary chat while others sign in, and what session checks cost. */
async function latency(target, layout) {
  const claimed = await auth(target, layout, "claim", "/sign-up/email", owner, {
    "x-installer": secrets.INSTALLER,
  });
  assert.ok([200, 409].includes(claimed.status), `claim: ${claimed.status} ${claimed.text}`);
  const signedIn = await password(target, layout, "password sign-in");
  assert.equal(signedIn.status, 200, signedIn.text);
  const cookie = cookies(signedIn);
  const checks = [];
  for (let n = 0; n < CHECKS; n++) {
    const answer = await auth(target, layout, "valid session", "/get-session", undefined, {
      cookie,
    });
    assert.equal(answer.status, 200);
    checks.push(answer.wall);
    record("valid session", layout, answer.wall);
  }
  const roundTrip = median(checks);
  const alone = [];
  for (let n = 0; n < 5; n++) {
    const { sent, at, status } = await wrongPassword(target, layout, "one wrong password");
    assert.equal(status, 401);
    alone.push(at - sent);
    record("one wrong password", layout, at - sent);
  }
  const timing = { roundTrip, jitter: p95(checks) - roundTrip, hashMs: median(alone) - roundTrip };
  // The control has no object to ask, and the choice is made for layouts that do.
  for (const mode of layout === "shared" ? ["connection"] : ["connection", "message"]) {
    if (layout !== "shared") await switches(target, `check?mode=${mode}`);
    const suffix = mode === "message" ? EACH_MESSAGE : "";
    const chat = await chatAt(target, cookie);
    await chat.turn();
    for (let n = 0; n < TURNS; n++)
      record(`message round trip, idle${suffix}`, layout, await chat.ping());
    for (let n = 0; n < TURNS; n++) record(`chat turn, idle${suffix}`, layout, await chat.turn());
    await underLoad(target, layout, chat, suffix, timing);
    chat.socket.end();
  }
  if (layout !== "shared") await switches(target, "check?mode=connection");
}

// Its own request id each time: the agent refuses one it has seen, which would look like a dropped command.
const ghost = () => {
  const name = `Ghost ${crypto.randomUUID().slice(0, 8)}`;
  return {
    name,
    command: {
      type: "bot.create",
      requestId: `ghost-${crypto.randomUUID()}`,
      name,
      purpose: "Must not exist",
      profile: "default",
    },
  };
};
/** Whether a command from a chat that should no longer count was carried out, as a new sign-in sees it. */
async function carriedOut(target, layout, name) {
  const cookie = cookies(await password(target, layout, "password sign-in"));
  const fresh = await openChat(`${target.base}/chat?step=look`, cookie, {
    headers: { origin, ...lab() },
  });
  await until("a snapshot", () => fresh.events.some((event) => event.type === "session.snapshot"));
  const seen = JSON.stringify(fresh.events.find((event) => event.type === "session.snapshot"));
  fresh.end();
  return seen.includes(name);
}

/** A signed-in chat can carry the command out. Without that, its never being carried out would show nothing. */
async function control(target, layout) {
  const cookie = cookies(await password(target, layout, "password sign-in"));
  const chat = await openMain(target, cookie, { headers: { origin, ...lab() } });
  const { name, command } = ghost();
  chat.socket.send(command);
  await until("the answer", () =>
    chat.socket.events.some((event) => event.requestId === command.requestId),
  );
  chat.socket.end();
  assert.ok(await carriedOut(target, layout, name), `${LABELS[layout]}: the command doesn't work`);
}

/** MDIST-34: a chat that ignores its close, after the agent had time to hibernate. */
async function ignoredClose(target, layout) {
  const signedIn = await password(target, layout, "password sign-in");
  const cookie = cookies(signedIn);
  const stubborn = await openMain(target, cookie, { headers: { origin, ...lab() }, polite: false });
  const before = await switches(target, "dropped");
  assert.equal((await auth(target, layout, "sign out", "/sign-out", {}, { cookie })).status, 200);
  await until("the chat is told to close", () => stubborn.socket.closed === 4401);
  await pause(IDLE_MS);
  const { name, command } = ghost();
  stubborn.socket.send(command);
  await pause(2_000);
  const after = await switches(target, "dropped");
  stubborn.socket.end();
  // Only the object knows whether the message got there: writing to a dead connection looks like success.
  const arrived = after.count > before.count;
  const restarted = after.boot !== before.boot;
  const made = await carriedOut(target, layout, name);
  const passed = made ? false : arrived && (restarted || !deployed) ? true : undefined;
  finding(
    "MDIST-34",
    `${LABELS[layout]}: what a signed-out client sends after ${IDLE_MS / 1000} s is dropped`,
    passed,
    made
      ? "it was carried out"
      : !arrived
        ? "nothing reached the object, so the connection was gone and the drop is untested"
        : `it arrived and was dropped; the object ${restarted ? "had started over" : "had not started over, so hibernation isn't shown"}`,
  );
}

/** MDIST-39: a command sent as soon as sign-out is answered, checked at connection or with each message. */
async function revocation(target, layout, mode, failing) {
  await switches(target, `check?mode=${mode}`);
  const cookie = cookies(await password(target, layout, "password sign-in"));
  const chat = await openMain(target, cookie, { headers: { origin, ...lab() } });
  // The agent refuses this many closes, so the chat stays open for several seconds.
  if (failing) await switches(target, "deafen?times=3");
  assert.equal((await auth(target, layout, "sign out", "/sign-out", {}, { cookie })).status, 200);
  const out = performance.now();
  const { name, command } = ghost();
  chat.socket.send(command);
  await until("the chat to close", () => chat.socket.closed !== undefined, 60_000);
  assert.equal(chat.socket.closed, 4401, JSON.stringify(chat.socket.events.at(-1)));
  const label = `${LABELS[layout]}, ${mode === "message" ? "each message" : "at connection"}${failing ? ", delivery failing" : ""}`;
  record(`sign-out until closed: ${label}`, layout, performance.now() - out);
  chat.socket.end();
  await pause(2_000);
  const made = await carriedOut(target, layout, name);
  const answer = chat.socket.events.find((event) => event.requestId === command.requestId);
  assert.ok(made || !answer || answer.ok, `refused for another reason: ${JSON.stringify(answer)}`);
  const what = "a command sent right after sign-out";
  if (mode === "message") finding("MDIST-39", `${label}: ${what} is refused`, !made);
  else saw("MDIST-39", `${label}: ${what}`, made ? "carried out" : "not carried out");
  await switches(target, "check?mode=connection");
}

/**
 * MDIST-39: whether a chat still gets what other chats cause once its session has ended, until it is closed. It sends
 * nothing itself. Another chat renames one bot again and again: a new one each time would run into the agent's limit.
 */
async function pushed(target, layout, mode, failing) {
  await switches(target, `check?mode=${mode}`);
  const signIn = async () => cookies(await password(target, layout, "password sign-in"));
  const cookie = await signIn();
  const ended = await chatAt(target, cookie);
  const other = await chatAt(target, await signIn());
  const ask = async (command) => {
    other.socket.send(command);
    const answer = () => other.socket.events.find((event) => event.requestId === command.requestId);
    await until("the other chat's answer", () => answer() !== undefined);
    assert.ok(answer().ok, JSON.stringify(answer()));
  };
  const got = (name) => JSON.stringify(ended.socket.events).includes(name);
  const bot = ghost();
  await ask(bot.command);
  // Which of the two announces a new bot is the agent's business.
  const made = () =>
    other.socket.events
      .flatMap(({ conversation, session }) => conversation ?? session?.conversations ?? [])
      .find(({ name }) => name === bot.name);
  await until("the bot", () => made() !== undefined);
  const conversationId = made().id;
  const rename = async () => {
    const { name, command } = ghost();
    await ask({ type: "bot.rename", requestId: command.requestId, conversationId, name });
    return name;
  };
  // Without this, never getting anything would show nothing.
  const before = await rename();
  await until("the update to reach a signed-in chat", () => got(before));
  if (failing) await switches(target, "deafen?times=3");
  assert.equal((await auth(target, layout, "sign out", "/sign-out", {}, { cookie })).status, 200);
  const out = performance.now();
  const since = () => performance.now() - out;
  const updates = [];
  do {
    updates.push({ name: await rename(), ms: since() });
    const next = since() + (deployed ? 250 : 100);
    await until("the next update", () => ended.socket.closed !== undefined || since() > next);
    assert.ok(since() < 60_000, "the chat wasn't closed in a minute");
  } while (ended.socket.closed === undefined);
  const closed = since();
  assert.equal(ended.socket.closed, 4401);
  other.socket.end();
  const reached = updates.filter(({ name }) => got(name));
  const last =
    reached.length === 0 ? "" : `, the last ${Math.round(reached.at(-1).ms)} ms after it`;
  saw(
    "MDIST-39",
    `${LABELS[layout]}, ${mode === "message" ? "each message" : "at connection"}${failing ? ", delivery failing" : ""}: updates made after sign-out`,
    `${reached.length} of ${updates.length} reached the signed-out chat${last}; closed by ${Math.round(closed)} ms`,
  );
  await switches(target, "check?mode=connection");
}

/** MDIST-37: a value saved in the settings reaches the object that decides, and ends what came before. */
async function reset(target) {
  const flow = (step, path, body, headers) =>
    call(target, `reset: ${step}`, `/flow${path}`, body, headers, target.address);
  // A new passkey each time: one that is already known is refused.
  let phone;

  const round = async (label) => {
    const asked = await flow("ask", "/reset/ask", {});
    assert.equal(asked.status, 200, asked.text);
    const proof = { cookie: cookies(asked), "x-enroll": "reset" };
    const from = performance.now() - asked.wall;
    phone = device(new URL(target.address).hostname, target.address);
    const started = performance.now();
    await target.saveSecret(JSON.parse(asked.text).value);
    let pending = 0;
    for (;;) {
      const status = await flow("status", "/reset/status", {}, proof);
      const state = status.status === 200 ? JSON.parse(status.text).state : undefined;
      if (state === "ready") break;
      assert.ok(performance.now() - started < 300_000, `not ready after 5 minutes: ${status.text}`);
      pending += 1;
      await pause(Math.min(1_000 * 2 ** Math.min(pending, 4), 10_000));
    }
    const seconds = (performance.now() - started) / 1000;
    record(`reset: ${label} rollout`, "object", seconds, "s");
    const offer = await flow(
      "enroll options",
      "/api/auth/passkey/generate-register-options",
      undefined,
      proof,
    );
    assert.equal(offer.status, 200, offer.text);
    const done = await flow(
      "enroll verify",
      "/api/auth/passkey/verify-registration",
      { response: phone.register(JSON.parse(offer.text)), name: label },
      { ...proof, cookie: `${proof.cookie}; ${cookies(offer)}` },
    );
    finding(
      "MDIST-37",
      `${label}: ready and enrolled`,
      done.status === 204,
      `${seconds.toFixed(1)} s, ${pending} pending answers`,
    );
    const cookie = await signIn();
    // From asking to being signed in with the new passkey. A person's own time to copy and click is not in it.
    record(`reset: ${label}, asked to signed in`, "object", (performance.now() - from) / 1000, "s");
    return cookie;
  };
  const signIn = async () => {
    const offer = await flow("sign-in options", "/api/auth/passkey/generate-authenticate-options");
    assert.equal(offer.status, 200, offer.text);
    const done = await flow(
      "sign-in verify",
      "/api/auth/passkey/verify-authentication",
      { response: phone.sign(JSON.parse(offer.text)) },
      { cookie: cookies(offer) },
    );
    assert.equal(done.status, 200, done.text);
    return cookies(done);
  };

  const before = await round("first setup");
  assert.equal((await flow("devices", "/devices", undefined, { cookie: before })).status, 200);
  await round("reset with a signed-in browser");
  const after = await flow("devices", "/devices", undefined, { cookie: before });
  finding(
    "MDIST-37",
    "the earlier session is refused after the reset",
    after.status === 403,
    String(after.status),
  );
}

// ---- Running it ----

const interrupted = () => {
  removeAll();
  rmSync(dir, { recursive: true, force: true });
  process.exit(1);
};

const targets = {};
try {
  if (deployed) {
    await confirmAccount();
    process.once("SIGINT", interrupted);
    // `reset-cli.mjs` relies on this failing, so that a mistyped name can't make a new Worker.
    const missing = wrangler(["secret", "list", "--name", "mdist-37-no-such-worker"]);
    // Any other failure, a network error say, shows nothing.
    const refused = /Worker "mdist-37-no-such-worker"[^\n]*not found/.test(
      missing.stdout + missing.stderr,
    );
    finding(
      "MDIST-37",
      "real Wrangler refuses to list the secrets of a missing Worker",
      missing.status === 0 ? false : refused ? true : undefined,
      refused ? "" : (missing.stderr ?? "").trim().split("\n")[0],
    );
  }
  for (const layout of LAYOUTS)
    targets[layout] = await (deployed ? deployedLayout(layout) : localLayout(layout));
  for (let round = 0; round < ROUNDS; round++)
    for (const layout of round % 2 ? LAYOUTS.toReversed() : LAYOUTS) {
      await latency(targets[layout], layout);
      console.log(`latency round ${round + 1}: ${LABELS[layout]}`);
    }
  speeds();
  // The control can't close chats.
  for (const layout of ["object", "worker", "split"]) {
    await control(targets[layout], layout);
    await ignoredClose(targets[layout], layout);
    for (const mode of ["connection", "message"])
      for (const failing of [false, true]) {
        await revocation(targets[layout], layout, mode, failing);
        await pushed(targets[layout], layout, mode, failing);
      }
  }
  await reset(targets.object);
  if (deployed) await pause(15_000);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", interrupted);
  for (const target of Object.values(targets)) await target.stop();
  if (deployed) removeAll();

  const events = eventsFrom(log);
  const round1 = (value) => Math.round(value * 10) / 10;
  const groups = new Map();
  for (const sample of samples) {
    const key = `${sample.step}|${sample.layout}`;
    groups.set(key, [...(groups.get(key) ?? []), sample]);
  }
  console.table(
    [...groups.values()].map((group) => {
      const values = group.map(({ value }) => value).toSorted((a, b) => a - b);
      return {
        step: group[0].step,
        layout: LABELS[group[0].layout],
        n: values.length,
        median: round1(median(values)),
        p95: round1(p95(values)),
        unit: group[0].unit,
      };
    }),
  );
  // Only what Cloudflare's log sampled and named. Calls between objects carry no step, so their CPU stays unknown.
  const cpu = new Map();
  for (const event of events) {
    if (typeof event.cpu !== "number") continue;
    const key = `${event.step}|${event.place}`;
    cpu.set(key, [...(cpu.get(key) ?? []), event.cpu]);
  }
  const cpuTable = [...cpu].map(([key, values]) => ({
    step: key.split("|")[0],
    place: key.split("|")[1],
    events: values.length,
    "CPU ms median": median(values),
    most: Math.max(...values),
  }));
  if (deployed) {
    console.table(cpuTable);
    const file = join(here, "validate-results.json");
    writeFileSync(file, JSON.stringify({ findings, samples, events }) + "\n");
    console.log(`Saved ${file}: steps, times and outcomes only.`);
  } else
    console.log("Local rehearsal: the steps work. Times and rollout mean nothing until deployed.");
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
