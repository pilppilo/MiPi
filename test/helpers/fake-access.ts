/** The computers' runtime as the tools see it, over a fake PC: a stand-in for `runtimeAccess`. */
import { MAX_ROOTS } from "../../src/extensions/optional/computers/admin.ts";
import type { AuditEvent, AuditOutcome } from "../../src/extensions/optional/computers/audit.ts";
import type { Requester } from "../../src/extensions/optional/computers/files.ts";
import { ComputerOffline } from "../../src/extensions/optional/computers/relay.ts";
import type {
  AddedRoot,
  ComputerRecord,
  SessionGrant,
} from "../../src/extensions/optional/computers/store.ts";
import type { ComputerAccess } from "../../src/extensions/optional/computers/tools.ts";
import type { FakePc } from "./fake-pc.ts";

/** The activity list as the tools write it, in order: row ids count from 1. */
export class FakeAudit {
  readonly rows: AuditEvent[] = [];

  record(event: AuditEvent): number {
    return this.rows.push(event);
  }

  settle(id: number, outcome: AuditOutcome): void {
    this.rows[id - 1] = { ...this.rows[id - 1]!, outcome };
  }

  /** Each row as `kind outcome summary`. */
  lines(): string[] {
    return this.rows.map(({ kind, outcome, summary }) => `${kind} ${outcome} ${summary}`);
  }
}

export class FakeAccess extends FakeAudit implements ComputerAccess {
  on = true;
  offline = false;
  readonly pc: FakePc;
  readonly records: ComputerRecord[];
  readonly revoked = new Set<string>();
  /** The owner's time-limited yes, per chat and PC. */
  readonly grants = new Map<string, SessionGrant>();
  sessions = 0;

  constructor(pc: FakePc, records: ComputerRecord[]) {
    super();
    this.pc = pc;
    this.records = records;
  }

  enabled(): boolean {
    return this.on;
  }

  computers(): readonly ComputerRecord[] {
    return this.records;
  }

  online(): unknown {
    return this.offline ? undefined : { connectedAt: 0 };
  }

  paired(id: string): boolean {
    return !this.revoked.has(id);
  }

  addRoot(id: string, root: string): AddedRoot {
    const index = this.records.findIndex((record) => record.id === id);
    const record = this.records[index];
    if (record === undefined) return "gone";
    if (record.roots.includes(root)) return "present";
    if (record.roots.length >= MAX_ROOTS) return "full";
    this.records[index] = { ...record, roots: [...record.roots, root] };
    return "added";
  }

  sessionGrant(conversationId: number, computer: string, now: number): SessionGrant | undefined {
    const grant = this.grants.get(`${conversationId} ${computer}`);
    return grant !== undefined && grant.expiresAt > now ? grant : undefined;
  }

  putSessionGrant(grant: SessionGrant): void {
    this.grants.set(`${grant.conversationId} ${grant.computer}`, grant);
  }

  async withSession<T>(_id: string, work: (session: Requester) => Promise<T>): Promise<T> {
    if (this.offline) throw new ComputerOffline("The computer is offline");
    this.sessions++;
    return work(this.pc);
  }
}
