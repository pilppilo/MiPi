// Local proof of the reset owner link (MDIST-37), for the dashboard and the command line. Deploys nothing.
//   node --test safety.mjs reset-safety.mjs
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { origin } from "./auth.mjs";
import { device } from "./device.mjs";
import { setupLink } from "./handoff.mjs";
import {
  backup,
  cookieOf,
  from,
  installation,
  LOOSE,
  passkeyFlow,
  signedOut,
  until,
} from "./lab.mjs";
import { PREFIX } from "./owner.mjs";
import { HOUR_MS, resetValue } from "./reset.mjs";
import { resetFromTerminal, wranglerAt } from "./reset-cli.mjs";
import { resetPage } from "./reset-page.mjs";

const later = (ms) => ({ "x-lab-later": String(ms) });
const phoneOf = () => device("owner.test");
const PASSWORD = "the owner's first password";
/** Says that a request sets up or resets sign-in with its proof, and not with a session. */
const RESET = { "x-enroll": "reset" };
const offer = (flow, headers) =>
  flow.send("/api/auth/passkey/generate-register-options", { headers: { origin, ...headers } });
/** Nothing of these gets in any more. */
async function allOut(flow, { phones = [], cookies = [], password }) {
  for (const phone of phones) assert.ok((await flow.login(phone)).status >= 400, "a passkey");
  for (const cookie of cookies) assert.equal((await flow.listed(cookie)).status, 403, "a session");
  if (password !== undefined)
    assert.equal((await flow.passwordLogin(password)).status, 401, "a password");
}

// ---- Rule 1 ----
test("rule 1: asking changes nothing and stores nothing, whoever asks and however often", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const phone = phoneOf();
  const cookie = await flow.claimed(phone);
  await lab.stop();
  const before = lab.everything();
  await lab.restart();
  for (let n = 0; n < 40; n++) {
    const { proof, value } = await flow.reset(from(`203.0.113.${n}`));
    assert.equal((await flow.status(proof)).state, "pending");
    // Having asked opens nothing, and neither does knowing the value.
    assert.equal((await offer(flow, proof)).status, 403);
    assert.equal((await flow.post("/reset/open", { "x-reset": value })).status, 403);
  }
  await lab.stop();
  assert.deepEqual(lab.everything(), before);
  await lab.restart();
  assert.equal((await flow.listed(cookie)).status, 200);
  assert.equal((await flow.login(phone)).status, 200);
  await lab.stop();
});

// ---- Rule 2 ----
test("rule 2: a value works for one hour, up to the moment the passkey is confirmed", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const old = phoneOf();
  await flow.claimed(old);
  const { value, proof, left } = await flow.reset();
  // The clock moves on between setting the end and saying how long is left.
  assert.ok(left <= HOUR_MS && left > HOUR_MS - 5_000, String(left));
  await flow.save(value);
  assert.equal((await flow.status({ ...proof, ...later(HOUR_MS - 30_000) })).state, "ready");
  assert.equal((await offer(flow, { ...proof, ...later(HOUR_MS - 30_000) })).status, 200);
  const next = phoneOf();
  const finish = await flow.enrollment(next, proof);
  assert.equal((await flow.status({ ...proof, ...later(HOUR_MS) })).state, "expired");
  assert.equal((await offer(flow, { ...proof, ...later(HOUR_MS) })).status, 403);
  // Runs out between asking for the passkey and confirming it.
  assert.equal((await finish("", later(HOUR_MS))).status, 403);
  await allOut(flow, { phones: [next] });
  assert.equal((await flow.login(old)).status, 200);
  await lab.stop();
});

test("rule 2: a value works once, and one left in the settings does nothing", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const { value, proof } = await flow.reset();
  const phone = phoneOf();
  await flow.finish(phone, { value, proof });
  const cookie = cookieOf(await flow.login(phone));
  for (let n = 0; n < 2; n++) {
    assert.equal((await flow.status(proof)).state, "done");
    assert.equal((await offer(flow, proof)).status, 403);
    assert.equal((await flow.listed(cookie)).status, 200);
    // The setting still holds it at the next start, and also after another value came and went.
    if (n === 0) {
      await flow.save((await flow.reset()).value);
      assert.equal((await flow.status(proof)).state, "done");
    }
    await flow.save(value);
  }
  await lab.stop();
});

test("rule 2: a value that had run out before this start does nothing", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const phone = phoneOf();
  await flow.claimed(phone);
  const { installation: name, now } = await (
    await flow.send("/reset", { headers: { origin } })
  ).json();
  const proof = "p".repeat(32);
  const make = (expires) => ({
    value: resetValue({ installation: name, expires, proof }),
    proof: { cookie: `__Host-reset=${expires}.${proof}`, "x-enroll": "reset" },
  });
  // Neither one from the past nor one that would last longer than an hour.
  for (const expires of [now - 1, now + 2 * HOUR_MS]) {
    const made = make(expires);
    await flow.save(made.value);
    assert.equal((await offer(flow, made.proof)).status, 403, String(expires - now));
  }
  // The same way of making one does work with a good time, so the refusals above are about the time.
  const good = make(now + HOUR_MS - 60_000);
  await flow.save(good.value);
  assert.equal((await offer(flow, good.proof)).status, 200);
  await lab.stop();
});

// ---- Rule 3 ----
test("rule 3: only the browser that asked can finish", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const asked = await flow.reset();
  const other = await flow.reset();
  await flow.save(asked.value);
  const [, , expires, digest] = asked.value.split(".");
  const reset = { "x-enroll": "reset" };
  for (const headers of [
    {},
    reset,
    other.proof,
    // The setting itself, as someone sees it who can read the settings.
    { ...reset, cookie: `__Host-reset=${asked.value}` },
    { ...reset, cookie: `__Host-reset=${expires}.${digest}` },
    { ...reset, cookie: `__Host-reset=${expires}.${digest.slice(0, 32)}` },
    { ...reset, cookie: "__Host-reset=" },
    // The right proof with another time.
    { ...reset, cookie: asked.proof.cookie.replace(expires, String(Number(expires) + 1)) },
    { ...asked.proof, origin: "https://wrong.test" },
  ]) {
    assert.equal((await offer(flow, headers)).status, 403, JSON.stringify(headers));
    const verify = await flow.post("/api/auth/passkey/verify-registration", headers, {});
    assert.equal(verify.status, 403, JSON.stringify(headers));
  }
  // Someone else watching learns nothing about the value that was saved.
  assert.equal((await flow.status(other.proof)).state, "pending");
  assert.deepEqual(await flow.status({}), { state: "none" });
  assert.equal((await flow.status(asked.proof)).state, "ready");
  assert.equal((await offer(flow, asked.proof)).status, 200);
  await lab.stop();
});

