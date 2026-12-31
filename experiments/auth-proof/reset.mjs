// The one ownership check, for first setup, a lost sign-in, a changed address and a move (MDIST-37). MiPi makes a proof
// and a value. The proof stays with the browser, the value goes into the installation's settings, and only both together
// open anything. The value is a digest and a time, so whoever reads the settings learns nothing that lets them in.
import { createHash, randomBytes } from "node:crypto";
import { PREFIX } from "./owner.mjs";

/** The Worker secret the value is saved in. */
export const SETTING = "MIPI_RESET_OWNER";
export const HOUR_MS = 3_600_000;
/** How far two of Cloudflare's machines may disagree about the time. */
const SKEW_MS = 60_000;
const COOKIE = "__Host-reset";
const SHAPE = /^mipi-reset\.([0-9a-f]{16})\.(\d{13})\.([0-9a-f]{64})$/;
const sha = (text) => createHash("sha256").update(text).digest("hex");
export const random = () => randomBytes(24).toString("base64url");

/**
 * What goes into the setting. The proof is 32 characters from the browser that asked, or a link's 32 with a dot and the
 * terminal's code. Their shapes differ, so neither passes for the other.
 */
export function resetValue({ installation, expires, proof }) {
  const digest = sha(JSON.stringify(["mipi-reset", installation, expires, proof]));
  return `mipi-reset.${installation}.${expires}.${digest}`;
}

/**
 * `value` is what the setting holds at this start. `atomic` runs a step as one transaction. Asking stores nothing: only
 * a value that came through the setting gets a row, so a stranger can't add any.
 */
export function ownership({ query, atomic, value, address, worker, clock }) {
  const INSTALLATION = PREFIX + "installation";
  const RESETS = PREFIX + "resets";
  query(
    `CREATE TABLE IF NOT EXISTS ${INSTALLATION} (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL)`,
  );
  // `state`: current, replaced or used. `opened`: the digest of the proof that a link was traded for.
  query(
    `CREATE TABLE IF NOT EXISTS ${RESETS} (value TEXT PRIMARY KEY, expires INTEGER NOT NULL, state TEXT NOT NULL, opened TEXT)`,
  );
  query(`INSERT OR IGNORE INTO ${INSTALLATION} VALUES (1, ?)`, random());
  // Names this installation at this address, since passkeys work on one address only. Not a secret.
  const installation = sha(
    JSON.stringify([query(`SELECT name FROM ${INSTALLATION}`)[0].name, address]),
  ).slice(0, 16);

  // Whatever this start found in the setting. Anything but a good value of this installation is ignored and cancels
  // nothing. A row outlives its use until it runs out, so a value can't come back, and after that its time refuses it.
  atomic(() => {
    const now = clock();
    query(`DELETE FROM ${RESETS} WHERE expires <= ?`, now);
    const found = typeof value === "string" ? value.trim() : "";
    const [, meant, time] = SHAPE.exec(found) ?? [];
    const expires = Number(time);
    if (meant !== installation || !(expires > now) || expires > now + HOUR_MS + SKEW_MS) return;
    const added = query(
      `INSERT OR IGNORE INTO ${RESETS} VALUES (?, ?, 'new', NULL) RETURNING 1`,
      found,
      expires,
    );
    if (added.length === 0) return;
    query(`UPDATE ${RESETS} SET state = 'replaced' WHERE state = 'current'`);
    query(`UPDATE ${RESETS} SET state = 'current' WHERE state = 'new'`);
  });

  /** What a request holds: the proof in its cookie, or that of a link with its code. Undefined without one. */
  function held(request) {
    const link = /^(\d{13})\.([\w-]{32}\.[0-9A-Z]{8})$/.exec(request.headers.get("x-reset") ?? "");
    const cookie = request.headers
      .get("cookie")
      ?.split(/; */)
      .find((part) => part.startsWith(COOKIE + "="))
      ?.slice(COOKIE.length + 1);
    const own = /^(\d{13})\.([\w-]{32})$/.exec(cookie ?? "");
    const [, time, proof] = link ?? own ?? [];
    if (proof === undefined) return undefined;
    const kind = link === null ? "browser" : "link";
    const expires = Number(time);
    const made = resetValue({ installation, expires, proof });
    // A browser that opened a link holds a proof of its own, which made no value.
    const opened =
      kind === "browser"
        ? query(`SELECT value FROM ${RESETS} WHERE opened = ?`, sha(proof))[0]?.value
        : undefined;
    return { kind, expires, value: opened ?? made, opened: opened !== undefined };
  }
  const stateOf = (value) => query(`SELECT * FROM ${RESETS} WHERE value = ?`, value)[0];

  /** Synchronous, so it can be asked again in the same step as the write it allows. */
  const holds = (value) => {
    const row = stateOf(value);
    return row?.state === "current" && row.expires > clock();
  };

  const keep = (expires, proof) =>
    `${COOKIE}=${expires}.${proof}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.ceil((expires - clock()) / 1000)}`;
  const answer = (body, cookie) =>
    Response.json(body, {
      headers: { "cache-control": "no-store", ...(cookie ? { "set-cookie": cookie } : {}) },
    });
  // How much time is left, and not when it ends: the browser's own clock may be wrong.
  const waiting = (value, expires) => ({
    state: "pending",
    left: expires - clock(),
    value,
    worker,
    setting: SETTING,
  });

  return {
    holds,
    /** For the command line: which installation answers here, and its time. */
    about: () => answer({ installation, now: clock() }),
    /** Makes a proof and its value. Writes nothing, whoever asks and however often. */
    ask() {
      const expires = clock() + HOUR_MS;
      const proof = random();
      const value = resetValue({ installation, expires, proof });
      return answer(waiting(value, expires), keep(expires, proof));
    },
    /**
     * How far a request's own proof is. A setting that is absent, wrong or not rolled out yet all look the same from
     * here: pending.
     */
    status(request) {
      const mine = held(request);
      if (mine === undefined) return answer({ state: "none" });
      const row = stateOf(mine.value);
      if (row?.state === "used") return answer({ state: "done" });
      // The row's own time where there is one: that in the cookie is only what the browser says.
      if (!((row?.expires ?? mine.expires) > clock())) return answer({ state: "expired" });
      if (row === undefined)
        return answer(
          mine.kind === "browser"
            ? waiting(mine.value, mine.expires)
            : { state: "pending", left: mine.expires - clock() },
        );
      if (row.state === "replaced") return answer({ state: "replaced" });
      if (mine.kind === "link" && row.opened !== null) return answer({ state: "opened" });
      return answer({ state: "ready", left: row.expires - clock() });
    },
    /** Trades a link and its code, once, for a proof that this browser alone has. */
    open(request) {
      const mine = held(request);
      if (mine?.kind !== "link" || !holds(mine.value)) return undefined;
      const proof = random();
      const taken = query(
        `UPDATE ${RESETS} SET opened = ? WHERE value = ? AND opened IS NULL RETURNING 1`,
        sha(proof),
        mine.value,
      );
      return taken.length === 0 ? undefined : answer({ state: "ready" }, keep(mine.expires, proof));
    },
    /** The value this browser may finish with now, or undefined. */
    allowed(request) {
      const mine = held(request);
      return mine?.kind === "browser" && holds(mine.value) ? mine.value : undefined;
    },
    /** Uses the value up. For the transaction that confirms the new way in. */
    use: (value) => void query(`UPDATE ${RESETS} SET state = 'used' WHERE value = ?`, value),
  };
}
