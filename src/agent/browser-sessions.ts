/**
 * Browser sessions and the monthly browser-hours meter (MIPI-118).
 *
 * `app_browser_sessions` lists the browsers MiPi has open for a sign-in, with three separate deadlines:
 *
 * - the takeover link (`linkExpiresAt`): only limits opening it, not a viewer already connected;
 * - the browser's idle timeout (`idleUntil`, Browser Run's `keep_alive`, at most 20 minutes);
 * - the owner's wait (`waitUntil`, 5 to 30 minutes from Settings → Browser).
 *
 * A Durable Object can be evicted and wake in the middle of a takeover, so nothing is closed at startup: `reconcile`
 * keeps a session whose task is still parked and within its deadlines, and closes only those past one or whose task is
 * gone. Closing is idempotent, and records the session's seconds into the meter exactly once (when `closed_at` is first
 * set), on every path, error paths included.
 *
 * The meter (`app_browser_meter`) counts seconds per UTC calendar month, as Browser Run bills, not per Chicago day
 * (`cap-day.ts`). Exports skip the sessions (a restore starts them empty; their browsers are gone) and keep the meter.
 *
 * Core code: it names no door, extension or provider.
 */

/** A SQLite value, as Durable Object SQL stores it (`SqlStorageValue`). */
type SqlValue = ArrayBuffer | string | number | null;

/**
 * The part of Durable Object SQL (`ctx.storage.sql`) the sessions use. Structural, as `DiagSql` is, so the scripts that
 * import `maintenance.ts` (for the table names) don't need the Workers types.
 */
export interface BrowserSql {
  exec<T extends Record<string, SqlValue>>(
    query: string,
    ...bindings: SqlValue[]
  ): { toArray(): T[]; readonly rowsWritten: number };
}

export const BROWSER_SESSIONS_TABLE = "app_browser_sessions";
export const BROWSER_METER_TABLE = "app_browser_meter";

/** The owner's limits (Settings → Browser): hours a month, and browsers open at once. */
export interface BrowserLimits {
  readonly hoursPerMonth: number;
  readonly atOnce: number;
}

/** Workers Paid includes 10 browser hours a month; one browser at a time until the owner allows more (up to 3). */
export const DEFAULT_BROWSER_LIMITS: BrowserLimits = { hoursPerMonth: 10, atOnce: 1 };
export const MAX_BROWSERS_AT_ONCE = 3;

export interface BrowserDeadlines {
  /** When the takeover link stops opening; none until one was minted. */
  readonly linkExpiresAt?: number;
  readonly idleUntil: number;
  readonly waitUntil: number;
}

export interface OpenBrowserSession extends BrowserDeadlines {
  readonly sessionId: string;
  /** The task parked on the takeover, or that runs the headless attempt. */
  readonly taskId: string;
  readonly startedAt: number;
}

export type BrowserAdmission =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly hold: "browser-hours" | "browsers-at-once";
      readonly reason: string;
    };

type SessionRow = {
  session_id: string;
  task_id: string;
  started_at: number;
  link_expires_at: number | null;
  idle_until: number;
  wait_until: number;
  closed_at: number | null;
};

/** The UTC calendar month of `at`, as the meter keys it: `2026-12`. */
export const utcMonth = (at: number): string => new Date(at).toISOString().slice(0, 7);

const sessionOf = (row: SessionRow): OpenBrowserSession => ({
  sessionId: row.session_id,
  taskId: row.task_id,
  startedAt: row.started_at,
  ...(row.link_expires_at === null ? {} : { linkExpiresAt: row.link_expires_at }),
  idleUntil: row.idle_until,
  waitUntil: row.wait_until,
});

/** The earliest deadline a session has: past it, the session is over. */
const endOf = (session: BrowserDeadlines): number => Math.min(session.idleUntil, session.waitUntil);

export class BrowserSessions {
  readonly #sql: BrowserSql;

  constructor(sql: BrowserSql) {
    this.#sql = sql;
  }