// ---- Rule 4 ----
/** An owner with everything there is to end: two passkeys, a password, a session of each, and an open chat. */
async function established(lab) {
  const flow = passkeyFlow(lab);
  const phones = [phoneOf(), phoneOf()];
  const first = await flow.claimed(phones[0]);
  assert.equal((await (await flow.enrollment(phones[1], { cookie: first }))()).status, 204);
  assert.equal((await flow.setPassword(first, PASSWORD)).status, 204);
  const cookies = [
    first,
    cookieOf(await flow.login(phones[1])),
    cookieOf(await flow.passwordLogin(PASSWORD)),
  ];
  for (const cookie of cookies) assert.equal((await flow.listed(cookie)).status, 200);
  return { flow, phones, cookies, password: PASSWORD };
}
async function allIn({ flow, phones, cookies, password }) {
  for (const phone of phones) assert.equal((await flow.login(phone)).status, 200);
  for (const cookie of cookies) assert.equal((await flow.listed(cookie)).status, 200);
  assert.equal((await flow.passwordLogin(password)).status, 200);
}

test("rule 4: passkeys, password and sessions work until the new passkey is confirmed, then end together", async () => {
  const lab = await installation();
  const old = await established(lab);
  const { flow } = old;
  const { value, proof } = await flow.reset();
  await allIn(old);
  await flow.save(value);
  await allIn(old);
  const chats = [];
  for (const cookie of old.cookies) chats.push(await lab.at("lifecycle").chat(cookie));
  assert.deepEqual(
    chats.map((chat) => chat.status),
    [101, 101, 101],
  );
  const next = phoneOf();
  const finish = await flow.enrollment(next, proof);
  await allIn(old);
  for (const chat of chats) assert.equal(chat.closed, undefined);
  assert.equal((await finish()).status, 204);
  await allOut(flow, old);
  for (const chat of chats) await signedOut(chat);
  for (const cookie of old.cookies)
    assert.equal((await lab.at("lifecycle").chat(cookie)).status, 401);
  const cookie = cookieOf(await flow.login(next));
  assert.equal((await (await flow.listed(cookie)).json()).length, 1);
  await lab.restart();
  await allOut(flow, old);
  assert.equal((await flow.login(next)).status, 200);
  // The new owner sets a password of their own, and the old one stays out.
  assert.equal((await flow.setPassword(cookie, "the owner's second password")).status, 204);
  await allOut(flow, old);
  assert.equal((await flow.passwordLogin("the owner's second password")).status, 200);
  await lab.stop();
  for (const [table, rows] of [
    ["passkey", 1],
    ["account", 1],
    ["user", 1],
    ["devices", 2],
  ])
    assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}${table}`)[0].n, rows, table);
});

test("rule 4: a crash before the confirmation leaves the old ways, one right after leaves only the new", async () => {
  const lab = await installation();
  const old = await established(lab);
  const { flow } = old;
  const { value, proof } = await flow.reset();
  await flow.save(value);
  const next = phoneOf();
  assert.equal((await (await flow.enrollment(next, proof))("credential")).status, 500);
  await lab.restart();
  await allIn(old);
  await allOut(flow, { phones: [next] });
  assert.equal((await flow.status(proof)).state, "ready", "the same browser can go on");

  const chat = await lab.at("lifecycle").chat(old.cookies[0]);
  assert.equal((await (await flow.enrollment(next, proof))("committed")).status, 500);
  // No request wakes sign-in here: the alarm closes the chat.
  await signedOut(chat, 15_000);
  await lab.restart();
  await allOut(flow, old);
  // The answer got lost, so the page asks.
  assert.equal((await flow.status(proof)).state, "done");
  assert.equal((await flow.login(next)).status, 200);
  await lab.stop();
});

test("rule 4: what the old owner has under way when the reset is confirmed doesn't get in", async (t) => {
  const under = {
    "a passkey sign-in": {
      at: "signed in",
      go: async ({ flow, phones }, meet) => flow.answer(phones[0], await flow.ask(), meet),
      refused: 401,
    },
    "a password sign-in": {
      at: "signed in",
      go: ({ flow }, meet) => flow.passwordLogin(PASSWORD, meet),
      refused: 401,
    },
    "a password sign-in whose session isn't listed yet": {
      at: "password checked",
      go: ({ flow }, meet) => flow.passwordLogin(PASSWORD, meet),
      refused: 401,
    },
    "reading the notices": {
      at: "session",
      go: ({ flow, cookies }, meet) =>
        flow.send("/notices", { headers: { origin, cookie: cookies[0], ...meet } }),
      refused: 403,
    },
    "adding a passkey": {
      at: "credential",
      go: async ({ flow, cookies, planted }, meet) =>
        (await flow.enrollment(planted, { cookie: cookies[0] }))("", meet),
      refused: 403,
    },
    "setting a password": {
      at: "hashed",
      go: ({ flow, cookies }, meet) => flow.setPassword(cookies[0], "a planted password", meet),
      refused: 403,
    },
  };
  for (const [name, { at, go, refused }] of Object.entries(under))
    await t.test(name, async () => {
      const lab = await installation();
      const old = { ...(await established(lab)), planted: phoneOf() };
      const { flow } = old;
      const { value, proof } = await flow.reset();
      await flow.save(value);
      const next = phoneOf();
      const finish = await flow.enrollment(next, proof);
      const going = go(old, { "x-lab-meet": at });
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal((await finish("", { "x-lab-meet": "committed" })).status, 204);
      const late = await going;
      assert.equal(late.status, refused);
      assert.equal(late.headers.get("set-cookie"), null);
      await allOut(flow, { ...old, phones: [...old.phones, old.planted] });
      await allOut(flow, { password: "a planted password" });
      assert.equal((await flow.login(next)).status, 200);
      await lab.stop();
      assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}session`)[0].n, 1);
      assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}passkey`)[0].n, 1);
      assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}account`)[0].n, 0);
    });
});

