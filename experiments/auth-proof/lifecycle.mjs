// Local experiment only. Who may set up or reset sign-in is decided in `reset.mjs`, for every case the same way.
import { isIPv4, isIPv6 } from "node:net";
import { betterAuth } from "better-auth/minimal";
import { passkey } from "@better-auth/passkey";
import { limiter, models, PREFIX, readBody } from "./owner.mjs";
import { ownership, random } from "./reset.mjs";

/** Changing how the owner gets in needs a sign-in this recent, not only a live session. */
const FRESH_MS = 300_000;
const MAX_NAME = 64;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 128;
/** How a password is listed among the ways in. No passkey id has a colon, and each new password gets a new name. */
const PASSWORD = "password:";
const enrollOptions = "GET /api/auth/passkey/generate-register-options";
const enrollVerify = "POST /api/auth/passkey/verify-registration";
const signInOptions = "GET /api/auth/passkey/generate-authenticate-options";
const signInVerify = "POST /api/auth/passkey/verify-authentication";
const passwordSignIn = "POST /api/auth/sign-in/email";
const setsPassword = "POST /password";
const noStore = { "cache-control": "no-store" };
const refuse = (status = 403, headers = {}) => new Response(null, { status, headers });

/**
 * Who is counted together: one IPv4 address, or the /64 network that an IPv6 user can pick addresses from. Anything else
 * shares one key. Only Cloudflare's own header may be trusted: a local runtime must not read it from the request.
 */
