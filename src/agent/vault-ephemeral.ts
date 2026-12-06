/**
 * What a login card leaves behind for one task (MIPI-117), kept apart from the Vault's items in `app_vault_ephemeral`:
 *
 * - a **temporary login**: a login the owner entered without "Save to vault", encrypted under the lane's data key like
 *   any bot row, scoped to the conversation, bot, site and run that asked for it, and gone within
 *   `TEMPORARY_LOGIN_TTL_MS`;
 * - a **card grant**: the card counts as the owner's first-use approval of the site for the run that asked (reads only),
 *   for a saved login and a temporary one alike.
 *
 * Neither outlives its run: rows go when the run ends or is aborted (the sweeper below looks again on every change of a
 * run), when their time is up (a wake source on the shared alarm, so an idle object wakes to purge them), and whenever
 * the Vault opens or a secret is used. Export and restore skip the table, as they skip the diagnostic log: a backup
 * never holds one. A row in it is never shown in Settings → Vault or to a bot's `vault_list`.
 *
 * Core code: it names no door or extension.
 */
import { LiveDoc } from "./pi/durable.ts";
import type { CommitChanges, SourceWake, WakeSource } from "./wake-sources.ts";

export const VAULT_EPHEMERAL_TABLE = "app_vault_ephemeral";

/** A run that a row belongs to: its conversation and Pi Durable's `run.first` (null for a run that has none). */
export type EphemeralRun = { readonly conversationId: number; readonly runFirst: number | null };

/** The part of the vault the sweeper drives. */
export interface EphemeralRows {
  /** When the earliest row expires, or undefined when there are none. */
  nextEphemeralExpiry(): number | undefined;
  /** Deletes the rows whose time is up, and their sign-in sessions. */
  purgeExpiredEphemeral(): number;
  /** The runs that rows belong to. */
  ephemeralRuns(): readonly EphemeralRun[];
  /** Deletes the rows of a conversation that belong to the runs named (runs that ended), and only those. */
  endEphemeral(conversationId: number, ended: readonly (number | null)[]): number;
}

/** Whether a commit changed a run (Pi Durable's `pi.live` document): the moment a run can have ended. */
export const isRunChange = (publication: CommitChanges): boolean =>
  publication.changes.some(
    (change) => change.type === "document" && change.record?.kind === LiveDoc.definition.kind,
  );

/**
 * Purges the rows of runs that ended, and the rows whose time is up, on the Durable Object's one alarm (`alarm.ts`).
 * `liveRun` reads a conversation's live `run.first` (undefined when no run is live).
 */
export class EphemeralSweeper implements WakeSource {
  readonly name = "Vault temporary logins";
  readonly #rows: EphemeralRows;
  readonly #liveRun: (conversationId: number) => Promise<number | null | undefined>;
  readonly #onWakeChange: () => void;
  readonly #report: (message: string, error: unknown) => void;
  #closed = false;
  #sweeping: Promise<void> | undefined;
  #again = false;

  constructor(options: {
    readonly rows: EphemeralRows;
    readonly liveRun: (conversationId: number) => Promise<number | null | undefined>;
    readonly onWakeChange: () => void;
    readonly report: (message: string, error: unknown) => void;
  }) {
    this.#rows = options.rows;
    this.#liveRun = options.liveRun;
    this.#onWakeChange = options.onWakeChange;
    this.#report = options.report;
  }

  wake(): SourceWake {
    const at = this.#rows.nextEphemeralExpiry();
    return at === undefined ? { active: false } : { at, active: false };
  }

  async run(): Promise<void> {
    this.#rows.purgeExpiredEphemeral();
    await this.sweep();
  }

  observes(publication: CommitChanges): boolean {
    return isRunChange(publication);
  }

  refresh(): void {
    void this.sweep().catch((error) => this.#report("Sweeping temporary logins failed", error));
  }

  close(): void {
    this.#closed = true;
  }

  /** Purges the rows of every run that is no longer live. One sweep at a time; a change meanwhile sweeps again. */
  sweep(): Promise<void> {
    if (this.#sweeping !== undefined) {
      this.#again = true;
      return this.#sweeping;
    }
    // A sweep that finds no rows finishes before its first await, so its finally runs before the promise is stored.
    // It used to be stored anyway, settled, for good: every later sweep got it back and nothing was purged
    // (MIPI-117 review). Now a finished sweep is never stored, and a finally only clears its own promise.
    let finished = false;
    let sweeping: Promise<void> | undefined;
    sweeping = (async () => {
      try {
        do {
          this.#again = false;
          const runs = this.#rows.ephemeralRuns();
          if (runs.length === 0) return;
          let removed = 0;
          // The runs each conversation's rows belong to, taken before looking for its live run: a card answered
          // while the sweeper waits writes a row for a newer run, which this sweep must leave alone.
          const byConversation = new Map<number, (number | null)[]>();
          for (const { conversationId, runFirst } of runs)
            byConversation.set(conversationId, [
              ...(byConversation.get(conversationId) ?? []),
              runFirst,
            ]);
          for (const [conversationId, seen] of byConversation) {
            if (this.#closed) return;
            const live = await this.#liveRun(conversationId);
            const ended = seen.filter((runFirst) => live === undefined || runFirst !== live);
            if (ended.length > 0) removed += this.#rows.endEphemeral(conversationId, ended);
          }
          if (removed > 0) this.#onWakeChange();
        } while (this.#again && !this.#closed);
      } finally {
        finished = true;
        if (sweeping !== undefined && this.#sweeping === sweeping) this.#sweeping = undefined;
      }
    })();
    if (!finished) this.#sweeping = sweeping;
    return sweeping;
  }
}
