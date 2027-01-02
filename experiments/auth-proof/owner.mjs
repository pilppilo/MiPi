import { createHash, timingSafeEqual } from "node:crypto";
import { betterAuth } from "better-auth/minimal";
import { passkey } from "@better-auth/passkey";
import { origin } from "./auth.mjs";

// What MiPi has to add around Better Auth: one owner, a claim that survives failure, and limits before the hash.
// The prefix keeps these tables out of MiPi's exports (`isUnexportedTable` in src/agent/maintenance.ts).
export const PREFIX = "app_private_auth_";
const MODELS = ["user", "session", "account", "verification", "passkey"];
export const MODEL_TABLES = MODELS.map((name) => PREFIX + name);
const OWNER = PREFIX + "owner";
const LIMITS = PREFIX + "limits";
const named = (name) => ({ modelName: PREFIX + name });

/** Shared by the migration, which makes the tables, and by the running code, which must name the same ones. */
export const models = {
  user: named("user"),
  session: named("session"),
  account: named("account"),
  verification: named("verification"),
};
export const passkeys = () =>
  passkey({
    rpID: "owner.test",
    origin,
    authenticatorSelection: { userVerification: "required" },
    schema: { passkey: named("passkey") },
  });

const BASE = "/api/auth";
const CLAIM = "/sign-up/email";
/** Each of these runs the password hash, which holds the object's only thread. */
const HASHES = new Set([CLAIM, "/sign-in/email"]);
const ALLOWED = new Set([
  "GET /get-session",
  "POST /sign-in/email",
  "POST /sign-out",
  "GET /passkey/generate-register-options",
  "GET /passkey/generate-authenticate-options",
  "POST /passkey/verify-registration",
  "POST /passkey/verify-authentication",
]);
const MAX_BODY = 16_384;
const digest = (value) => createHash("sha256").update(value).digest();
const no = (status, code, retryAfter) =>
  Response.json(
    { code },
    { status, headers: retryAfter === undefined ? {} : { "retry-after": String(retryAfter) } },
  );

/** The body, read before anything is reserved, so a slow sender holds nothing. Undefined when it is too large. */
export async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Counts what is allowed per key and window, in storage, so a restart changes nothing. A refused attempt writes nothing.
 * `take` answers for all its buckets at once: one that is full refuses them all.
 *
 * At most `networks` addresses are remembered, or a flood from many would fill the storage. The oldest go first: whoever
 * has that many addresses gets past a limit per address anyway. A key without "|" counts for everyone and stays.
 */
export function limiter(query, networks, clock = Date.now) {
  query(
    `CREATE TABLE IF NOT EXISTS ${LIMITS} (key TEXT PRIMARY KEY, count INTEGER NOT NULL, ends INTEGER NOT NULL)`,
  );
  return function take(buckets) {
    const now = clock();
    for (const bucket of buckets) {
      const row = query(`SELECT count, ends FROM ${LIMITS} WHERE key = ?`, bucket.key)[0];
      if (row !== undefined && row.ends > now && row.count >= bucket.max)
        return { allowed: false, retryAfter: Math.ceil((row.ends - now) / 1000) };
    }
    query(`DELETE FROM ${LIMITS} WHERE ends <= ?`, now);
    for (const bucket of buckets)
      query(
        `INSERT INTO ${LIMITS} VALUES (?, 1, ?) ON CONFLICT (key) DO UPDATE SET count = count + 1`,
        bucket.key,
        now + bucket.window * 1000,
      );
    query(
      `DELETE FROM ${LIMITS} WHERE rowid IN (SELECT rowid FROM ${LIMITS} WHERE instr(key, '|') > 0 ORDER BY rowid DESC LIMIT -1 OFFSET ?)`,
      networks,
    );
    return { allowed: true, retryAfter: null };
  };
}

/**
 * `query(sql, ...values)` is synchronous and returns rows: with no await between a check and its write, nothing else
 * in the object can come between them. `fail(point)` is the lab's way to stop at a point in the claim. `during(work)`
 * runs work in which Better Auth ends a session (`chats.mjs`).
 */