// ---- Rule 5 ----
test("rule 5: chats, bots and settings stay, and the Vault stays locked", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const at = lab.at("lifecycle");
  const old = await flow.claimed(phoneOf());
  const chat = await at.chat(old);
  chat.send({
    type: "settings.update",
    requestId: "settings",
    ownerProfile: { ownerName: "Before the reset", timeZone: "Asia/Tokyo" },
  });
  chat.send({
    type: "bot.create",
    requestId: "bot",
    name: "Trail Guide",
    purpose: "Plans walks",
    profile: "default",
  });
  await until("the bot is made", () =>
    chat.events.some((event) => JSON.stringify(event).includes("Trail Guide")),
  );
  await at.admin(old, "note", "kept");
  await at.admin(old, "vaultStore", "master password", "a kept secret");
  assert.equal((await at.admin(old, "vaultUnlock", "master password")).result, true);
  assert.equal((await at.admin(old, "vaultRead")).result, "a kept secret");

  const { value, proof } = await flow.reset();
  await flow.save(value);
  // Unlocked again after the start, so the reset itself has something to lock.
  assert.equal((await at.admin(old, "vaultUnlock", "master password")).result, true);
  const before = await backup(at, old);
  const next = phoneOf();
  assert.equal((await (await flow.enrollment(next, proof))()).status, 204);
  const cookie = cookieOf(await flow.login(next));
  const saved = await backup(at, cookie);
  assert.ok(JSON.stringify(saved.rows).includes("Trail Guide"));
  assert.ok(JSON.stringify(saved.rows).includes("Before the reset"));
  assert.deepEqual(saved.rows, before.rows, "every stored row of the agent");

  assert.equal((await at.admin(cookie, "vaultRead")).result, "locked");
  assert.equal((await at.admin(cookie, "vaultUnlock", "a wrong guess")).result, false);
  assert.equal((await at.admin(cookie, "vaultRead")).result, "locked");
  assert.equal((await at.admin(old, "vaultRead")).status, 401);
  assert.equal((await at.admin(cookie, "vaultUnlock", "master password")).result, true);
  assert.equal((await at.admin(cookie, "vaultRead")).result, "a kept secret");
  await lab.stop();
});

