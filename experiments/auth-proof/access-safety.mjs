// Local proof that Cloudflare Access and MiPi's own sign-in work together (MDIST-34). The Access logins are made and
// signed here: no Cloudflare account, team or login is involved. Deploys nothing.
//   node --test safety.mjs reset-safety.mjs access-safety.mjs
import assert from "node:assert/strict";
import { before, test } from "node:test";
import {
  AUD,
  now,
  OWNER_EMAIL,
  SERVICE_ID,
  serviceClaims,
  signer,
  TEAM,
  userClaims,
} from "../../test/helpers/access.ts";
import { origin } from "./auth.mjs";
import { device } from "./device.mjs";
import { backup, codeOf, cookieOf, installation, LOOSE, passkeyFlow, signedOut } from "./lab.mjs";
import { resetFromTerminal } from "./reset-cli.mjs";

const SETTINGS = {
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  ACCESS_OWNER_EMAIL: OWNER_EMAIL,
  ACCESS_SERVICE_CLIENT_ID: SERVICE_ID,
};
let team, stranger;
before(async () => {
  team = await signer("key-1");
  // The same key id with another key: a forged login.
  stranger = await signer("key-1");
});

const jwt = (token) => ({ "cf-access-jwt-assertion": token });
const ownerLogin = async () => jwt(await team.sign(userClaims()));
const serviceLogin = async (claims) => jwt(await team.sign(serviceClaims(claims)));
const behindAccess = () => installation(LOOSE, { access: SETTINGS, keys: [team.jwk] });
/** A script sends no cookie and no `Origin`. */
const SCRIPT = undefined;
const phoneOf = () => device("owner.test");

/**
 * What the owner's side can do, by name, with these headers on every request: the status of each. `cookie` is a MiPi
 * session, or empty. None of these changes anything when it is refused.
 */
async function doors(lab, headers, cookie) {
  const flow = passkeyFlow(lab, headers);
  const at = lab.at("lifecycle", headers);
  const chat = await at.chat(cookie);
  chat.end?.();
  const begun = (await at.admin(cookie, "exportBegin")).status;
  // Only one export runs at a time.
  if (begun === 200) await at.admin(cookie, "exportEnd");
  return {
    chat: chat.status,
    devices: (await flow.listed(cookie)).status,
    signIn: (await flow.ask()).status,
    askReset: (await flow.post("/reset/ask")).status,
    status: (await at.admin(cookie, "adminStatus")).status,
    export: begun,
    vault: (await at.admin(cookie, "vaultRead")).status,
  };
}
const all = (status, result) =>
  Object.fromEntries(Object.keys(result).map((name) => [name, status]));

test("an Access login alone makes nobody the owner, also on a fresh installation", async () => {
  const lab = await behindAccess();
  const login = await ownerLogin();
  const flow = passkeyFlow(lab, login);
  assert.deepEqual(await doors(lab, login, ""), {
    chat: 401,
    devices: 404,
    signIn: 404,
    askReset: 200,
    status: 401,
    export: 401,
    vault: 401,
  });
  // Asking for a setup is open to anyone past Access, and on its own gets no further than without it.
  const { proof } = await flow.reset();
  const offer = await flow.send("/api/auth/passkey/generate-register-options", {
    headers: { origin, ...proof },
  });
  assert.equal(offer.status, 403);
  assert.equal((await flow.status(proof)).state, "pending");

  // The same for the flow with an installer's proof.
  const at = lab.at("separate", login);
  assert.equal(
    await codeOf(
      await at.auth("/sign-up/email", {
        name: "A",
        email: OWNER_EMAIL,
        password: "a long password",
      }),
    ),
    "NOT_THE_INSTALLER",
  );
  await lab.stop();
});

test("the owner needs both an Access login and a MiPi session", async () => {
  const lab = await behindAccess();
  const login = await ownerLogin();
  const flow = passkeyFlow(lab, login);
  const phone = phoneOf();
  const cookie = await flow.claimed(phone);

  const both = await doors(lab, login, cookie);
  assert.deepEqual(both, {
    chat: 101,
    devices: 200,
    signIn: 200,
    askReset: 200,
    status: 200,
    export: 200,
    vault: 200,
  });
  // A session without Access gets nowhere, not even to sign in.
  const sessionOnly = await doors(lab, {}, cookie);
  assert.deepEqual(sessionOnly, all(401, sessionOnly));
  // Access without a session gets to the sign-in page's calls and no further.
  const accessOnly = await doors(lab, login, "");
  assert.deepEqual(accessOnly, {
    chat: 401,
    devices: 403,
    signIn: 200,
    askReset: 200,
    status: 401,
    export: 401,
    vault: 401,
  });
  await lab.stop();
});