export function ownerAuth({
  database,
  query,
  secret,
  installer,
  password,
  limits,
  fail = async () => {},
  during = (work) => work(),
}) {
  query(
    `CREATE TABLE IF NOT EXISTS ${OWNER} (id INTEGER PRIMARY KEY CHECK (id = 1), user TEXT NOT NULL)`,
  );
  const take = limiter(query, limits.networks);
  const owner = () => query(`SELECT user FROM ${OWNER}`)[0]?.user;

  /** Better Auth calls this before it handles a request. */
  function consume(key, rule) {
    const buckets = [{ key, ...rule }];
    if (HASHES.has(key.slice(key.lastIndexOf("|") + 1)))
      buckets.push({ key: "installation", ...limits.installation });
    return take(buckets);
  }

  const auth = (disableSignUp) =>
    betterAuth({
      baseURL: origin,
      secret,
      database,
      ...models,
      plugins: [passkeys()],
      emailAndPassword: { enabled: true, disableSignUp, minPasswordLength: 12, password },
      session: { ...models.session, expiresIn: limits.session, cookieCache: { enabled: false } },
      // Cloudflare sets this header itself. A local runtime must not trust it: anyone can send it there.
      advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
      rateLimit: {
        enabled: true,
        customRules: Object.fromEntries([...HASHES].map((path) => [path, limits.address])),
        customStorage: { consume: async (key, rule) => consume(key, rule) },
      },
      databaseHooks: {
        user: { create: { before: () => fail("hashed") } },
        account: { create: { before: () => fail("user written") } },
      },
    });
  const signedIn = auth(true);
  const claiming = auth(false);

  /** Until the owner row exists nobody owns this, so whatever an interrupted claim left can go. */
  const clear = () => {
    for (const table of MODEL_TABLES.toReversed()) query(`DELETE FROM ${table}`);
  };
  async function claim(request) {
    if (owner() !== undefined) return no(409, "CLAIMED");
    clear();
    const response = await claiming.handler(request);
    if (!response.ok) {
      clear();
      return response;
    }
    const { user } = await response.clone().json();
    await fail("account written");
    query(`INSERT INTO ${OWNER} VALUES (1, ?)`, user.id);
    await fail("owned");
    return response;
  }

  /** The id of the owner's live session these headers carry, or undefined. */
  async function session(headers) {
    const id = owner();
    if (id === undefined) return undefined;
    const found = await signedIn.api.getSession({ headers });
    return found?.user.id === id ? found.session.id : undefined;
  }

  // In memory on purpose: a restart ends the work, and so must end the hold.
  let hashing = false;
  return {
    async handle(request) {
      const url = new URL(request.url);
      if (url.origin !== origin || !url.pathname.startsWith(BASE + "/"))
        return no(404, "NOT_FOUND");
      const path = url.pathname.slice(BASE.length);
      const claims = request.method === "POST" && path === CLAIM;
      if (!claims && !ALLOWED.has(`${request.method} ${path}`)) return no(404, "NOT_FOUND");
      if (request.method !== "GET" && request.headers.get("origin") !== origin)
        return no(403, "ORIGIN");
      if (
        claims &&
        !timingSafeEqual(digest(request.headers.get("x-installer") ?? ""), digest(installer))
      )
        return no(403, "NOT_THE_INSTALLER");
      if (!claims && owner() === undefined) return no(403, "UNCLAIMED");
      let ready = request;
      if (request.method !== "GET") {
        const body = await readBody(request);
        if (body === undefined) return no(413, "TOO_LARGE");
        ready = new Request(request.url, { method: "POST", headers: request.headers, body });
      }
      // Without a live session there is none to end, and a stranger must not be able to set the alarm.
      if (path === "/sign-out" && (await session(ready.headers)) !== undefined)
        return during(async () => {
          const response = await signedIn.handler(ready);
          await fail("signed out");
          return response;
        });
      if (!HASHES.has(path)) return signedIn.handler(ready);
      if (hashing) return no(429, "BUSY", 1);
      hashing = true;
      try {
        return claims ? await claim(ready) : await signedIn.handler(ready);
      } finally {
        hashing = false;
      }
    },
    /** Whether the request carries a live session of the owner. */
    async isOwner(headers) {
      return (await session(headers)) !== undefined;
    },
    session,
  };
}
