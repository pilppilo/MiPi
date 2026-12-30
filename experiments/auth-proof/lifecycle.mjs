// Local experiment only. The installer delivers a one-use ticket through a private
// channel. This object stores only its digest and trades it for a short-lived cookie.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { betterAuth } from "better-auth/minimal";
import { passkey } from "@better-auth/passkey";
import { origin } from "./auth.mjs";
import { models, PREFIX } from "./owner.mjs";

const digest = (s) => createHash("sha256").update(s).digest("hex");
const random = () => randomBytes(24).toString("base64url");
/** Whether a secret someone sent has the stored digest. No stored digest: never. */
const matches = (sent, stored) =>
  typeof stored === "string" &&
  timingSafeEqual(Buffer.from(digest(sent ?? "")), Buffer.from(stored));
// The setup cookie's own time, counted from the exchange and not from when the ticket was made.
const GRANT_MS = 300_000;
const cookieName = "__Host-setup";
const options = "/api/auth/passkey/generate-register-options";
const verify = "/api/auth/passkey/verify-registration";
const refuse = (status = 403) => new Response(null, { status });

export function lifecycle({
  ctx,
  query,
  database,
  secret,
  ticketHash,
  expires,
  clock,
  fail,
  oneAtATime,
}) {
  const table = (name) => PREFIX + name;
  const state = table("lifecycle");
  const codes = table("codes");
  const keys = table("passkey");
  query(
    `CREATE TABLE IF NOT EXISTS ${state} (id INTEGER PRIMARY KEY, ticket TEXT, grantHash TEXT, expires INTEGER, credential TEXT, grantExpires INTEGER)`,
  );
  query(`CREATE TABLE IF NOT EXISTS ${codes} (digest TEXT PRIMARY KEY)`);
  query(`INSERT OR IGNORE INTO ${state} VALUES(1, ?, NULL, ?, NULL, NULL)`, ticketHash, expires);
  const current = () => query(`SELECT * FROM ${state} WHERE id = 1`)[0];
  const atomic = (fn) => ctx.storage.transactionSync(fn);
  // Remove incomplete enrollment before accepting an assertion, including after a crash.
  const discard = () => {
    query(`DELETE FROM ${keys} WHERE credentialID IS NOT (SELECT credential FROM ${state})`);
    if (!current().credential) query(`DELETE FROM ${table("user")}`);
  };
  atomic(discard);
  const auth = betterAuth({
    baseURL: origin,
    secret,
    database,
    ...models,
    session: { ...models.session, cookieCache: { enabled: false } },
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
  const session = (headers) => auth.api.getSession({ headers });
  async function handle(request) {
    const url = new URL(request.url);
    if (url.origin !== origin || request.headers.get("origin") !== origin) return refuse();
    const route = request.method + " " + url.pathname;
    const row = current();
    const owned = Boolean(row.credential);
    if (route === "POST /handoff") {
      if (owned || row.expires <= clock() || !matches(request.headers.get("x-ticket"), row.ticket))
        return refuse();
      const grant = random();
      query(
        `UPDATE ${state} SET ticket = NULL, grantHash = ?, grantExpires = ?`,
        digest(grant),
        clock() + GRANT_MS,
      );
      return new Response(null, {
        status: 204,
        headers: {
          "set-cookie":
            cookieName +
            "=" +
            grant +
            "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" +
            GRANT_MS / 1000,
          "cache-control": "no-store",
        },
      });
    }
    if (
      owned &&
      (route === "GET /api/auth/passkey/generate-authenticate-options" ||
        route === "POST /api/auth/passkey/verify-authentication")
    )
      return auth.handler(request);
    if (owned && route === "POST /codes") {
      const active = await session(request.headers);
      if (!active || clock() - active.session.createdAt.getTime() > 300000) return refuse();
      // Independent of the enrollment response. A fresh sign-in can replace a lost set.
      const values = Array.from({ length: 10 }, random);
      atomic(() => {
        query(`DELETE FROM ${codes}`);
        for (const value of values) query(`INSERT INTO ${codes} VALUES (?)`, digest(value));
      });
      return Response.json(values, { headers: { "cache-control": "no-store" } });
    }
    if (route !== "GET " + options && route !== "POST " + verify) return refuse(404);
    const code = digest(request.headers.get("x-recovery") ?? "");
    const grant = request.headers
      .get("cookie")
      ?.split(/; */)
      .find((s) => s.startsWith(cookieName + "="))
      ?.slice(cookieName.length + 1);
    // Asked again after the passkey is verified, so it reads what is stored then: another request may have won.
    const authorized = () => {
      const now = current();
      if (owned) return Boolean(query(`SELECT 1 FROM ${codes} WHERE digest = ?`, code)[0]);
      return !now.credential && now.grantExpires > clock() && matches(grant, now.grantHash);
    };
    if (!authorized() || (await session(request.headers))) return refuse();
    if (request.method === "GET") return auth.handler(request);
    const body = await request.json();
    const result = await auth.handler(
      new Request(url, {
        method: "POST",
        headers: request.headers,
        body: JSON.stringify({ response: body.response, createSession: false }),
      }),
    );
    if (!result.ok) return result;
    const { credentialID } = await result.json();
    await fail("credential");
    if (!credentialID || !authorized()) return refuse();
    atomic(() => {
      if (!query(`SELECT 1 FROM ${keys} WHERE credentialID = ?`, credentialID)[0])
        throw Error("Missing credential");
      query(`UPDATE ${state} SET credential = ?, ticket = NULL, grantHash = NULL`, credentialID);
      query(`DELETE FROM ${codes}`);
      query(`DELETE FROM ${table("session")}`);
      query(`DELETE FROM ${table("verification")}`);
      discard();
    });
    await fail("committed");
    return new Response(null, { status: 204 });
  }
  let busy = false;
  return {
    async fetch(request) {
      if (oneAtATime() && busy) return refuse(429);
      busy = true;
      try {
        return await handle(request);
      } finally {
        try {
          atomic(discard);
        } finally {
          busy = false;
        }
      }
    },
  };
}
