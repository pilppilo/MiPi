/**
 * The one container-hours meter (MIPI-118 PR 3b): every run of a browser backend's container, billed once, by UTC
 * calendar month, as Cloudflare bills Containers. The backend is the source of truth for its runs (`BrowserLifecycle`):
 * when one started and when it stopped, its idle tail included. The agent pulls them, bills each ended run here and
 * acknowledges it back. A run billed but not yet acknowledged (the object stopped in between) comes back on the next
 * pull and is billed nowhere twice: `app_browser_runs` keeps every run id billed.
 *
 * `app_browser_meter` (month → seconds) is the agent's data and goes in exports. `app_browser_runs` doesn't: it only
 * stops a run being billed twice, and a restore starts with no container running.
 *
 * Core code: it names no door, extension or provider.
 */
import type { BrowserRun } from "./browser.ts";

/** A SQLite value, as Durable Object SQL stores it (`SqlStorageValue`). */
type SqlValue = ArrayBuffer | string | number | null;

/**
 * The part of Durable Object SQL (`ctx.storage.sql`) the meter uses. Structural, as `DiagSql` is, so the scripts that
 * import `maintenance.ts` (for the table names) don't need the Workers types.
 */
export interface BrowserSql {
  exec<T extends Record<string, SqlValue>>(
    query: string,
    ...bindings: SqlValue[]
  ): { toArray(): T[]; readonly rowsWritten: number };
}

export const BROWSER_METER_TABLE = "app_browser_meter";

/** The UTC calendar month of `at`, as the meter keys it: `2026-12`. */
export const utcMonth = (at: number): string => new Date(at).toISOString().slice(0, 7);

export const BROWSER_RUNS_TABLE = "app_browser_runs";
/**
 * The owner's take-over (PR 3c): at most one row, kept in storage so a hibernating agent still knows the owner has the
 * browser. Not exported: a restore starts with no browser running, so with nobody in control.
 */
export const BROWSER_TAKEOVER_TABLE = "app_browser_takeover";
/**
 * How many times the owner took the browser or handed it back (PR 3d): one row, one counter, bumped by both. The
 * take-over row is deleted on hand-back, so its `since` can't show a take-over that began and ended while a sign-in's
 * approval waited; this can. Not exported, like the take-over itself.
 */
export const BROWSER_TAKEOVER_EPOCH_TABLE = "app_browser_takeover_epoch";

/** The owner has the browser, since when. */
export interface BrowserTakeover {
  readonly since: number;
}

/** How long a billed run's id is kept: well past any run a backend could still report. */
const RUNS_KEPT_MS = 62 * 24 * 60 * 60 * 1000;

const secondsOf = (from: number, to: number): number =>
  to <= from ? 0 : Math.ceil((to - from) / 1000);

export class BrowserMeter {
  readonly #sql: BrowserSql;

  constructor(sql: BrowserSql) {
    this.#sql = sql;
  }