  /** Makes the tables: when the agent opens, never while maintenance runs (an export fingerprints the schema). */
  ensureTables(): void {
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${BROWSER_SESSIONS_TABLE} (
         session_id TEXT PRIMARY KEY,
         task_id TEXT NOT NULL,
         started_at INTEGER NOT NULL,
         link_expires_at INTEGER,
         idle_until INTEGER NOT NULL,
         wait_until INTEGER NOT NULL,
         closed_at INTEGER
       )`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${BROWSER_METER_TABLE} (
         month TEXT PRIMARY KEY,
         seconds INTEGER NOT NULL
       )`,
    );
  }

  #tableExists(table: string): boolean {
    return (
      this.#sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)
        .toArray().length > 0
    );
  }

  /** The sessions not yet closed. */
  open(): OpenBrowserSession[] {
    if (!this.#tableExists(BROWSER_SESSIONS_TABLE)) return [];
    return this.#sql
      .exec<SessionRow>(
        `SELECT * FROM ${BROWSER_SESSIONS_TABLE} WHERE closed_at IS NULL ORDER BY started_at`,
      )
      .toArray()
      .map(sessionOf);
  }

  /** Seconds used in this UTC month, including sessions that have yet to be reconciled. */
  usedSeconds(now: number): number {
    return this.#usedSeconds(now, this.open());
  }

  #usedSeconds(now: number, sessions: readonly OpenBrowserSession[]): number {
    const month = utcMonth(now);
    const billed = this.#tableExists(BROWSER_METER_TABLE)
      ? (this.#sql
          .exec<{ seconds: number }>(
            `SELECT seconds FROM ${BROWSER_METER_TABLE} WHERE month = ?`,
            month,
          )
          .toArray()[0]?.seconds ?? 0)
      : 0;
    return sessions.reduce((sum, session) => {
      const end = Math.min(now, endOf(session));
      if (end <= session.startedAt || utcMonth(end) !== month) return sum;
      return sum + Math.ceil((end - session.startedAt) / 1000);
    }, billed);
  }

  /**
   * Whether a new browser may start now (the gate): under this month's hours, and under the browsers at once. Changes
   * nothing; `start` records the session once the backend opened it.
   */
  admit(now: number, limits: BrowserLimits = DEFAULT_BROWSER_LIMITS): BrowserAdmission {
    const sessions = this.open();
    const used = this.#usedSeconds(now, sessions);
    if (used >= limits.hoursPerMonth * 3600) {
      return {
        ok: false,
        hold: "browser-hours",
        reason: `MiPi used this month's ${limits.hoursPerMonth} browser hours; raise the limit in Settings → Browser or wait for the 1st (UTC)`,
      };
    }
    const atOnce = Math.min(Math.max(1, Math.floor(limits.atOnce)), MAX_BROWSERS_AT_ONCE);
    if (sessions.filter((session) => now < endOf(session)).length >= atOnce) {
      return {
        ok: false,
        hold: "browsers-at-once",
        reason:
          atOnce === 1
            ? "another sign-in is using the browser; try again when it's done"
            : `${atOnce} sign-ins are using browsers; try again when one is done`,
      };
    }
    return { ok: true };
  }

  /** Records a browser the backend opened. A session id already known is left as it is. */
  start(session: OpenBrowserSession): void {
    this.#sql.exec(
      `INSERT INTO ${BROWSER_SESSIONS_TABLE}
         (session_id, task_id, started_at, link_expires_at, idle_until, wait_until, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (session_id) DO NOTHING`,
      session.sessionId,
      session.taskId,
      session.startedAt,
      session.linkExpiresAt ?? null,
      session.idleUntil,
      session.waitUntil,
    );
  }

  /** Moves an open session's deadlines (a new link minted, the browser kept alive). Nothing for a closed one. */
  touch(sessionId: string, deadlines: Partial<BrowserDeadlines>): boolean {
    if (!this.#tableExists(BROWSER_SESSIONS_TABLE)) return false;
    return (
      this.#sql.exec(
        `UPDATE ${BROWSER_SESSIONS_TABLE}
         SET link_expires_at = COALESCE(?, link_expires_at), idle_until = COALESCE(?, idle_until),
             wait_until = COALESCE(?, wait_until)
         WHERE session_id = ? AND closed_at IS NULL`,
        deadlines.linkExpiresAt ?? null,
        deadlines.idleUntil ?? null,
        deadlines.waitUntil ?? null,
        sessionId,
      ).rowsWritten > 0
    );
  }

  /**
   * Marks a session closed and bills its seconds to the meter, once: a second close (Done after Cancel, the alarm
   * after Done) changes nothing and returns undefined. Returns the seconds billed. Both writes happen with no await
   * between them, so nothing else runs in the object in between.
   */
  close(sessionId: string, now: number): number | undefined {
    if (!this.#tableExists(BROWSER_SESSIONS_TABLE) || !this.#tableExists(BROWSER_METER_TABLE)) {
      return undefined;
    }
    const row = this.#sql
      .exec<SessionRow>(
        `SELECT * FROM ${BROWSER_SESSIONS_TABLE} WHERE session_id = ? AND closed_at IS NULL`,
        sessionId,
      )
      .toArray()[0];
    if (row === undefined) return undefined;
    const closedAt = Math.max(row.started_at, Math.min(now, endOf(sessionOf(row))));
    const changed = this.#sql.exec(
      `UPDATE ${BROWSER_SESSIONS_TABLE} SET closed_at = ? WHERE session_id = ? AND closed_at IS NULL`,
      closedAt,
      sessionId,
    ).rowsWritten;
    if (changed === 0) return undefined;
    const seconds = Math.ceil((closedAt - row.started_at) / 1000);
    this.#sql.exec(
      `INSERT INTO ${BROWSER_METER_TABLE} (month, seconds) VALUES (?, ?)
       ON CONFLICT (month) DO UPDATE SET seconds = seconds + excluded.seconds`,
      utcMonth(closedAt),
      seconds,
    );
    return seconds;
  }

  /**
   * After a wake: closes (and bills) each open session past a deadline or whose task is no longer parked on it, and
   * keeps the rest. Returns the ids closed, for the backend to close their browsers.
   */
  reconcile(now: number, stillParked: (taskId: string) => boolean): string[] {
    const closed: string[] = [];
    for (const session of this.open()) {
      if (now < endOf(session) && stillParked(session.taskId)) continue;
      if (this.close(session.sessionId, now) !== undefined) {
        closed.push(session.sessionId);
      }
    }
    return closed;
  }

  /** The next deadline among the open sessions, for the alarm; undefined when none is open. */
  nextDeadline(): number | undefined {
    const ends = this.open().map(endOf);
    return ends.length === 0 ? undefined : Math.min(...ends);
  }

  /** Forgets closed sessions older than `before`: the meter keeps what they cost. */
  pruneClosed(before: number): number {
    if (!this.#tableExists(BROWSER_SESSIONS_TABLE)) return 0;
    return this.#sql.exec(
      `DELETE FROM ${BROWSER_SESSIONS_TABLE} WHERE closed_at IS NOT NULL AND closed_at < ?`,
      before,
    ).rowsWritten;
  }
}
