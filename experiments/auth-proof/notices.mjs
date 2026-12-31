// Tells the owner, on every channel, that sign-in was reset. A notice is written in the transaction that does the reset,
// so a crash can't lose it. A channel that fails is asked again on its own, and doesn't hold up the others.
import { PREFIX } from "./owner.mjs";

const NOTICES = PREFIX + "notices";
const EVENTS = PREFIX + "events";
const RETRY_MS = 1_000;
const MAX_RETRY_MS = 300_000;
const ANSWER_MS = 10_000;

/**
 * `send(channel, notice)` throws when it couldn't. A notice can arrive twice, after a crash between sending it and
 * writing that down, so it carries an id.
 */
export function notifier({ query, channels, send }) {
  query(
    `CREATE TABLE IF NOT EXISTS ${NOTICES} (id TEXT, channel TEXT, kind TEXT, at INTEGER, tries INTEGER, next INTEGER, PRIMARY KEY (id, channel))`,
  );
  // What the web app shows. It stays, so whoever signs in next can't make it go away.
  query(`CREATE TABLE IF NOT EXISTS ${EVENTS} (id TEXT PRIMARY KEY, kind TEXT, at INTEGER)`);
  let flushing;

  async function deliver({ id, channel, kind, at, tries }) {
    // Before sending: a crash on the way then comes back to it, and not at once.
    query(
      `UPDATE ${NOTICES} SET tries = tries + 1, next = ? WHERE id = ? AND channel = ?`,
      Date.now() + Math.min(RETRY_MS * 2 ** tries, MAX_RETRY_MS),
      id,
      channel,
    );
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("No answer")), ANSWER_MS);
    });
    try {
      await Promise.race([send(channel, { id, kind, at }), late]);
      query(`DELETE FROM ${NOTICES} WHERE id = ? AND channel = ?`, id, channel);
    } catch {
      // Stays, and is due again at `next`.
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /** For the transaction that does what the notice is about. */
    add(kind, at) {
      const id = crypto.randomUUID();
      // The request that adds it also sends it. The alarm is for when that one crashes, so it must not go off during it:
      // an alarm that a crash interrupts isn't sure to run again.
      const soon = Date.now() + RETRY_MS;
      query(`INSERT INTO ${EVENTS} VALUES (?, ?, ?)`, id, kind, at);
      for (const channel of channels)
        query(`INSERT INTO ${NOTICES} VALUES (?, ?, ?, ?, 0, ?)`, id, channel, kind, at, soon);
    },
    list: () => query(`SELECT id, kind, at FROM ${EVENTS} ORDER BY at, rowid`),
    /** When the next one is due, or undefined. */
    due: () => query(`SELECT min(next) AS at FROM ${NOTICES}`)[0].at ?? undefined,
    /** One at a time. Sends what is new or due. The rest waits for the alarm. */
    flush() {
      flushing ??= Promise.all(
        query(`SELECT * FROM ${NOTICES} WHERE tries = 0 OR next <= ?`, Date.now()).map(deliver),
      ).finally(() => {
        flushing = undefined;
      });
      return flushing;
    },
  };
}
