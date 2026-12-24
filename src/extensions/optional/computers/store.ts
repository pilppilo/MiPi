/**
 * What the computers extension stores (MIPI-153), in the agent's SQLite beside Pi Durable's tables.
 *
 * - `app_pc_computers` (exported): each paired machine's id, name and allowed roots, so a restore keeps the setup and
 *   only needs a re-pair.
 * - `app_pc_settings` (exported): the master switch. No row is off, on every lane until the owner turns it on.
 * - `app_pc_audit` (exported): the activity list, its newest `MAX_AUDIT_ROWS` rows (`audit.ts`).
 * - `app_private_pc_codes` and `app_private_pc_grants` (never exported or restored, `gateways.ts`): pairing codes and
 *   each machine's grant, with its refresh token, as SHA-256 hashes only.
 * - `app_private_pc_session_grants` (never exported or restored): until when a chat may change files and run commands on
 *   a machine (`session-grant.ts`).
 */
import type { GatewaySql } from "../../../agent/gateways.ts";
import type { HaltMark } from "../../../agent/halts.ts";
import {
  auditLine,
  type AuditEvent,
  type AuditOutcome,
  type AuditQuery,
  type AuditRow,
  MAX_AUDIT_ROWS,
} from "./audit.ts";
import { CODE_TTL_MS, REFRESH_TTL_MS } from "./tokens.ts";
import { DEVICE_INTERVAL_SECONDS, DEVICE_TTL_SECONDS } from "./device.ts";

export const COMPUTERS_TABLE = "app_pc_computers";
export const SETTINGS_TABLE = "app_pc_settings";
/** The master switch's row in `app_pc_settings`. */
const ENABLED_SETTING = "enabled";
export const AUDIT_TABLE = "app_pc_audit";
export const CODES_TABLE = "app_private_pc_codes";
export const GRANTS_TABLE = "app_private_pc_grants";
const DEVICES_TABLE = "app_private_pc_devices";
const MAX_PENDING_DEVICES = 5;
/** Allow normal timing variation without increasing the daemon's poll interval. */
const DEVICE_POLL_GRACE_MS = 1000;
const SESSION_GRANTS_TABLE = "app_private_pc_session_grants";
export const PRIVATE_TABLES = [
  CODES_TABLE,
  GRANTS_TABLE,
  DEVICES_TABLE,
  SESSION_GRANTS_TABLE,
] as const;

interface DeviceRow {
  computer: string;
  approved: number;
  approved_name: string | null;
  interval_seconds: number;
  poll_at: number;
}

/** After a refresh, the token it replaced still works this long, in case pi-env never got the answer. */
export const PREVIOUS_REFRESH_GRACE_MS = 10 * 60_000;

/** A paired (or once paired) machine. */
export interface ComputerRecord {
  readonly id: string;
  readonly name: string;
  /** The project folders MiPi may use there (MIPI-153 Milestone 3); none until the owner sets them. */
  readonly roots: readonly string[];
  readonly createdAt: number;
}

/** A pairing code waiting to be used. */
export interface PairingCode {
  readonly name: string | null;
  /** A code that re-pairs this machine only; null for a new one. */
  readonly computer: string | null;
  readonly expiresAt: number;
}

/** A machine's current grant. */
export interface Grant {
  readonly computer: string;
  readonly grantId: string;
  readonly issuedAt: number;
}

/** The owner's yes to one chat changing files and running commands on one machine, until `expiresAt`. */
export interface SessionGrant {
  readonly conversationId: number;
  readonly computer: string;
  readonly expiresAt: number;
  /** The chat as it was when it asked: a Stop, an archive or a reset after it ends the grant. */
  readonly mark: HaltMark;
}

/** What became of a folder the owner approved: saved, there already, or why not. */
export type AddedRoot = "added" | "present" | "full" | "gone";

export class ComputerStore {
  readonly #sql: GatewaySql;
  #ready = false;

  constructor(sql: GatewaySql) {
    this.#sql = sql;
  }