test("forged, expired and foreign logins are refused, also with a live session", async () => {
  const lab = await behindAccess();
  const login = await ownerLogin();
  const cookie = await passkeyFlow(lab, login).claimed(phoneOf());
  const signed = async (change) => jwt(await team.sign(userClaims(change)));
  const unsigned = (header) =>
    jwt(`${btoa(JSON.stringify(header))}.${btoa(JSON.stringify(userClaims()))}.`);
  const refused = {
    "no login": [{}, 401],
    "a forged signature": [jwt(await stranger.sign(userClaims())), 401],
    "an unknown key": [jwt(await (await signer("key-9")).sign(userClaims())), 401],
    "no signature": [unsigned({ alg: "none", kid: "key-1" }), 401],
    "not a token": [jwt("owner"), 401],
    "an expired login": [await signed({ exp: now() - 3600 }), 401],
    "a login not valid yet": [await signed({ nbf: now() + 3600 }), 401],
    "another application's login": [await signed({ aud: ["another-app"] }), 401],
    "another team's login": [await signed({ iss: "https://other.cloudflareaccess.com" }), 401],
    "another person's login": [await signed({ email: "someone@example.com" }), 403],
    "another service token": [await serviceLogin({ common_name: "other-client.access" }), 403],
  };
  for (const [name, [headers, status]] of Object.entries(refused)) {
    const answers = await doors(lab, headers, cookie);
    assert.deepEqual(answers, all(status, answers), name);
  }
  assert.equal((await lab.at("lifecycle", login).chat(cookie)).status, 101);
  await lab.stop();
});

test("half-set Access refuses everything, and without Access the session is still needed", async () => {
  const lab = await behindAccess();
  const login = await ownerLogin();
  const cookie = await passkeyFlow(lab, login).claimed(phoneOf());
  for (const missing of ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ACCESS_OWNER_EMAIL"]) {
    await lab.restart({ access: { ...SETTINGS, [missing]: "" } });
    for (const headers of [login, {}]) {
      const answers = await doors(lab, headers, cookie);
      assert.deepEqual(answers, all(500, answers), missing);
    }
  }
  // The service token's id alone is half-set too.
  await lab.restart({ access: { ACCESS_SERVICE_CLIENT_ID: SERVICE_ID } });
  for (const headers of [await serviceLogin(), {}]) {
    const answers = await doors(lab, headers, cookie);
    assert.deepEqual(answers, all(500, answers), "only the service token's id");
  }
  await lab.restart({ access: undefined });
  const signedOutside = await doors(lab, {}, "");
  assert.equal(signedOutside.chat, 401);
  assert.equal(signedOutside.status, 401);
  assert.equal((await doors(lab, {}, cookie)).chat, 101);
  await lab.stop();
});

test("without a service token set up, the owner still works and every service token is refused", async () => {
  const lab = await behindAccess();
  const login = await ownerLogin();
  const cookie = await passkeyFlow(lab, login).claimed(phoneOf());
  await lab.restart({ access: { ...SETTINGS, ACCESS_SERVICE_CLIENT_ID: "" } });
  const owner = await doors(lab, login, cookie);
  assert.deepEqual(owner, { ...all(200, owner), chat: 101 });
  const service = await serviceLogin();
  const answers = await doors(lab, service, cookie);
  assert.deepEqual(answers, all(403, answers));
  const { error } = await lab.at("lifecycle", service).admin(SCRIPT, "adminStatus");
  assert.equal(error, "ACCESS_SERVICE_CLIENT_ID is not set");
  await lab.stop();
});

test("a refused service token is told why", async () => {
  const lab = await behindAccess();
  const reason = async (claims, method) =>
    (await lab.at("lifecycle", await serviceLogin(claims)).admin(SCRIPT, method)).error;
  assert.equal(
    await reason({ common_name: "other-client.access" }, "exportBegin"),
    "Unknown service token",
  );
  assert.equal(await reason({ exp: now() - 3600 }, "exportBegin"), "Expired");
  assert.equal(await reason({}, "note"), "A service token can only back up and restore");
  await lab.stop();
});