export function network(address) {
  const plain = (address ?? "").replace(/^::ffff:(?=[\d.]+$)/i, "");
  if (isIPv4(plain)) return plain;
  if (!isIPv6(plain)) return "unknown";
  // An IPv4 tail stands for the last two groups, which don't count here.
  const [left, right] = plain
    .replace(/[\d.]+\.\d+$/, "0:0")
    .split("::")
    .map((part) => (part === "" ? [] : part.split(":")));
  const groups =
    right === undefined
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

export function lifecycle({
  ctx,
  query,
  database,
  secret,
  password,
  origin,
  reset,
  worker,
  clock,
  fail,
  limits,
  arm,
  notices,
}) {
  const table = (name) => PREFIX + name;
  const devices = table("devices");
  const signIns = table("signins");
  const keys = table("passkey");
  const sessions = table("session");
  const challenges = table("verification");
  const accounts = table("account");
  // The passkeys and the password that count. Better Auth writes a passkey's own row first, which means nothing until it
  // is listed here.
  query(`CREATE TABLE IF NOT EXISTS ${devices} (credential TEXT PRIMARY KEY)`);
  // Which of them each session came from. A session that isn't listed is not accepted.
  query(
    `CREATE TABLE IF NOT EXISTS ${signIns} (session TEXT PRIMARY KEY, credential TEXT NOT NULL)`,
  );
  const take = limiter(query, limits.networks, clock);
  // The alarm is part of the transaction: a crash can't leave an ended session's chats open with nothing to close them.
  const atomic = (fn) =>
    ctx.storage.transactionSync(() => {
      const result = fn();
      arm();
      return result;
    });
  const owned = () => query(`SELECT 1 FROM ${devices} LIMIT 1`).length > 0;
  const counts = (credential) =>
    query(`SELECT 1 FROM ${devices} WHERE credential = ?`, credential).length > 0;

  // At start no request is running, so whatever is unfinished was interrupted and can go.
  atomic(() => {
    query(`DELETE FROM ${keys} WHERE credentialID NOT IN (SELECT credential FROM ${devices})`);
    query(`DELETE FROM ${sessions} WHERE id NOT IN (SELECT session FROM ${signIns})`);
    query(`DELETE FROM ${signIns} WHERE session NOT IN (SELECT id FROM ${sessions})`);
    if (!owned()) query(`DELETE FROM ${table("user")}`);
  });
  const owner = ownership({ query, atomic, value: reset, address: origin, worker, clock });

  const auth = betterAuth({
    baseURL: origin,
    secret,
    database,
    ...models,
    session: { ...models.session, expiresIn: limits.session, cookieCache: { enabled: false } },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: MIN_PASSWORD,
      password,
    },
    // The limits here are MiPi's own, counted before Better Auth is asked.
    rateLimit: { enabled: false },
    plugins: [
      passkey({
        rpID: new URL(origin).hostname,
        origin,
        schema: { passkey: { modelName: keys } },
        authenticatorSelection: { userVerification: "required" },
        registration: {
          requireSession: false,
          resolveUser: () => ({ id: "owner", name: "Owner" }),
          async afterVerification({ ctx: context }) {
            const existing = query(`SELECT id FROM ${table("user")}`)[0];
            const user =
              existing ??
              (await context.context.internalAdapter.createUser({
                email: "owner@example.test",
                name: "Owner",
                emailVerified: false,
              }));
            return { userId: user.id };
          },
        },
      }),
    ],
  });

  /** The way in a session came from while both still count, read synchronously so nothing can come in between. */
  const signedInWith = (session) =>
    query(
      `SELECT s.credential FROM ${signIns} s JOIN ${devices} d ON d.credential = s.credential JOIN ${sessions} t ON t.id = s.session WHERE s.session = ?`,
      session,
    )[0]?.credential;
  /** The session of a request, or undefined. `fresh`: signed in within the last five minutes. */
  async function sessionOf(headers) {
    const found = (await auth.api.getSession({ headers }))?.session;
    if (found === undefined || signedInWith(found.id) === undefined) return undefined;
    return { id: found.id, fresh: clock() - found.createdAt.getTime() <= FRESH_MS };
  }

  const prune = () => query(`DELETE FROM ${challenges} WHERE expiresAt <= ?`, clock());

  /**
   * A challenge is the one thing a stranger can make this object store, with the count of who asked, and each
   * allows one signature check, right or wrong. Each network is limited. Over all networks nothing is refused, or strangers could shut the owner out: the oldest
   * sign-in challenges go instead. Enrollment challenges stay, since asking for one takes a secret.
   */
  function challenge(request) {
    const { allowed, retryAfter } = take([
      { key: `challenge|${network(request.headers.get("cf-connecting-ip"))}`, ...limits.challenge },
    ]);
    if (!allowed) return refuse(429, { "retry-after": String(retryAfter) });
    prune();
    query(
      `DELETE FROM ${challenges} WHERE rowid IN (SELECT rowid FROM ${challenges} WHERE json_extract(value, '$.type') = 'authentication' ORDER BY rowid DESC LIMIT -1 OFFSET ?)`,
      limits.pending - 1,
    );
    return auth.handler(request);
  }

  async function signIn(request, url) {
    const body = await readJson(request);
    if (body instanceof Response) return body;
    const response = await auth.handler(resend(request, url, body));
    if (!response.ok) return response;
    const { session } = await response.clone().json();
    await fail("signed in");
    // Better Auth accepts any passkey in its table: also one still being enrolled, or removed while it made the session.
    return keep(session.id, body.response.id) ? response : refuse(401);
  }

  /** Lists a new session under the way in it came from, or ends it when that no longer counts. */
  const keep = (session, credential) =>
    atomic(() => {
      if (!counts(credential)) {
        query(`DELETE FROM ${sessions} WHERE id = ?`, session);
        return false;
      }
      query(`INSERT INTO ${signIns} VALUES (?, ?)`, session, credential);
      return true;
    });

  const passwordWay = () =>
    query(`SELECT credential FROM ${devices} WHERE credential LIKE '${PASSWORD}%'`)[0]?.credential;
  // The hash holds the object's only thread, so one at a time. In memory: a restart ends the work, and so the hold.
  let hashing = false;
  async function hashed(work) {
    if (hashing) return refuse(429, { "retry-after": "1" });
    hashing = true;
    try {
      return await work();
    } finally {
      hashing = false;
    }
  }

  async function signInWithPassword(request, url) {
    const body = await readJson(request);
    if (body instanceof Response) return body;
    // Read before the check, so a password that is replaced or reset while it runs doesn't let anyone in.
    const way = passwordWay();
    if (way === undefined) return refuse(401);
    return hashed(async () => {
      const from = network(request.headers.get("cf-connecting-ip"));
      const { allowed, retryAfter } = take([
        { key: `password|${from}`, ...limits.address },
        { key: "installation", ...limits.installation },
      ]);
      if (!allowed) return refuse(429, { "retry-after": String(retryAfter) });
      const response = await auth.handler(resend(request, url, body));
      if (!response.ok) return response;
      const { token } = await response.clone().json();
      await fail("password checked");
      const session = query(`SELECT id FROM ${sessions} WHERE token = ?`, token)[0];
      // A reset may have ended it already.
      if (session === undefined) return refuse(401);
      await fail("signed in");
      return keep(session.id, way) ? response : refuse(401);
    });
  }

  /**
   * Setup and reset start over: nothing that got in before still does. For the transaction that confirms the new way in.
   * `key` is the row of a passkey that stays.
   */
  function startOver(value, key = null) {
    const had = owned();
    owner.use(value);
    for (const old of [sessions, signIns, challenges, accounts, devices])
      query(`DELETE FROM ${old}`);
    query(`DELETE FROM ${keys} WHERE id IS NOT ?`, key);
    if (had) notices.add("owner-reset", clock());
  }

  /**
   * Sets or replaces the password. After a fresh sign-in the old one ends, with every other session it opened. With a
   * proof of who controls the installation it is a first setup or a reset, as a passkey is in `enroll`.
   */
  async function setPassword({ value, session, holds }, request) {
    const body = await readJson(request);
    if (body instanceof Response) return body;
    const chosen = body.password;
    if (typeof chosen !== "string") return refuse(400);
    if (chosen.length < MIN_PASSWORD || chosen.length > MAX_PASSWORD) return refuse(400);
    const work = async () => {
      const hash = await (await auth.$context).password.hash(chosen);
      await fail("hashed");
      const way = PASSWORD + random();
      const set = atomic(() => {
        // A reset may have ended this session, or used this proof, since it was looked up.
        if (!holds()) return false;
        if (value !== undefined) {
          startOver(value);
          query(
            `INSERT INTO ${table("user")} (id, name, email, emailVerified, createdAt, updatedAt) SELECT ?, 'Owner', 'owner@example.test', 0, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ${table("user")})`,
            random(),
            clock(),
            clock(),
          );
        } else {
          const old = passwordWay() ?? "";
          query(
            `DELETE FROM ${sessions} WHERE id <> ? AND id IN (SELECT session FROM ${signIns} WHERE credential = ?)`,
            session,
            old,
          );
          query(`DELETE FROM ${signIns} WHERE credential = ? AND session <> ?`, old, session);
          query(`UPDATE ${signIns} SET credential = ? WHERE credential = ?`, way, old);
          query(`DELETE FROM ${devices} WHERE credential = ?`, old);
          query(`DELETE FROM ${accounts}`);
        }
        const user = query(`SELECT id FROM ${table("user")}`)[0].id;
        query(
          `INSERT INTO ${accounts} (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES (?, ?, 'credential', ?, ?, ?, ?)`,
          random(),
          user,
          user,
          hash,
          clock(),
          clock(),
        );
        query(`INSERT INTO ${devices} VALUES (?)`, way);
        return true;
      });
      if (set) await fail("committed");
      return refuse(set ? 204 : 403);
    };
    // Strangers can keep the one password check busy. Whoever holds the proof doesn't wait for them.
    return value === undefined ? hashed(work) : work();
  }

  /**
   * What lets this request enroll a passkey or set a password: a proof of who controls the installation, or a fresh sign-in. The request
   * says which, since a browser can have both. `holds` is asked again when the passkey is verified and reads what is
   * stored then, since another request may have won.
   */
  async function permit(request) {
    if (request.headers.get("x-enroll") === "reset") {
      const value = owner.allowed(request);
      return value === undefined ? undefined : { value, holds: () => owner.holds(value) };
    }
    const signedIn = await sessionOf(request.headers);
    return signedIn?.fresh
      ? {
          value: undefined,
          session: signedIn.id,
          holds: () => signedInWith(signedIn.id) !== undefined,
        }
      : undefined;
  }

  async function enroll(request, url) {
    const allowed = await permit(request);
    if (allowed === undefined) return refuse();
    if (request.method === "GET") {
      prune();
      return auth.handler(request);
    }
    const body = await readJson(request);
    if (body instanceof Response) return body;
    const known = `SELECT 1 FROM ${keys} WHERE credentialID = ?`;
    if (query(known, String(body.response?.id)).length > 0) return refuse(409);
    const name = typeof body.name === "string" ? body.name.trim().slice(0, MAX_NAME) : undefined;
    const result = await auth.handler(
      resend(request, url, { response: body.response, name, createSession: false }),
    );
    if (!result.ok) return result;
    const { id, credentialID } = await result.json();
    let committed = false;
    try {
      await fail("credential");
      committed = atomic(() => {
        // Exactly one row: two enrollments of one credential at the same time must not both count.
        if (!allowed.holds() || query(known, credentialID).length !== 1) return false;
        if (allowed.value !== undefined) startOver(allowed.value, id);
        query(`INSERT INTO ${devices} VALUES (?)`, credentialID);
        return true;
      });
    } finally {
      if (!committed) query(`DELETE FROM ${keys} WHERE id = ?`, id);
    }
    if (!committed) return refuse();
    await fail("committed");
    return refuse(204);
  }

  function listDevices(session) {
    const current = signedInWith(session);
    // Another device may have removed this one since its session was looked up.
    if (current === undefined) return refuse();
    const rows = query(
      `SELECT credentialID AS id, name, createdAt AS added FROM ${keys} WHERE credentialID IN (SELECT credential FROM ${devices}) ORDER BY createdAt, rowid`,
    );
    return Response.json(
      rows.map((row) => ({ ...row, current: row.id === current })),
      { headers: noStore },
    );
  }

  /** Ends everything the device could still use: its passkey and its sessions. The last passkey stays. */
  async function removeDevice(session, credential) {
    const answer = atomic(() => {
      // Another device may have removed this one since its session was looked up.
      if (signedInWith(session) === undefined) return refuse();
      if (!counts(credential) || credential.startsWith(PASSWORD)) return refuse(404);
      if (
        query(
          `SELECT count(*) AS n FROM ${keys} k JOIN ${devices} d ON d.credential = k.credentialID`,
        )[0].n === 1
      )
        return refuse(409);
      query(
        `DELETE FROM ${sessions} WHERE id IN (SELECT session FROM ${signIns} WHERE credential = ?)`,
        credential,
      );
      query(`DELETE FROM ${signIns} WHERE credential = ?`, credential);
      query(`DELETE FROM ${keys} WHERE credentialID = ?`, credential);
      query(`DELETE FROM ${devices} WHERE credential = ?`, credential);
      return refuse(204);
    });
    await fail("removed");
    return answer;
  }

  // No request waits for another one, so a slow or flooding stranger holds nothing. Every check that decides something
  // is made in the same synchronous step as its write.
  async function handle(request) {
    const url = new URL(request.url);
    if (url.origin !== origin || request.headers.get("origin") !== origin) return refuse();
    const route = request.method + " " + url.pathname;
    if (route === "GET /reset") return owner.about();
    if (route === "POST /reset/ask") return owner.ask();
    if (route === "POST /reset/status") return owner.status(request);
    if (route === "POST /reset/open") return owner.open(request) ?? refuse();
    if (route === enrollOptions || route === enrollVerify) return enroll(request, url);
    if (route === setsPassword) {
      const allowed = await permit(request);
      return allowed === undefined ? refuse() : setPassword(allowed, request);
    }
    if (!owned()) return refuse(404);
    if (route === signInOptions) return challenge(request);
    if (route === signInVerify) return signIn(request, url);
    if (route === passwordSignIn) return signInWithPassword(request, url);
    const removes = request.method === "DELETE" && url.pathname.startsWith("/devices/");
    const reads = route === "GET /devices" || route === "GET /notices";
    if (!reads && !removes) return refuse(404);
    const session = await sessionOf(request.headers);
    if (session === undefined) return refuse();
    await fail("session");
    // It may have ended since it was looked up. What changes something asks once more, in the step that writes.
    if (signedInWith(session.id) === undefined) return refuse();
    if (route === "GET /devices") return listDevices(session.id);
    if (route === "GET /notices") return Response.json(notices.list(), { headers: noStore });
    if (!session.fresh) return refuse();
    return removeDevice(session.id, url.pathname.slice("/devices/".length));
  }
  return {
    fetch: handle,
    /** The session that may open a chat with these headers, or undefined. */
    session: async (headers) => (await sessionOf(headers))?.id,
  };
}

/** The body as an object, or the refusal. */
async function readJson(request) {
  const bytes = await readBody(request);
  if (bytes === undefined) return refuse(413);
  try {
    const value = JSON.parse(bytes.toString());
    return typeof value === "object" && value !== null ? value : refuse(400);
  } catch {
    return refuse(400);
  }
}

const resend = (request, url, body) =>
  new Request(url, { method: "POST", headers: request.headers, body: JSON.stringify(body) });