  /** Makes the tables: when the agent opens, never while maintenance runs (an export fingerprints the schema). */
  ensureTables(): void {
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${BROWSER_METER_TABLE} (
         month TEXT PRIMARY KEY,
         seconds INTEGER NOT NULL
       )`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${BROWSER_RUNS_TABLE} (
         run_id TEXT PRIMARY KEY,
         ended_at INTEGER NOT NULL
       )`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${BROWSER_TAKEOVER_TABLE} (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         since INTEGER NOT NULL
       )`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS ${BROWSER_TAKEOVER_EPOCH_TABLE} (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         epoch INTEGER NOT NULL
       )`,
    );
  }

  /** How many times the owner took the browser or handed it back; 0 before any (or before the tables were made). */
  takeoverEpoch(): number {
    if (!this.#tableExists(BROWSER_TAKEOVER_EPOCH_TABLE)) return 0;
    return (
      this.#sql
        .exec<{ epoch: number }>(`SELECT epoch FROM ${BROWSER_TAKEOVER_EPOCH_TABLE} WHERE id = 1`)
        .toArray()[0]?.epoch ?? 0
    );
  }

  /** Counts one take-over or hand-back, in the same synchronous step as the change it counts. */
  #bumpEpoch(): void {
    this.#sql.exec(
      `INSERT INTO ${BROWSER_TAKEOVER_EPOCH_TABLE} (id, epoch) VALUES (1, 1)
       ON CONFLICT (id) DO UPDATE SET epoch = epoch + 1`,
    );
  }

  /** The owner's take-over, if they have the browser. */
  takeover(): BrowserTakeover | undefined {
    if (!this.#tableExists(BROWSER_TAKEOVER_TABLE)) return undefined;
    const row = this.#sql
      .exec<{ since: number }>(`SELECT since FROM ${BROWSER_TAKEOVER_TABLE} WHERE id = 1`)
      .toArray()[0];
    return row === undefined ? undefined : { since: row.since };
  }

  /** The owner takes the browser. Taking it again keeps when they first did. */
  takeOver(now: number): BrowserTakeover {
    const started = this.#sql.exec(
      `INSERT INTO ${BROWSER_TAKEOVER_TABLE} (id, since) VALUES (1, ?) ON CONFLICT (id) DO NOTHING`,
      now,
    ).rowsWritten;
    if (started > 0) this.#bumpEpoch();
    return this.takeover()!;
  }

  /**
   * The owner hands the browser back (Done, Cancel), or it stopped. True when they had it. With `startedBy`, only a
   * take-over that began then or earlier ends: one the owner started since is theirs.
   */
  release(startedBy?: number): boolean {
    if (!this.#tableExists(BROWSER_TAKEOVER_TABLE)) return false;
    const released =
      startedBy === undefined
        ? this.#sql.exec(`DELETE FROM ${BROWSER_TAKEOVER_TABLE}`).rowsWritten > 0
        : this.#sql.exec(`DELETE FROM ${BROWSER_TAKEOVER_TABLE} WHERE since <= ?`, startedBy)
            .rowsWritten > 0;
    if (released) this.#bumpEpoch();
    return released;
  }

  #tableExists(table: string): boolean {
    return (
      this.#sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)
        .toArray().length > 0
    );
  }

  /** Seconds billed in `month`; none before the tables were made (a read during maintenance or before opening). */
  billed(month: string): number {
    if (!this.#tableExists(BROWSER_METER_TABLE)) return 0;
    return (
      this.#sql
        .exec<{ seconds: number }>(
          `SELECT seconds FROM ${BROWSER_METER_TABLE} WHERE month = ?`,
          month,
        )
        .toArray()[0]?.seconds ?? 0
    );
  }

  /**
   * Bills each ended run once, to the UTC month it ended in, and returns the ids billed now or before: the ones to
   * acknowledge. A run still going is skipped. Both writes of a run happen with no await between them.
   */
  bill(runs: readonly BrowserRun[]): string[] {
    const done: string[] = [];
    for (const run of runs) {
      if (run.endedAt === undefined) continue;
      const added = this.#sql.exec(
        `INSERT INTO ${BROWSER_RUNS_TABLE} (run_id, ended_at) VALUES (?, ?) ON CONFLICT (run_id) DO NOTHING`,
        run.runId,
        run.endedAt,
      ).rowsWritten;
      if (added > 0) {
        this.#sql.exec(
          `INSERT INTO ${BROWSER_METER_TABLE} (month, seconds) VALUES (?, ?)
           ON CONFLICT (month) DO UPDATE SET seconds = seconds + excluded.seconds`,
          utcMonth(run.endedAt),
          secondsOf(run.startedAt, run.endedAt),
        );
      }
      done.push(run.runId);
    }
    return done;
  }

  /** Seconds used this UTC month: what is billed, plus the runs still going so far. */
  used(now: number, running: readonly BrowserRun[]): number {
    return running.reduce(
      (sum, run) => (run.endedAt === undefined ? sum + secondsOf(run.startedAt, now) : sum),
      this.billed(utcMonth(now)),
    );
  }

  /** Forgets billed run ids old enough that no backend still reports them; the meter keeps what they cost. */
  prune(now: number): number {
    if (!this.#tableExists(BROWSER_RUNS_TABLE)) return 0;
    return this.#sql.exec(
      `DELETE FROM ${BROWSER_RUNS_TABLE} WHERE ended_at < ?`,
      now - RUNS_KEPT_MS,
    ).rowsWritten;
  }
}