// ---- Rule 6 ----
test("rule 6: the owner is told on the web, by Telegram and by push, once each and only of a reset", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const at = lab.at("lifecycle");
  const first = await flow.claimed(phoneOf());
  assert.deepEqual((await at.admin(first, "told")).result, [], "a first setup is no reset");
  const next = phoneOf();
  await flow.finish(next, await flow.reset());
  const cookie = cookieOf(await flow.login(next));
  const told = async () => (await at.admin(cookie, "told")).result;
  await until("both are told", async () => (await told()).length === 2);
  const [shown, ...more] = await (
    await flow.send("/notices", { headers: { origin, cookie } })
  ).json();
  assert.deepEqual([shown.kind, more], ["owner-reset", []]);
  assert.deepEqual((await told()).map(([channel]) => channel).toSorted(), ["push", "telegram"]);
  for (const [, notice] of await told()) assert.deepEqual(notice, shown);
  assert.equal((await flow.send("/notices", { headers: { origin } })).status, 403);
  await lab.restart();
  assert.equal((await flow.listed(cookie)).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal((await told()).length, 2, "nobody is told twice");
  await lab.stop();
  assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}notices`)[0].n, 0);
});

test("rule 6: a crash right after the reset loses no notice, and a channel that fails doesn't hold up the other", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const at = lab.at("lifecycle");
  const old = await flow.claimed(phoneOf());
  const { value, proof } = await flow.reset();
  await flow.save(value);
  assert.equal((await at.admin(old, "mute", "telegram", 3)).status, 200);
  const next = phoneOf();
  assert.equal((await (await flow.enrollment(next, proof))("committed")).status, 500);
  // Asked of the agent alone: no request wakes sign-in here, so its own alarm has to.
  const channels = async () => (await (await at.send("/told")).json()).map(([channel]) => channel);
  await until("push is told", async () => (await channels()).includes("push"), 10_000);
  assert.deepEqual(await channels(), ["push"]);
  await until("Telegram is told", async () => (await channels()).length === 2, 20_000);
  assert.deepEqual(await channels(), ["push", "telegram"]);
  assert.equal((await flow.login(next)).status, 200);
  await lab.stop();
});

// ---- Rule 8, a move and a changed address ----
test("rule 8: a backup brings no owner to a new installation, whose own value decides", async () => {
  const [here, there] = [await installation(), await installation()];
  const [flow, moved] = [passkeyFlow(here), passkeyFlow(there)];
  const [phone, next] = [phoneOf(), phoneOf()];
  const cookie = await flow.claimed(phone);
  assert.equal((await flow.setPassword(cookie, PASSWORD)).status, 204);
  await here.at("lifecycle").admin(cookie, "note", "moved along");
  const saved = await backup(here.at("lifecycle"), cookie);
  assert.ok(!JSON.stringify(saved).includes(PREFIX), "the backup names no sign-in table");

  // A value made for the old installation doesn't open the new one.
  const theirs = await flow.reset();
  await moved.save(theirs.value);
  assert.equal((await offer(moved, theirs.proof)).status, 403);
  const mine = await moved.claimed(next);
  const at = there.at("lifecycle");
  for (const step of [
    ["restoreBegin", saved.header, saved.confirm],
    ["restoreRows", saved.rows],
    ["restoreEnd", saved.counts],
  ]) {
    const answer = await at.admin(mine, ...step);
    assert.equal(answer.status, 200, `${step[0]}: ${answer.error}`);
  }
  assert.equal((await at.admin(mine, "note")).result, "moved along");
  await there.restart();
  await allOut(moved, { phones: [phone], cookies: [cookie], password: PASSWORD });
  assert.equal((await moved.login(next)).status, 200);
  await here.stop();
  await there.stop();
});

test("a changed address: old passkeys no longer work there, and a value asked for there brings the owner back", async () => {
  const lab = await installation();
  const before = passkeyFlow(lab);
  const phone = phoneOf();
  const cookie = await before.claimed(phone);
  await lab.at("lifecycle").admin(cookie, "note", "kept");
  const early = await before.reset();
  const address = "https://moved.test";
  await lab.restart({ address, reset: early.value });
  const flow = passkeyFlow(lab);
  assert.ok((await flow.login(phone)).status >= 400);
  // Asked for at the old address, so it doesn't count here.
  assert.equal((await offer(flow, { ...early.proof, origin: address })).status, 403);
  const next = device("moved.test", address);
  await flow.finish(next, await flow.reset());
  const back = cookieOf(await flow.login(next));
  assert.equal((await lab.at("lifecycle").admin(back, "note")).result, "kept");
  assert.equal((await flow.send("/devices", { headers: { origin: address, cookie } })).status, 403);
  await lab.stop();
});

// ---- Rule 9 ----
test("rule 9: a reset works in a browser that is still signed in, and only when it says so", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const old = phoneOf();
  const cookie = await flow.claimed(old);
  const { value, proof } = await flow.reset();
  await flow.save(value);
  const both = { cookie: `${cookie}; ${proof.cookie}` };
  // Adding a second passkey in that same browser is no reset.
  const second = phoneOf();
  assert.equal((await (await flow.enrollment(second, both))()).status, 204);
  assert.equal((await flow.login(old)).status, 200);
  assert.equal((await flow.status(proof)).state, "ready");
  // Signed in too long ago to add one, which is when a reset is needed.
  const next = phoneOf();
  const finish = await flow.enrollment(next, { ...both, "x-enroll": "reset", ...later(300_001) });
  assert.equal((await finish()).status, 204);
  await allOut(flow, { phones: [old, second], cookies: [cookie] });
  assert.equal((await flow.login(next)).status, 200);
  await lab.stop();
});

test("rule 9: a flood from strangers can't block a reset or fill the storage", async () => {
  const limits = {
    ...LOOSE,
    challenge: { window: 600, max: 2 },
    address: { window: 600, max: 2 },
    installation: { window: 600, max: 5 },
    pending: 5,
    networks: 8,
  };
  const lab = await installation(limits);
  const flow = passkeyFlow(lab);
  const cookie = await flow.claimed(phoneOf());
  assert.equal((await flow.setPassword(cookie, PASSWORD)).status, 204);
  const flood = async (start) => {
    const link = `${Date.now() + HOUR_MS}.${"x".repeat(32)}.ABCDEFGH`;
    for (let n = start; n < start + 25; n++) {
      const who = from(`203.0.113.${n}`);
      await Promise.all([
        flow.reset(who),
        flow.post("/reset/status", { ...who, "x-reset": link }),
        flow.post("/reset/open", { ...who, "x-reset": link }),
        flow.ask(who),
        flow.passwordLogin("a wrong password", who),
        offer(flow, { ...who, "x-enroll": "reset", cookie: `__Host-reset=${link.slice(0, 46)}` }),
      ]);
    }
  };
  // The owner sits behind an address that is already refused everything else.
  const mine = from("203.0.113.1");
  await flood(0);
  assert.equal((await flow.passwordLogin(PASSWORD, from("198.51.100.1"))).status, 429);
  const { value, proof } = await flow.reset(mine);
  await flood(25);
  await flow.save(value);
  await flood(50);
  const next = phoneOf();
  const finish = await flow.enrollment(next, { ...proof, ...mine });
  await flood(75);
  assert.equal((await finish()).status, 204);
  assert.equal((await flow.login(next, from("198.51.100.2"))).status, 200);
  await lab.stop();
  const rows = lab.everything();
  assert.ok(rows[PREFIX + "verification"].length <= 5);
  assert.ok(rows[PREFIX + "limits"].length <= 9);
  assert.equal(rows[PREFIX + "resets"].length, 2, "only the two values the owner saved");
});

// ---- What the setting can hold ----
test("a setting that is absent or no good lets nobody in and cancels nothing", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const { value, proof } = await flow.reset();
  // Before any good value: a new installation refuses, and says no more than that it waits.
  const [name, tag, expires, digest] = value.split(".");
  const join = (...parts) => parts.join(".");
  const bad = [
    undefined,
    "",
    " ",
    "mipi-reset",
    "off",
    digest,
    join(name, tag, expires, ""),
    join(name, tag, expires, digest.slice(1)),
    join(name, tag, expires, digest.toUpperCase()),
    join(name, tag, "soon", digest),
    join(name, tag, "0000000000000", digest),
    // Another installation's, well formed.
    join(name, "0".repeat(16), expires, "a".repeat(64)),
    `${value} ${value}`,
    `${value}x`,
  ];
  for (const setting of bad) {
    await flow.save(setting);
    const { state } = await flow.status(proof);
    assert.equal(state, "pending", String(setting));
    assert.equal((await offer(flow, proof)).status, 403, String(setting));
  }
  await flow.save(`  ${value}\n`);
  const phone = phoneOf();
  const finish = await flow.enrollment(phone, proof);
  // The last one is another installation's again, and one this object hasn't seen.
  for (const setting of [...bad, join(name, "0".repeat(16), expires, "b".repeat(64))]) {
    await flow.save(setting);
    assert.equal((await flow.status(proof)).state, "ready", String(setting));
  }
  // The passkey asked for before all those starts still counts.
  assert.equal((await finish()).status, 204);
  assert.equal((await flow.login(phone)).status, 200);
  await lab.stop();
});

test("a newer value replaces the one before it, which can't come back", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const [first, second] = [await flow.reset(), await flow.reset()];
  await flow.save(first.value);
  const stale = await flow.enrollment(phoneOf(), first.proof);
  await flow.save(second.value);
  assert.equal((await flow.status(first.proof)).state, "replaced");
  assert.equal((await stale()).status, 403);
  // Versions that take turns during a rollout: the older one brings its own setting along, or none.
  for (const setting of [first.value, undefined, second.value, first.value]) {
    await flow.save(setting);
    assert.equal((await flow.status(first.proof)).state, "replaced");
    assert.equal((await flow.status(second.proof)).state, "ready");
    assert.equal((await offer(flow, first.proof)).status, 403);
  }
  const phone = phoneOf();
  assert.equal((await (await flow.enrollment(phone, second.proof))()).status, 204);
  assert.equal((await flow.login(phone)).status, 200);
  await lab.stop();
});

test("confirmations at the same time make one owner, at first setup and at a reset", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const together = { "x-lab-meet": "credential" };
  for (const round of ["first setup", "reset"]) {
    const { value, proof } = await flow.reset();
    await flow.save(value);
    const phones = [phoneOf(), phoneOf()];
    const finish = [];
    for (const phone of phones) finish.push(await flow.enrollment(phone, proof));
    const statuses = (await Promise.all(finish.map((done) => done("", together)))).map(
      (response) => response.status,
    );
    assert.deepEqual(statuses.toSorted(), [204, 403], round);
    await lab.restart();
    const winner = statuses.indexOf(204);
    assert.equal((await flow.login(phones[winner])).status, 200, round);
    await allOut(flow, { phones: [phones[1 - winner]] });
  }
  await lab.stop();
});

test("a first setup that crashes can be finished by the same browser", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const { value, proof } = await flow.reset();
  await flow.save(value);
  const phone = phoneOf();
  assert.equal((await (await flow.enrollment(phone, proof))("credential")).status, 500);
  await lab.restart();
  assert.equal((await flow.status(proof)).state, "ready");
  assert.equal((await (await flow.enrollment(phone, proof))("committed")).status, 500);
  await lab.restart();
  assert.equal((await flow.status(proof)).state, "done");
  assert.equal((await flow.login(phone)).status, 200);
  await lab.stop();
});

// ---- The password ----
test("a password is set after a fresh sign-in, is limited before the hash, and a new one ends the old", async () => {
  const lab = await installation({
    ...LOOSE,
    address: { window: 600, max: 3 },
    installation: { window: 600, max: 5 },
  });
  const flow = passkeyFlow(lab);
  const phone = phoneOf();
  assert.equal((await flow.passwordLogin(PASSWORD)).status, 404);
  const cookie = await flow.claimed(phone);
  assert.equal((await flow.passwordLogin(PASSWORD)).status, 401);
  assert.equal((await flow.setPassword(cookie, PASSWORD, later(300_001))).status, 403);
  assert.equal((await flow.setPassword("", PASSWORD)).status, 403);
  for (const bad of ["too short", "x".repeat(129), 12, undefined])
    assert.equal((await flow.setPassword(cookie, bad)).status, 400);
  assert.equal((await flow.setPassword(cookie, PASSWORD)).status, 204);
  const entered = await flow.passwordLogin(PASSWORD, from("198.51.100.1"));
  assert.equal(entered.status, 200);
  const other = cookieOf(entered);
  // Better Auth's own way to sign up or change it stays closed.
  for (const path of ["sign-up/email", "change-password", "set-password", "reset-password"])
    assert.equal((await flow.post(`/api/auth/${path}`, { cookie }, {})).status, 404, path);
  assert.equal((await flow.setPassword(cookie, "another password")).status, 204);
  assert.equal((await flow.listed(other)).status, 403);
  assert.equal((await flow.listed(cookie)).status, 200);
  const statuses = [];
  for (let n = 0; n < 5; n++)
    statuses.push((await flow.passwordLogin(PASSWORD, from("203.0.113.1"))).status);
  assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
  // Over all addresses: one good sign-in and three wrong ones leave one of five.
  assert.equal((await flow.passwordLogin("another password", from("203.0.113.2"))).status, 200);
  await lab.restart();
  assert.equal((await flow.passwordLogin("another password", from("203.0.113.3"))).status, 429);
  assert.equal((await flow.login(phone)).status, 200);
  await lab.stop();
});

test("a first setup with only a password takes the same proof, once, and survives a crash", async () => {
  const lab = await installation(LOOSE, { hasher: true });
  const flow = passkeyFlow(lab);
  const { value, proof } = await flow.reset();
  const other = await flow.reset();
  // Before the value is saved, and for anyone without this browser's proof, there is no setup.
  assert.equal((await flow.setPassword(proof.cookie, PASSWORD, RESET)).status, 403);
  await flow.save(value);
  for (const headers of [{}, RESET, other.proof, { cookie: proof.cookie }])
    assert.equal((await flow.post("/password", headers, { password: PASSWORD })).status, 403);
  assert.equal((await flow.setPassword(proof.cookie, "too short", RESET)).status, 400);
  const late = { ...RESET, ...later(HOUR_MS + 1) };
  assert.equal((await flow.setPassword(proof.cookie, PASSWORD, late)).status, 403);
  // The hasher fails, then sign-in stops before anything is written: still nobody's, and the same browser goes on.
  for (const fault of [{ "x-lab-hasher": "crash" }, { "x-lab-stop": "hashed" }]) {
    const failed = await flow.setPassword(proof.cookie, PASSWORD, { ...RESET, ...fault });
    assert.equal(failed.status, 500, JSON.stringify(fault));
    await lab.restart();
    assert.equal((await flow.status(proof)).state, "ready");
    assert.equal((await flow.passwordLogin(PASSWORD)).status, 404, "still unclaimed");
  }
  // Two at once make one owner, whose password is the winner's.
  const meet = { ...RESET, "x-lab-meet": "hashed" };
  const both = ["the first of two passwords", "the second of two passwords"];
  const statuses = (
    await Promise.all(both.map((password) => flow.setPassword(proof.cookie, password, meet)))
  ).map((response) => response.status);
  assert.deepEqual(statuses.toSorted(), [204, 403]);
  await lab.restart();
  const winner = statuses.indexOf(204);
  assert.equal((await flow.status(proof)).state, "done");
  assert.equal((await flow.setPassword(proof.cookie, PASSWORD, RESET)).status, 403, "replay");
  assert.equal((await flow.passwordLogin(both[1 - winner])).status, 401);
  const entered = await flow.passwordLogin(both[winner]);
  assert.equal(entered.status, 200);
  const cookie = cookieOf(entered);
  const chat = await lab.at("lifecycle").chat(cookie);
  assert.equal(chat.status, 101);
  // A passkey as the second way in, from that sign-in.
  const phone = phoneOf();
  assert.equal((await (await flow.enrollment(phone, { cookie }))()).status, 204);
  assert.equal((await flow.login(phone)).status, 200);
  await lab.stop();
  assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}user`)[0].n, 1);
  assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}events`)[0].n, 0, "no reset notice");
});

test("a reset to only a password ends everything old, also through a crash and while strangers keep the check busy", async () => {
  const lab = await installation(LOOSE, { hasher: true });
  const old = await established(lab);
  const { flow } = old;
  const { value, proof } = await flow.reset();
  await flow.save(value);
  await allIn(old);
  const chat = await lab.at("lifecycle").chat(old.cookies[0]);
  assert.equal(chat.status, 101);
  const next = "the owner's next password";
  const stranger = flow.passwordLogin("a wrong password", { "x-lab-hasher": "3000" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await flow.passwordLogin(PASSWORD)).status, 429, "the check is busy");
  const crash = { ...RESET, "x-lab-stop": "committed" };
  assert.equal((await flow.setPassword(proof.cookie, next, crash)).status, 500);
  await stranger;
  // The sign-in object started over. The chat still closes, and the agent was never restarted.
  await signedOut(chat);
  await allOut(flow, old);
  const entered = await flow.passwordLogin(next);
  assert.equal(entered.status, 200);
  const notices = await flow.send("/notices", { headers: { origin, cookie: cookieOf(entered) } });
  assert.deepEqual(
    (await notices.json()).map(({ kind }) => kind),
    ["owner-reset"],
  );
  await lab.stop();
  for (const [table, rows] of [
    ["passkey", 0],
    ["account", 1],
    ["user", 1],
    ["devices", 1],
  ])
    assert.equal(lab.stored(`SELECT count(*) AS n FROM ${PREFIX}${table}`)[0].n, rows, table);
});

test("the reset flow's password goes to the hasher, and one that fails lets nobody in", async () => {
  const lab = await installation(LOOSE, { hasher: true, hashMs: 1_000 });
  const flow = passkeyFlow(lab);
  const cookie = await flow.claimed(phoneOf());
  const crash = { "x-lab-hasher": "crash" };
  assert.equal((await flow.setPassword(cookie, PASSWORD, crash)).status, 500);
  assert.equal((await flow.passwordLogin(PASSWORD)).status, 401, "nothing was set");
  assert.equal((await flow.setPassword(cookie, PASSWORD)).status, 204);
  for (const how of ["crash", "4000"]) {
    const failed = await flow.passwordLogin(PASSWORD, { "x-lab-hasher": how });
    assert.ok(failed.status >= 500, `${how}: ${failed.status}`);
    assert.equal(cookieOf(failed), "", `${how}: no session`);
    assert.equal((await flow.listed(cookie)).status, 200);
    assert.equal((await flow.passwordLogin(PASSWORD)).status, 200, `after ${how}`);
  }
  await lab.stop();
});

// ---- The page, for the dashboard (rule 7) ----
/** A browser on this installation, as far as `reset-page.mjs` needs one. Time passes only while it waits. */
function browserOn(lab, flow, { href = `${lab.address}/setup`, cookie = "", during } = {}) {
  let clock = 0;
  const browser = {
    shown: [],
    waits: [],
    sent: [],
    cookie,
    location: { href, origin: lab.address },
    history: {
      replaceState: (_state, _title, path) =>
        (browser.location.href = new URL(path, lab.address).href),
    },
    show: (view) => browser.shown.push(view),
    now: () => clock,
    wait: async (ms) => {
      browser.waits.push(ms);
      clock += ms;
      await during?.(browser);
    },
    fetch: async (path, init) => {
      browser.sent.push([browser.location.href, path, init]);
      const fault = browser.fault?.(path);
      if (fault !== undefined) return fault;
      const response = await flow.send(path, {
        ...init,
        headers: { origin: lab.address, cookie: browser.cookie, ...init.headers, ...later(clock) },
      });
      if (response.headers.has("set-cookie")) browser.cookie = cookieOf(response);
      return response;
    },
    proof: () => ({ cookie: browser.cookie, "x-enroll": "reset" }),
    last: () => browser.shown.at(-1),
  };
  browser.page = resetPage(browser);
  return browser;
}

test("rule 7: the page shows the value, the exact place for it and the warning, and waits out the rollout", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  let polls = 0;
  const browser = browserOn(lab, flow, {
    during: async (self) => {
      polls += 1;
      // An older version without the route, an error, no answer at all, then the new version.
      const faults = {
        2: () => new Response(null, { status: 404 }),
        3: () => new Response("busy", { status: 503 }),
        4: () => Promise.reject(new Error("offline")),
        5: () => new Response("<html>", { status: 200 }),
      };
      self.fault = faults[polls];
      if (polls === 7) await flow.save(self.shown[1].value);
    },
  });
  await browser.page.load();
  assert.equal(browser.last().view, "start");
  await browser.page.start();
  const waiting = browser.shown[1];
  assert.equal(waiting.view, "waiting");
  assert.match(
    waiting.warning,
    /only paste a value you just copied from this page of your own MiPi/i,
  );
  assert.match(waiting.warning, /someone sent you a value/);
  assert.deepEqual(waiting.actions, ["Copy verification value", "Open Cloudflare settings"]);
  assert.equal(waiting.status, "Waiting for verification");
  const steps = waiting.steps.join(" ");
  assert.match(steps, /"mipi"/);
  assert.match(steps, /MIPI_RESET_OWNER/);
  assert.match(waiting.settings, /^https:\/\/dash\.cloudflare\.com\/.*\/mipi\//);
  assert.deepEqual(
    browser.shown.map(({ view }) => view),
    ["start", "waiting", "ready"],
  );
  assert.deepEqual(browser.waits, [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000]);
  assert.match(browser.last().text, /Every earlier passkey, password and session ends/);
  const secret = browser.cookie.split(".").at(-1);
  assert.ok(!JSON.stringify(browser.shown).includes(secret), "no view has the secret half");
  const phone = phoneOf();
  assert.equal((await (await flow.enrollment(phone, browser.proof()))()).status, 204);
  await browser.page.load();
  assert.equal(browser.last().view, "done");
  await lab.stop();
});

test("the page keeps its value over a reload, stops after an hour and offers a fresh start", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const { proof, value } = await flow.reset();
  const browser = browserOn(lab, flow, { cookie: proof.cookie });
  await browser.page.load();
  assert.equal(browser.shown[0].value, value, "the same value as before the reload");
  assert.equal(browser.last().view, "expired");
  assert.deepEqual(browser.last().actions, ["Start again"]);
  const spent = browser.waits.reduce((sum, ms) => sum + ms, 0);
  assert.ok(spent > HOUR_MS - 60_000 && spent <= HOUR_MS, String(spent));

  // Starting again gives another value, and an earlier round that still waits draws nothing any more.
  let restarted;
  const twice = browserOn(lab, flow, {
    during: async (self) => {
      if (restarted !== undefined) {
        if (self.waits.length === 3) await flow.save(self.last().value);
        return;
      }
      restarted = self.page.start();
      await until("the second value", () => self.shown.length === 3);
    },
  });
  await twice.page.load();
  await twice.page.start();
  await restarted;
  const values = twice.shown.filter(({ view }) => view === "waiting").map((view) => view.value);
  assert.equal(new Set(values).size, 2);
  assert.equal(twice.shown.filter(({ view }) => view === "ready").length, 1);
  await lab.stop();
});

test("the page says so when the browser keeps no cookie, and when MiPi can't be reached", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const forgetful = browserOn(lab, flow, { during: (self) => (self.cookie = "") });
  await forgetful.page.load();
  await forgetful.page.start();
  assert.equal(forgetful.last().view, "forgotten");
  assert.match(forgetful.last().text, /cookies/);
  assert.equal(forgetful.waits.length, 1, "it doesn't wait out the hour");

  const link = setupLink(origin, Date.now() + HOUR_MS, "t".repeat(32));
  for (const [href, go] of [
    [`${origin}/setup`, (page) => page.start()],
    [link, (page) => page.code("ABCDEFGH")],
  ])
    for (const fault of [
      () => Promise.reject(new Error("offline")),
      () => new Response("busy", { status: 503 }),
      () => new Response("<html>"),
    ]) {
      const browser = browserOn(lab, flow, { href });
      await browser.page.load();
      const { view } = browser.last();
      browser.fault = fault;
      await go(browser.page);
      assert.equal(browser.last().view, view, "the same step, to try again");
      assert.match(browser.last().error, /didn't answer/);
    }
  await lab.stop();
});

// ---- The command line ----
const folder = mkdtempSync(join(tmpdir(), "mdist-wrangler-"));
after(() => rmSync(folder, { recursive: true, force: true }));
/** Stands in for Wrangler's script: writes down what it was given, and knows one Worker. */
const script = join(folder, "wrangler.mjs");
writeFileSync(
  script,
  `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const input = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(join(folder, "calls.jsonl"))}, JSON.stringify({ args, input }) + "\\n");
