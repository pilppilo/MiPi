/**
 * The activity list of the owner's computers (MIPI-153 Milestone 5): what was turned on, paired, allowed and run, and how
 * it ended, for Settings → Computers → Activity and `pnpm computers audit`. Kept in `app_pc_audit` (`store.ts`): exported,
 * so a restore keeps it, and cut to the newest `MAX_AUDIT_ROWS`.
 *
 * A row names an action and its target in one line: a file's path, or the start of a command. File contents, a
 * command's output, pairing codes and tokens never go in one. A command is kept as it was typed, so a password typed
 * into it shows here and in backups; the page and docs/computers.md say so.
 */
import { clipForCard } from "../../../agent/approvals.ts";
import type { ComputerRecord } from "./store.ts";

/** What happened. Each tool call on a PC is a `tool`; `computer_add_folder`'s card is a `roots`. */
export type AuditKind =
  | "switch"
  | "pair"
  | "revoke"
  | "remove"
  | "roots"
  | "grant"
  | "end_access"
  | "tool";

/** How it ended. `aborted` is also what a call says until it ends, so one cut off by a restart is never missed. */
export type AuditOutcome = "ok" | "approved" | "denied" | "refused" | "error" | "aborted";

export interface AuditEvent {
  readonly kind: AuditKind;
  readonly outcome: AuditOutcome;
  /** The PC, by the name it has now: a removed one keeps it in its rows. None for the switch, or when none was reached. */
  readonly computer?: Pick<ComputerRecord, "id"> & { readonly name: string | undefined };
  readonly conversationId?: number;
  /** Made one safe line when it is stored (`auditLine`). */
  readonly summary: string;
}

/** Where the tools write their rows: the computers' runtime, or a test's stand-in. */
export interface AuditLog {
  /** Adds a row, and gives its id. */
  record(event: AuditEvent): number;
  /** Says how a call ended whose row was written, as `aborted`, before it started. */
  settle(id: number, outcome: AuditOutcome): void;
}

/** A row as `GET /audit` answers it. */
export interface AuditRow {
  readonly id: number;
  readonly at: string;
  readonly computer: string | null;
  readonly computerName: string | null;
  readonly conversationId: number | null;
  readonly kind: string;
  readonly outcome: string;
  readonly summary: string;
}

export interface AuditQuery {
  readonly limit: number;
  /** Only rows older than this row id. */
  readonly before?: number;
  readonly computer?: string;
}

export const MAX_AUDIT_ROWS = 500;
export const MAX_AUDIT_SUMMARY = 240;
export const MAX_AUDIT_PAGE = 100;
export const DEFAULT_AUDIT_PAGE = 50;

/** Text with nothing in it that could reorder or hide the rest (control, bidi and zero-width marks). */
export const visible = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "\uFFFD");

/** One line of at most `MAX_AUDIT_SUMMARY` characters. Line breaks become spaces first, so a script stays readable. */
export const auditLine = (text: string, limit = MAX_AUDIT_SUMMARY): string =>
  clipForCard(visible(text.replace(/\s+/gu, " ").trim()), limit);

/** A tool call: its name and what it was for, a path or a command. */
export const callLine = (tool: string, target?: string): string =>
  target === undefined ? tool : `${tool}: ${target}`;

/** What changed between two lists of folders; undefined when nothing did. */
export function rootsChange(
  before: readonly string[],
  after: readonly string[],
): string | undefined {
  const added = after.filter((root) => !before.includes(root));
  const removed = before.filter((root) => !after.includes(root));
  // With both, each is cut by itself, so many added folders never hide that one was removed.
  const limit = MAX_AUDIT_SUMMARY / (added.length > 0 && removed.length > 0 ? 2 : 1) - 12;
  const parts = [
    ...(added.length === 0 ? [] : [`Added ${auditLine(added.join(", "), limit)}`]),
    ...(removed.length === 0 ? [] : [`Removed ${auditLine(removed.join(", "), limit)}`]),
  ];
  return parts.length === 0 ? undefined : parts.join(". ");
}