test("the service token backs up and restores, and opens nothing else", async () => {
  const lab = await behindAccess();
  const login = await ownerLogin();
  const service = await serviceLogin();
  const flow = passkeyFlow(lab, login);
  const phone = phoneOf();
  const cookie = await flow.claimed(phone);
  const at = lab.at("lifecycle", service);

  const answers = await doors(lab, service, "");
  assert.deepEqual(answers, {
    chat: 403,
    devices: 403,
    signIn: 403,
    askReset: 403,
    status: 200,
    export: 200,
    vault: 403,
  });
  // Holding the owner's cookie too doesn't open the rest.
  const stolen = await doors(lab, service, cookie);
  assert.deepEqual(stolen, answers);
  for (const method of ["note", "vaultStore", "vaultUnlock", "told", "mute"])
    assert.equal((await at.admin(cookie, method)).status, 403, method);

  // A backup holds the chats, so whoever has this token can read them that way.
  const saved = await backup(at, SCRIPT);
  const restore = async () => {
    for (const step of [
      ["restoreBegin", saved.header, saved.confirm],
      ["restoreRows", saved.rows],
      ["restoreEnd", saved.counts],
    ]) {
      const answer = await at.admin(SCRIPT, ...step);
      assert.equal(answer.status, 200, `${step[0]}: ${answer.error}`);
    }
  };
  // Stopped part way, the agent is in maintenance. The owner and the script both still reach it.
  assert.equal((await at.admin(SCRIPT, "restoreBegin", saved.header, saved.confirm)).status, 200);
  await lab.restart();
  assert.equal((await at.admin(SCRIPT, "adminStatus")).result.state.kind, "maintenance");
  assert.equal(
    (await lab.at("lifecycle", login).admin(cookie, "adminStatus")).result.state.kind,
    "maintenance",
  );
  await restore();
  assert.equal((await at.admin(SCRIPT, "adminStatus")).result.state.kind, "open");

  await lab.restart();
  assert.equal((await flow.listed(cookie)).status, 200, "the owner outlived the restore");
  await lab.stop();
});

test("with Access on, an agent that refuses to start is restored by the owner and by the script", async () => {
  const lab = await behindAccess();
  const login = await ownerLogin();
  const owner = () => lab.at("separate", login);
  // The `separate` layout has the lab's `outdate`, and its own owner.
  const session = cookieOf(await owner().claim());
  await owner().admin(session, "note", "in the backup");
  const saved = await backup(owner(), session);
  for (const who of ["owner", "script"]) {
    await owner().admin(session, "outdate");
    await lab.restart();
    const at = who === "owner" ? owner() : lab.at("separate", await serviceLogin());
    const held = who === "owner" ? session : SCRIPT;
    assert.equal((await at.admin(held, "adminStatus")).result.state.kind, "refused", who);
    assert.equal((await owner().chat(session)).status, 503);
    for (const step of [
      ["restoreBegin", saved.header, saved.confirm],
      ["restoreRows", saved.rows],
      ["restoreEnd", saved.counts],
    ])
      assert.equal((await at.admin(held, ...step)).status, 200, `${who}: ${step[0]}`);
    assert.equal((await at.admin(held, "adminStatus")).result.state.kind, "open", who);
  }
  await lab.stop();
});

test("a cookie alone, sent from another page, can't reach backup or restore", async () => {
  const lab = await behindAccess();
  const login = await ownerLogin();
  const cookie = await passkeyFlow(lab, login).claimed(phoneOf());
  const at = lab.at("lifecycle", login);
  for (const headers of [{ cookie }, { cookie, origin: "https://elsewhere.test" }]) {
    const response = await at.send("/admin/exportBegin", { method: "POST", headers, body: "[]" });
    assert.equal(response.status, 403);
  }
  await lab.stop();
});

test("sign-in is reset with Access on, and only by someone past Access who also has the hosting account", async () => {
  const lab = await behindAccess();
  const login = await ownerLogin();
  const flow = passkeyFlow(lab, login);
  const old = phoneOf();
  const cookie = await flow.claimed(old);
  assert.equal((await passkeyFlow(lab).post("/reset/ask")).status, 401);
  const { value, proof } = await flow.reset();
  await flow.save(value);
  const chat = await lab.at("lifecycle", login).chat(cookie);
  assert.equal(chat.status, 101);
  // The value alone, or the proof alone, is nothing without a login.
  assert.equal((await passkeyFlow(lab).post("/reset/status", proof)).status, 401);
  const next = phoneOf();
  assert.equal((await (await flow.enrollment(next, proof))()).status, 204);
  await signedOut(chat);
  assert.equal((await flow.listed(cookie)).status, 403);
  assert.ok((await flow.login(old)).status >= 400);
  assert.equal((await flow.login(next)).status, 200);
  await lab.stop();
});

test("the command line helper can't pass Access, and saves nothing", async () => {
  const lab = await behindAccess();
  const { send } = lab.at("lifecycle");
  const calls = [];
  await assert.rejects(
    resetFromTerminal({
      address: lab.address,
      worker: "mipi",
      interactive: true,
      fetch: (url, init) => send(url.slice(lab.address.length), init),
      wrangler: async (args) => void calls.push(args),
      say: () => {},
      confirm: async () => true,
      wait: async () => {},
      open: async () => {},
    }),
    /doesn't answer as a MiPi/,
  );
  assert.deepEqual(calls, []);
  await lab.stop();
});
