// Local experiment only. The installer delivers a one-use ticket through a private
// channel. This object stores only its digest and trades it for a short-lived cookie.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { betterAuth } from "better-auth/minimal";
import { passkey } from "@better-auth/passkey";
import { origin } from "./auth.mjs";
import { limiter, models, PREFIX, readBody } from "./owner.mjs";

const digest = (s) => createHash("sha256").update(s).digest("hex");
const random = () => randomBytes(24).toString("base64url");
const isDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
/** Whether a secret someone sent has the stored digest. No stored digest, or one that isn't SHA-256 in hex: never. */
const matches = (sent, stored) =>
  isDigest(stored) && timingSafeEqual(Buffer.from(digest(sent ?? "")), Buffer.from(stored));
// The setup cookie's own time, counted from the exchange and not from when the ticket was made.
const GRANT_MS = 300_000;
/** Changing how the owner gets in needs a sign-in this recent, not only a live session. */
const FRESH_MS = 300_000;
const MAX_NAME = 64;
const cookieName = "__Host-setup";
const enrollOptions = "GET /api/auth/passkey/generate-register-options";
const enrollVerify = "POST /api/auth/passkey/verify-registration";
const signInOptions = "GET /api/auth/passkey/generate-authenticate-options";
const signInVerify = "POST /api/auth/passkey/verify-authentication";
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
  ticketHash,
  expires,
  clock,
  fail,
  limits,
  arm,
}) {
  const table = (name) => PREFIX + name;
  const state = table("lifecycle");
  const tickets = table("tickets");
  const codes = table("codes");
  const devices = table("devices");
  const signIns = table("signins");
  const keys = table("passkey");
  const sessions = table("session");
  const challenges = table("verification");
  query(
    `CREATE TABLE IF NOT EXISTS ${state} (id INTEGER PRIMARY KEY CHECK (id = 1), ticket TEXT, expires INTEGER, grantHash TEXT, grantExpires INTEGER)`,
  );
  // Every ticket ever provisioned, so an old one can't come back.
  query(`CREATE TABLE IF NOT EXISTS ${tickets} (digest TEXT PRIMARY KEY)`);
  // `issuer` is the passkey whose sign-in made the code.
  query(`CREATE TABLE IF NOT EXISTS ${codes} (digest TEXT PRIMARY KEY, issuer TEXT NOT NULL)`);
  // The passkeys that count. Better Auth writes its own row first, which means nothing until it is listed here.
  query(`CREATE TABLE IF NOT EXISTS ${devices} (credential TEXT PRIMARY KEY)`);
  // Which passkey each session came from. A session that isn't listed is not accepted.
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
    if (owned()) return;
    query(`DELETE FROM ${table("user")}`);
    // Without a well-formed digest and a time it ends, it is no ticket, so it cancels nothing: a setup under way goes on.
    if (!isDigest(ticketHash) || !Number.isFinite(expires)) return;
    // The installer provisions a replacement the same way as the first ticket, never over the network. A ticket not
    // seen before cancels the earlier one and the setup cookie it was traded for.
    if (query(`INSERT OR IGNORE INTO ${tickets} VALUES (?) RETURNING 1`, ticketHash).length === 0)
      return;
    query(`INSERT OR REPLACE INTO ${state} VALUES (1, ?, ?, NULL, NULL)`, ticketHash, expires);
    query(`DELETE FROM ${challenges}`);
  });

  const auth = betterAuth({
    baseURL: origin,
    secret,
    database,
    ...models,
    session: { ...models.session, expiresIn: limits.session, cookieCache: { enabled: false } },
    plugins: [
      passkey({
        rpID: "owner.test",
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

  /** The passkey a session came from while both still count, read synchronously so nothing can come in between. */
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

  function exchange(request) {
    // No row until a first usable ticket was provisioned.
    const row = query(`SELECT * FROM ${state}`)[0];
    // Asks whether time is left, not whether it ran out: an expiry that isn't a number must refuse.
    if (owned() || row === undefined || !(row.expires > clock())) return refuse();
    if (!matches(request.headers.get("x-ticket"), row.ticket)) return refuse();
    const grant = random();
    query(
      `UPDATE ${state} SET ticket = NULL, grantHash = ?, grantExpires = ?`,
      digest(grant),
      clock() + GRANT_MS,
    );
    const maxAge = GRANT_MS / 1000;
    return refuse(204, {
      "set-cookie": `${cookieName}=${grant}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`,
      ...noStore,
    });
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
    const kept = atomic(() => {
      if (!counts(body.response.id)) {
        query(`DELETE FROM ${sessions} WHERE id = ?`, session.id);
        return false;
      }
      query(`INSERT INTO ${signIns} VALUES (?, ?)`, session.id, body.response.id);
      return true;
    });
    return kept ? response : refuse(401);
  }

  /**
   * What lets this request enroll a passkey: the setup cookie, a recovery code, or a fresh sign-in. `holds` is asked
   * again when the passkey is verified and reads what is stored then, since another request may have won.
   */
  async function permit(request) {
    const code = request.headers.get("x-recovery");
    if (code !== null) {
      const hash = digest(code);
      const holds = () => query(`SELECT 1 FROM ${codes} WHERE digest = ?`, hash).length > 0;
      // Also while signed in: that session may be too old to add a passkey, and recovery ends it.
      return holds() ? { kind: "recovery", holds } : undefined;
    }
    const signedIn = await sessionOf(request.headers);
    if (signedIn !== undefined)
      return signedIn.fresh
        ? { kind: "add", holds: () => signedInWith(signedIn.id) !== undefined }
        : undefined;
    const grant = request.headers
      .get("cookie")
      ?.split(/; */)
      .find((s) => s.startsWith(cookieName + "="))
      ?.slice(cookieName.length + 1);
    const holds = () => {
      const row = query(`SELECT * FROM ${state}`)[0];
      if (owned() || row === undefined) return false;
      return row.grantExpires > clock() && matches(grant, row.grantHash);
    };
    return holds() ? { kind: "setup", holds } : undefined;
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
        if (allowed.kind !== "add") {
          // Setup and recovery start over: nothing that got in before still does.
          query(`UPDATE ${state} SET ticket = NULL, grantHash = NULL, grantExpires = NULL`);
          for (const old of [codes, sessions, signIns, challenges, devices])
            query(`DELETE FROM ${old}`);
          query(`DELETE FROM ${keys} WHERE id IS NOT ?`, id);
        }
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

  /** For the owner, signed in just now. Independent of the enrollment response, so a lost set can be replaced. */
  function issueCodes(session) {
    const issuer = signedInWith(session);
    if (issuer === undefined) return refuse();
    const values = Array.from({ length: 10 }, random);
    atomic(() => {
      query(`DELETE FROM ${codes}`);
      for (const value of values)
        query(`INSERT INTO ${codes} VALUES (?, ?)`, digest(value), issuer);
    });
    return Response.json(values, { headers: noStore });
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

  /**
   * Ends everything the device could still use: its passkey, its sessions, and the recovery codes made from it. Says
   * how many codes are left, so the owner can be told to make new ones.
   */
  async function removeDevice(session, credential) {
    const answer = atomic(() => {
      // Another device may have removed this one since its session was looked up.
      if (signedInWith(session) === undefined) return refuse();
      if (!counts(credential)) return refuse(404);
      if (query(`SELECT count(*) AS n FROM ${devices}`)[0].n === 1) return refuse(409);
      query(
        `DELETE FROM ${sessions} WHERE id IN (SELECT session FROM ${signIns} WHERE credential = ?)`,
        credential,
      );
      query(`DELETE FROM ${signIns} WHERE credential = ?`, credential);
      query(`DELETE FROM ${codes} WHERE issuer = ?`, credential);
      query(`DELETE FROM ${keys} WHERE credentialID = ?`, credential);
      query(`DELETE FROM ${devices} WHERE credential = ?`, credential);
      const [{ n }] = query(`SELECT count(*) AS n FROM ${codes}`);
      return Response.json({ codes: n }, { headers: noStore });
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
    if (route === "POST /handoff") return exchange(request);
    if (route === enrollOptions || route === enrollVerify) return enroll(request, url);
    if (!owned()) return refuse(404);
    if (route === signInOptions) return challenge(request);
    if (route === signInVerify) return signIn(request, url);
    const removes = request.method === "DELETE" && url.pathname.startsWith("/devices/");
    if (route !== "POST /codes" && route !== "GET /devices" && !removes) return refuse(404);
    const session = await sessionOf(request.headers);
    if (session === undefined) return refuse();
    await fail("session");
    if (route === "GET /devices") return listDevices(session.id);
    if (!session.fresh) return refuse();
    return removes
      ? removeDevice(session.id, url.pathname.slice("/devices/".length))
      : issueCodes(session.id);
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