  /** Makes the tables on first use, not when the agent opens: a lane that never pairs a machine has none. */
  #tables(): GatewaySql {
    if (!this.#ready) {
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS ${COMPUTERS_TABLE} (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, roots TEXT NOT NULL, created_at INTEGER NOT NULL)`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS ${SETTINGS_TABLE} (
        name TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      // AUTOINCREMENT: an id is never used twice, which paging back through the list (`before`) relies on.
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS ${AUDIT_TABLE} (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, computer TEXT, computer_name TEXT,
        conversation INTEGER, kind TEXT NOT NULL, outcome TEXT NOT NULL, summary TEXT NOT NULL)`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS ${CODES_TABLE} (
        hash TEXT PRIMARY KEY, name TEXT, computer TEXT, expires_at INTEGER NOT NULL)`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS ${GRANTS_TABLE} (
        computer TEXT PRIMARY KEY, grant_id TEXT NOT NULL, refresh_hash TEXT NOT NULL,
        previous_hash TEXT, previous_until INTEGER, refresh_expires_at INTEGER NOT NULL,
        issued_at INTEGER NOT NULL)`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS ${DEVICES_TABLE} (
        device_hash TEXT PRIMARY KEY, user_hash TEXT UNIQUE NOT NULL, computer TEXT NOT NULL,
        expires_at INTEGER NOT NULL, approved INTEGER NOT NULL DEFAULT 0, approved_name TEXT,
        interval_seconds INTEGER NOT NULL, poll_at INTEGER NOT NULL)`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS ${SESSION_GRANTS_TABLE} (
        conversation INTEGER NOT NULL, computer TEXT NOT NULL, expires_at INTEGER NOT NULL,
        halts INTEGER NOT NULL, entry INTEGER NOT NULL, PRIMARY KEY (conversation, computer))`);
      this.#ready = true;
    }
    return this.#sql;
  }

  /**
   * The master switch: whether computers are on. Off (no row, or anything but `on`) until the owner turns it on; off
   * pauses them, and the pairings stay.
   */
  enabled(): boolean {
    const row = this.#tables()
      .exec<{ value: string }>(
        `SELECT value FROM ${SETTINGS_TABLE} WHERE name = ?`,
        ENABLED_SETTING,
      )
      .toArray()[0];
    return row?.value === "on";
  }

  setEnabled(on: boolean): void {
    this.#tables().exec(
      `INSERT INTO ${SETTINGS_TABLE} (name, value) VALUES (?, ?)
       ON CONFLICT (name) DO UPDATE SET value = excluded.value`,
      ENABLED_SETTING,
      on ? "on" : "off",
    );
    if (!on) this.endSessionGrants();
  }

  computers(): ComputerRecord[] {
    return this.#tables()
      .exec<{ id: string; name: string; roots: string; created_at: number }>(
        `SELECT id, name, roots, created_at FROM ${COMPUTERS_TABLE} ORDER BY created_at, id`,
      )
      .toArray()
      .map(recordOf);
  }

  computer(id: string): ComputerRecord | undefined {
    const row = this.#tables()
      .exec<{ id: string; name: string; roots: string; created_at: number }>(
        `SELECT id, name, roots, created_at FROM ${COMPUTERS_TABLE} WHERE id = ?`,
        id,
      )
      .toArray()[0];
    return row === undefined ? undefined : recordOf(row);
  }

  /** Adds a machine, or renames one that exists (its roots stay). */
  putComputer(id: string, name: string, now: number): void {
    this.#tables().exec(
      `INSERT INTO ${COMPUTERS_TABLE} (id, name, roots, created_at) VALUES (?, ?, '[]', ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name`,
      id,
      name,
      now,
    );
  }

  setRoots(id: string, roots: readonly string[]): boolean {
    return (
      this.#tables().exec(
        `UPDATE ${COMPUTERS_TABLE} SET roots = ? WHERE id = ?`,
        JSON.stringify(roots),
        id,
      ).rowsWritten > 0
    );
  }

  /**
   * Allows one more folder, keeping the ones there now: read and written with no await between, so an edit in Settings
   * while a card waited is never lost.
   */
  addRoot(id: string, root: string, max: number): AddedRoot {
    const record = this.computer(id);
    if (record === undefined) return "gone";
    if (record.roots.includes(root)) return "present";
    if (record.roots.length >= max) return "full";
    this.setRoots(id, [...record.roots, root]);
    return "added";
  }

  /** Lets a chat change files and run commands on a machine until a time, replacing what it had there. */
  putSessionGrant({ conversationId, computer, expiresAt, mark }: SessionGrant, now: number): void {
    const sql = this.#tables();
    sql.exec(`DELETE FROM ${SESSION_GRANTS_TABLE} WHERE expires_at <= ?`, now);
    sql.exec(
      `INSERT OR REPLACE INTO ${SESSION_GRANTS_TABLE}
         (conversation, computer, expires_at, halts, entry) VALUES (?, ?, ?, ?, ?)`,
      conversationId,
      computer,
      expiresAt,
      mark.count,
      mark.entry,
    );
  }

  /** The unexpired ones. Whether the chat was stopped since is the caller's to check (`halts.ts`). */
  sessionGrants(now: number): SessionGrant[] {
    return this.#tables()
      .exec<{
        conversation: number;
        computer: string;
        expires_at: number;
        halts: number;
        entry: number;
      }>(
        `SELECT conversation, computer, expires_at, halts, entry FROM ${SESSION_GRANTS_TABLE}
         WHERE expires_at > ? ORDER BY conversation, computer`,
        now,
      )
      .toArray()
      .map((row) => ({
        conversationId: row.conversation,
        computer: row.computer,
        expiresAt: row.expires_at,
        mark: { count: row.halts, entry: row.entry },
      }));
  }

  sessionGrant(conversationId: number, computer: string, now: number): SessionGrant | undefined {
    return this.sessionGrants(now).find(
      (grant) => grant.conversationId === conversationId && grant.computer === computer,
    );
  }

  /** Ends every chat's on one machine, or on all of them. */
  endSessionGrants(computer?: string): void {
    const sql = this.#tables();
    if (computer === undefined) sql.exec(`DELETE FROM ${SESSION_GRANTS_TABLE}`);
    else sql.exec(`DELETE FROM ${SESSION_GRANTS_TABLE} WHERE computer = ?`, computer);
  }

  /** Forgets a machine and its grant. */
  removeComputer(id: string): boolean {
    const sql = this.#tables();
    this.endSessionGrants(id);
    sql.exec(`DELETE FROM ${GRANTS_TABLE} WHERE computer = ?`, id);
    sql.exec(`DELETE FROM ${CODES_TABLE} WHERE computer = ?`, id);
    sql.exec(`DELETE FROM ${DEVICES_TABLE} WHERE computer = ?`, id);
    return sql.exec(`DELETE FROM ${COMPUTERS_TABLE} WHERE id = ?`, id).rowsWritten > 0;
  }

  /** Adds a row to the activity list and drops the oldest over the cap, with no await between. Gives the row's id. */
  addAudit({ kind, outcome, computer, conversationId, summary }: AuditEvent, now: number): number {
    const sql = this.#tables();
    const { id } = sql
      .exec<{ id: number }>(
        `INSERT INTO ${AUDIT_TABLE} (at, computer, computer_name, conversation, kind, outcome, summary)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        now,
        computer?.id ?? null,
        computer?.name ?? null,
        conversationId ?? null,
        kind,
        outcome,
        auditLine(summary),
      )
      .toArray()[0]!;
    sql.exec(`DELETE FROM ${AUDIT_TABLE} WHERE id <= ?`, id - MAX_AUDIT_ROWS);
    return id;
  }

  /** How a call ended whose row still says `aborted`. */
  settleAudit(id: number, outcome: AuditOutcome): void {
    this.#tables().exec(
      `UPDATE ${AUDIT_TABLE} SET outcome = ? WHERE id = ? AND outcome = 'aborted'`,
      outcome,
      id,
    );
  }

  /** The activity list, newest first, a page at a time. */
  audit({ limit, before, computer }: AuditQuery): {
    readonly rows: AuditRow[];
    readonly hasMore: boolean;
  } {
    const found = this.#tables()
      .exec<{
        id: number;
        at: number;
        computer: string | null;
        computer_name: string | null;
        conversation: number | null;
        kind: string;
        outcome: string;
        summary: string;
      }>(
        `SELECT id, at, computer, computer_name, conversation, kind, outcome, summary FROM ${AUDIT_TABLE}
         WHERE id < ?${computer === undefined ? "" : " AND computer = ?"} ORDER BY id DESC LIMIT ?`,
        before ?? Number.MAX_SAFE_INTEGER,
        ...(computer === undefined ? [] : [computer]),
        limit + 1,
      )
      .toArray();
    return {
      rows: found.slice(0, limit).map((row) => ({
        id: row.id,
        at: new Date(row.at).toISOString(),
        computer: row.computer,
        computerName: row.computer_name,
        conversationId: row.conversation,
        kind: row.kind,
        outcome: row.outcome,
        summary: row.summary,
      })),
      hasMore: found.length > limit,
    };
  }

  addCode(hash: string, name: string | null, computer: string | null, now: number): number {
    const sql = this.#tables();
    // Expired codes go whenever a new one is made: there are never many.
    sql.exec(`DELETE FROM ${CODES_TABLE} WHERE expires_at <= ?`, now);
    const expiresAt = now + CODE_TTL_MS;
    sql.exec(
      `INSERT INTO ${CODES_TABLE} (hash, name, computer, expires_at) VALUES (?, ?, ?, ?)`,
      hash,
      name,
      computer,
      expiresAt,
    );
    return expiresAt;
  }

  /** A code that hasn't expired; it stays until `takeCode`. */
  code(hash: string, now: number): PairingCode | undefined {
    const row = this.#tables()
      .exec<{ name: string | null; computer: string | null; expires_at: number }>(
        `SELECT name, computer, expires_at FROM ${CODES_TABLE} WHERE hash = ? AND expires_at > ?`,
        hash,
        now,
      )
      .toArray()[0];
    return row === undefined
      ? undefined
      : { name: row.name, computer: row.computer, expiresAt: row.expires_at };
  }

  takeCode(hash: string): void {
    this.#tables().exec(`DELETE FROM ${CODES_TABLE} WHERE hash = ?`, hash);
  }

  addDevice(deviceHash: string, userHash: string, computer: string, now: number): boolean {
    const sql = this.#tables();
    sql.exec(`DELETE FROM ${DEVICES_TABLE} WHERE expires_at <= ?`, now);
    return (
      sql.exec(
        `INSERT OR IGNORE INTO ${DEVICES_TABLE}
        (device_hash, user_hash, computer, expires_at, interval_seconds, poll_at)
        SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM ${DEVICES_TABLE}) < ?`,
        deviceHash,
        userHash,
        computer,
        now + DEVICE_TTL_SECONDS * 1000,
        DEVICE_INTERVAL_SECONDS,
        now + DEVICE_INTERVAL_SECONDS * 1000,
        MAX_PENDING_DEVICES,
      ).rowsWritten > 0
    );
  }

  pendingDevice(userHash: string, now: number): string | undefined {
    return this.#tables()
      .exec<{ computer: string }>(
        `SELECT computer FROM ${DEVICES_TABLE} WHERE user_hash = ? AND expires_at > ? AND approved = 0`,
        userHash,
        now,
      )
      .toArray()[0]?.computer;
  }

  approveDevice(userHash: string, name: string | null): void {
    this.#tables().exec(
      `UPDATE ${DEVICES_TABLE} SET approved = 1, approved_name = ? WHERE user_hash = ?`,
      name,
      userHash,
    );
  }

  devicePoll(
    hash: string,
    now: number,
  ):
    | { kind: "approved"; computer: string; name: string | null }
    | { kind: "expired_token" | "authorization_pending" | "slow_down" } {
    const sql = this.#tables();
    const row = sql
      .exec<DeviceRow & Record<string, string | number | null>>(
        `SELECT computer, approved, approved_name, interval_seconds, poll_at FROM ${DEVICES_TABLE}
       WHERE device_hash = ? AND expires_at > ?`,
        hash,
        now,
      )
      .toArray()[0];
    if (row === undefined) return { kind: "expired_token" };
    const early = row.poll_at - now > DEVICE_POLL_GRACE_MS;
    if (!early && row.approved === 1)
      return { kind: "approved", computer: row.computer, name: row.approved_name };
    const interval = row.interval_seconds + (early ? 5 : 0);
    sql.exec(
      `UPDATE ${DEVICES_TABLE} SET interval_seconds = ?, poll_at = ? WHERE device_hash = ?`,
      interval,
      now + interval * 1000,
      hash,
    );
    return { kind: early ? "slow_down" : "authorization_pending" };
  }

  takeDevice(hash: string, now: number): boolean {
    return (
      this.#tables().exec(
        `DELETE FROM ${DEVICES_TABLE} WHERE device_hash = ? AND expires_at > ? AND approved = 1`,
        hash,
        now,
      ).rowsWritten > 0
    );
  }

  clearDevices(computer?: string): void {
    const sql = this.#tables();
    if (computer === undefined) sql.exec(`DELETE FROM ${DEVICES_TABLE}`);
    else sql.exec(`DELETE FROM ${DEVICES_TABLE} WHERE computer = ?`, computer);
  }

  /** Replaces a machine's grant: every token of the earlier one stops working. */
  putGrant(computer: string, grantId: string, refreshHash: string, now: number): void {
    this.#tables().exec(
      `INSERT INTO ${GRANTS_TABLE}
         (computer, grant_id, refresh_hash, previous_hash, previous_until, refresh_expires_at, issued_at)
       VALUES (?, ?, ?, NULL, NULL, ?, ?)
       ON CONFLICT (computer) DO UPDATE SET grant_id = excluded.grant_id,
         refresh_hash = excluded.refresh_hash, previous_hash = NULL, previous_until = NULL,
         refresh_expires_at = excluded.refresh_expires_at, issued_at = excluded.issued_at`,
      computer,
      grantId,
      refreshHash,
      now + REFRESH_TTL_MS,
      now,
    );
  }

  grant(computer: string): Grant | undefined {
    const row = this.#tables()
      .exec<{ computer: string; grant_id: string; issued_at: number }>(
        `SELECT computer, grant_id, issued_at FROM ${GRANTS_TABLE} WHERE computer = ?`,
        computer,
      )
      .toArray()[0];
    return row === undefined
      ? undefined
      : { computer: row.computer, grantId: row.grant_id, issuedAt: row.issued_at };
  }

  /** The grant a refresh token (by hash) belongs to: the current one, or the one it replaced within the grace. */
  grantByRefresh(hash: string, now: number): Grant | undefined {
    const row = this.#tables()
      .exec<{ computer: string; grant_id: string; issued_at: number }>(
        `SELECT computer, grant_id, issued_at FROM ${GRANTS_TABLE}
         WHERE refresh_expires_at > ?
           AND (refresh_hash = ? OR (previous_hash = ? AND previous_until > ?))`,
        now,
        hash,
        hash,
        now,
      )
      .toArray()[0];
    return row === undefined
      ? undefined
      : { computer: row.computer, grantId: row.grant_id, issuedAt: row.issued_at };
  }

  /**
   * The machine whose grant a refresh token (by hash) belongs to, for its revocation: also an expired token, and the one
   * before the last whatever its grace. Neither may refresh any more, but the PC that holds it must still be signed out.
   */
  computerByAnyRefresh(hash: string): string | undefined {
    return this.#tables()
      .exec<{ computer: string }>(
        `SELECT computer FROM ${GRANTS_TABLE} WHERE refresh_hash = ? OR previous_hash = ?`,
        hash,
        hash,
      )
      .toArray()[0]?.computer;
  }

  /** Rotates a grant's refresh token; the one used stays valid for a short grace. */
  rotateRefresh(computer: string, usedHash: string, newHash: string, now: number): void {
    this.#tables().exec(
      `UPDATE ${GRANTS_TABLE} SET previous_hash = ?, previous_until = ?, refresh_hash = ?,
         refresh_expires_at = ? WHERE computer = ?`,
      usedHash,
      now + PREVIOUS_REFRESH_GRACE_MS,
      newHash,
      now + REFRESH_TTL_MS,
      computer,
    );
  }

  /** Ends a machine's grant; whether it had one. */
  revoke(computer: string): boolean {
    this.endSessionGrants(computer);
    return (
      this.#tables().exec(`DELETE FROM ${GRANTS_TABLE} WHERE computer = ?`, computer).rowsWritten >
      0
    );
  }
}

function recordOf(row: {
  id: string;
  name: string;
  roots: string;
  created_at: number;
}): ComputerRecord {
  let roots: unknown;
  try {
    roots = JSON.parse(row.roots);
  } catch {
    roots = [];
  }
  // Stored data read back: a restore may bring a row from an older build.
  return {
    id: row.id,
    name: row.name,
    roots: Array.isArray(roots) ? roots.filter((root) => typeof root === "string") : [],
    createdAt: row.created_at,
  };
}