if (args.at(-1) !== "mipi") { console.log("Asked your account."); console.error("This Worker does not exist on your account."); process.exit(1); }
`,
);

/** Runs the helper against this installation. `open` gets the link once its file is opened. */
async function terminal(lab, flow, more = {}) {
  rmSync(join(folder, "calls.jsonl"), { force: true });
  const run = { said: [], asked: [], calls: [], file: undefined };
  const wrangler = wranglerAt(script);
  try {
    run.result = await resetFromTerminal({
      address: lab.address,
      worker: "mipi",
      interactive: true,
      fetch: (url, init) => flow.send(url.slice(lab.address.length), init),
      wrangler: async (args, input) => {
        await wrangler(args, input);
        if (args[1] === "put") await flow.save(input);
      },
      say: (line) => run.said.push(line),
      confirm: async (question) => {
        run.asked.push(question);
        return true;
      },
      wait: () => new Promise((resolve) => setTimeout(resolve, 20)),
      ...more,
      open: async (file) => {
        run.file = file;
        run.mode = statSync(file).mode & 0o777;
        run.link = JSON.parse(/location\.replace\((".*?")\)/.exec(readFileSync(file, "utf8"))[1]);
        run.code = run.said.join("\n").match(/[0-9A-Z]{4}-[0-9A-Z]{4}/)[0];
        await more.open?.(run);
      },
    });
  } catch (error) {
    run.error = error.message;
  }
  if (existsSync(join(folder, "calls.jsonl")))
    run.calls = readFileSync(join(folder, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  return run;
}

test("the command line saves a value and opens a link that is worth nothing without the terminal's code", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const old = phoneOf();
  const cookie = await flow.claimed(old);
  let browser;
  const run = await terminal(lab, flow, {
    open: async ({ link, code }) => {
      const [expires, ticket] = new URL(link).hash.slice(1).split(".");
      const typed = code.replace("-", "");
      // Copied into another browser: the link alone, with a wrong code, or passed off as a cookie.
      const thief = browserOn(lab, flow, { href: link });
      await thief.page.load();
      for (const guess of ["", "00000000", typed.slice(1)]) {
        await thief.page.code(guess);
        assert.match(thief.last().error, /doesn't work/);
      }
      for (const forged of [`${expires}.${ticket}`, `${expires}.${ticket}.${typed}`])
        assert.equal(
          (await offer(flow, { "x-enroll": "reset", cookie: `__Host-reset=${forged}` })).status,
          403,
        );
      const direct = { "x-enroll": "reset", "x-reset": `${expires}.${ticket}.${typed}` };
      assert.equal((await offer(flow, direct)).status, 403, "the link must be traded first");
      assert.equal(thief.cookie, "");

      browser = browserOn(lab, flow, { href: link });
      await browser.page.load();
      assert.equal(browser.location.href, `${lab.address}/setup`);
      await browser.page.code(` ${code.toLowerCase()} `);
      assert.equal(browser.last().view, "ready");
      for (const [href, path] of browser.sent) {
        assert.ok(!href.includes("#"), "sent only once the link is out of the address bar");
        assert.ok(!path.includes(ticket));
      }
      // Now even the link with the right code is worth nothing elsewhere.
      await thief.page.code(code);
      assert.match(thief.last().error, /doesn't work/);
      assert.equal((await offer(flow, thief.proof())).status, 403);
    },
  });
  assert.equal(run.error, undefined);
  assert.equal(run.result, true);
  assert.equal((await flow.listed(cookie)).status, 200, "the old session works until the end");
  const phone = phoneOf();
  assert.equal((await (await flow.enrollment(phone, browser.proof()))()).status, 204);
  await allOut(flow, { phones: [old], cookies: [cookie] });
  assert.equal((await flow.login(phone)).status, 200);

  assert.match(run.asked[0], /https:\/\/owner\.test, on the Worker "mipi"/);
  assert.deepEqual(
    run.calls.map(({ args }) => args),
    [
      ["secret", "list", "--name", "mipi"],
      ["secret", "put", "MIPI_RESET_OWNER", "--name", "mipi"],
    ],
  );
  const ticket = new URL(run.link).hash.split(".")[1];
  const output = JSON.stringify([run.said, run.asked, run.calls, run.file]);
  assert.ok(!output.includes(ticket), "the link's half is in no output, argument or setting");
  assert.ok(!JSON.stringify(run.calls).includes(run.code.replace("-", "")));
  if (process.platform !== "win32") assert.equal(run.mode, 0o600);
  assert.equal(existsSync(run.file), false, "the file is gone");
  await lab.stop();
});

test("a link that was opened survives a restart, runs out after its hour, and works once", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  let browser;
  const run = await terminal(lab, flow, {
    open: async ({ link, code }) => {
      browser = browserOn(lab, flow, { href: link });
      await browser.page.load();
      await browser.page.code(code);
    },
  });
  assert.equal(run.error, undefined);
  await lab.restart();
  assert.equal((await flow.status(browser.proof())).state, "ready");
  assert.equal((await offer(flow, { ...browser.proof(), ...later(HOUR_MS) })).status, 403);
  // A later time written into the cookie doesn't make the value last longer.
  const [name, secret] = browser.cookie.split(".");
  const [cookieName, time] = name.split("=");
  const stretched = `${cookieName}=${Number(time) + HOUR_MS}.${secret}`;
  const late = { cookie: stretched, "x-enroll": "reset", ...later(HOUR_MS) };
  assert.equal((await flow.status(late)).state, "expired");
  assert.equal((await offer(flow, late)).status, 403);
  const phone = phoneOf();
  assert.equal((await (await flow.enrollment(phone, browser.proof()))()).status, 204);
  assert.equal((await flow.status(browser.proof())).state, "done");
  assert.equal((await offer(flow, browser.proof())).status, 403);
  const again = browserOn(lab, flow, { href: run.link });
  await again.page.load();
  await again.page.code(run.code);
  assert.match(again.last().error, /doesn't work/);
  await lab.stop();
});

test("the command line stops before it saves anything where it shouldn't", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  // Wrangler would make this Worker if it were told to save a secret in it.
  const typo = await terminal(lab, flow, { worker: "mipi-typo" });
  assert.match(typo.error, /does not exist/);
  assert.match(typo.error, /Asked your account/, "Wrangler says some things on stdout");
  assert.deepEqual(
    typo.calls.map(({ args }) => args[1]),
    ["list"],
  );
  const logged = await terminal(lab, flow, { interactive: false });
  assert.match(logged.error, /terminal of your own/);
  const no = await terminal(lab, flow, { confirm: async () => false });
  assert.equal(no.result, false);
  const stranger = await terminal(lab, flow, {
    fetch: async () => new Response(null, { status: 404 }),
  });
  assert.match(stranger.error, /doesn't answer as a MiPi/);
  for (const { calls, said } of [logged, no, stranger]) assert.deepEqual([calls, said], [[], []]);

  // The right account, but another Worker's address: the value never shows up, and no link is made.
  const elsewhere = await terminal(lab, flow, { wrangler: async () => {} });
  assert.match(elsewhere.error, /doesn't see the new setting/);
  assert.equal(elsewhere.file, undefined);
  const ignored = await terminal(lab, flow);
  assert.match(ignored.error, /code wasn't entered/);
  assert.equal(existsSync(ignored.file), false);
  await lab.stop();
});

test("the command line takes an address with a slash or a path, and nothing that isn't one", async () => {
  const lab = await installation();
  const flow = passkeyFlow(lab);
  const asked = [];
  const run = (address) =>
    terminal(lab, flow, {
      address,
      fetch: (url, init) => {
        asked.push(url);
        return flow.send(url.slice(lab.address.length), init);
      },
      confirm: async () => false,
    });
  for (const address of [`${origin}/`, `${origin}/setup?a=b#c`, `${origin}/</script>`])
    assert.equal((await run(address)).result, false, address);
  assert.deepEqual(asked, Array(3).fill(`${origin}/reset`));
  for (const address of ["owner.test", "", "file:///etc", "javascript:alert(1)"])
    assert.match((await run(address)).error, /full address/, address);
  assert.equal(asked.length, 3);
  await lab.stop();
});

test("the link carries its half only in the fragment", () => {
  const link = new URL(setupLink(origin, 1798750000000, "t".repeat(32)));
  assert.equal(link.origin + link.pathname + link.search, `${origin}/setup`);
  assert.equal(link.hash, `#1798750000000.${"t".repeat(32)}`);
});
