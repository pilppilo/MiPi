// Closes the agent's open chats when a sign-in session ends, whatever ended it. Sign-in and the agent are two Durable
// Objects, so ending a session and closing its chats can't be one step. This writes the ended session down in the same
// step, and asks the agent until it has answered.
import { PREFIX } from "./owner.mjs";

/** The close code that tells the client to show sign-in and not to reconnect. */
export const SIGNED_OUT = 4401;
const SESSIONS = PREFIX + "session";
const ENDED = PREFIX + "ended";
const RETRY_MS = 1_000;
const MAX_RETRY_MS = 300_000;
/** An agent that doesn't answer counts as one that couldn't. Closing the same chats twice does no harm. */
const ANSWER_MS = 10_000;

/**
 * `close(ids)` asks the agent to close the chats of these sessions, and throws when it couldn't. Uses the object's only
 * alarm, so sign-in must have an object of its own. `notices` (`notices.mjs`) shares that alarm.
 */
export function chatCloser({ storage, query, close, notices, retryMs = RETRY_MS }) {
  query(`CREATE TABLE IF NOT EXISTS ${ENDED} (session TEXT PRIMARY KEY)`);
  // A trigger, because Better Auth deletes sessions too: at sign-out, and when it is asked about one that ran out.
  query(
    `CREATE TRIGGER IF NOT EXISTS ${ENDED}_note AFTER DELETE ON ${SESSIONS} BEGIN INSERT OR IGNORE INTO ${ENDED} VALUES (old.id); END`,
  );
  // In memory: a restart sets the alarm again from what is stored.
  let ending = 0;
  let failures = 0;
  let armed;
  let flushing;
  const waiting = () => query(`SELECT session FROM ${ENDED}`).map((row) => row.session);

  /** Sets the alarm for the next retry, or else for when the next session runs out. Synchronous, to go with a write. */
  function arm() {
    const now = Date.now();
    const retry =
      ending > 0 || waiting().length > 0
        ? now + Math.min(retryMs * 2 ** failures, MAX_RETRY_MS)
        : undefined;
    const expiry = query(`SELECT min(expiresAt) AS at FROM ${SESSIONS}`)[0].at ?? undefined;
    const next = Math.min(retry ?? Infinity, expiry ?? Infinity, notices?.due() ?? Infinity);
    if (next === armed) return;
    // A retry that is already set stays: moving it on with each request could put it off for good.
    if (retry !== undefined && armed !== undefined && armed > now && armed < next) return;
    if (next !== Infinity) void storage.setAlarm(next);
    else if (armed !== undefined) void storage.deleteAlarm();
    armed = next === Infinity ? undefined : next;
  }

  /** One at a time. What ended while it ran is taken by the next round. */
  function flush() {
    // Before the work starts, not in it: work that ends at once would leave its own finished promise behind here.
    if (flushing === undefined && waiting().length > 0)
      flushing = rounds().finally(() => {
        flushing = undefined;
        arm();
      });
    return Promise.all([flushing, notices?.flush().finally(arm)]);
  }
  async function rounds() {
    try {
      for (let ids = waiting(); ids.length > 0; ids = waiting()) {
        await answered(close(ids));
        for (const id of ids) query(`DELETE FROM ${ENDED} WHERE session = ?`, id);
      }
      failures = 0;
    } catch {
      failures += 1;
    }
  }

  arm();
  return {
    arm,
    flush,
    /** For work in which Better Auth itself ends a session: the alarm is set first, so a crash right after can't lose it. */
    async during(work) {
      ending += 1;
      arm();
      try {
        return await work();
      } finally {
        ending -= 1;
      }
    },
    async alarm() {
      armed = undefined;
      query(`DELETE FROM ${SESSIONS} WHERE expiresAt <= ?`, Date.now());
      arm();
      await flush();
    },
    /**
     * Whether a session still counts, read from storage at this moment. Looks at the session alone, so whatever ends a
     * device must delete its sessions in the same transaction.
     */
    live: (id) =>
      query(`SELECT 1 FROM ${SESSIONS} WHERE id = ? AND expiresAt > ?`, id, Date.now()).length > 0,
  };
}

function answered(call) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("The agent didn't answer")), ANSWER_MS);
  });
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}
