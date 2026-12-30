import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
/**
 * The egress lock (MIPI-119): which hosts a conversation holds private data from. A response a vault secret fetched
 * (a saved secret, a saved login, a login entered on a card) stays in the model's context, and a later request can
 * carry it out, in a query string or a message to another bot. So once a conversation has read one, its destination
 * hosts are recorded here, and what could leak it is held back: a web address is opened only if MiPi has already seen
 * it (`permission.ts`, MIPI-202), and a secret used on another host and typing into a page ask the owner first. The gated
 * tools (`untrusted-gate.ts`) refuse any turn that isn't the owner's outright; on the owner's own, private data alone doesn't
 * make them ask (MIPI-224).
 *
 * The set lasts as long as the data can be in the context: across turns and compaction (a summary is written from the
 * data too) and a handoff reset (it carries text the model wrote), until a plain reset starts a fresh context. It
 * travels with the data: a fork starts with its parent's set, a bot message carries the sender's set to the target,
 * a bot's reply carries its set back, and a history search takes on the set of every conversation it read.
 *
 * Each host is held with where its data came from (MIPI-154): `PrivateOriginEntry`. An entry with no `sourceId` (a
 * vault secret's response, a login, anything an older build recorded) is locked to its own host. An extension may
 * record its own `sourceId` and a `shareGroup`, and later let a call into that group pass when the caller still counts
 * the source as one of the group's (`SharePolicy` in `vault-policy.ts`). Provenance is recorded when the data arrives,
 * so a source let into a group later never frees what the chat read before; a shareable read never replaces a locked
 * one on the same host: both are kept.
 *
 * Core code: it names no tool, door or extension. Tools import these functions, as they import `contextTouched`.
 */
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  type EntryId,
  type ToolRegistration,
} from "./pi/durable.ts";
import { ResetEntry } from "./pi/shared.ts";
import { normalHost } from "./settings.ts";

type ScanTx = Parameters<Parameters<Parameters<ToolRegistration["execute"]>[1]["commit"]>[0]>[0];

/** Where one piece of private data came from: its host, and for a source that says so, which source and group. */
export type PrivateOriginEntry = {
  readonly host: string;
  /** The group the data may move within (an extension's own name for it). Absent: locked to its own host. */
  readonly shareGroup?: string;
  /** The extension's own id for the source that answered (one connection of its). */
  readonly sourceId?: string;
};

/** How a caller records where data came from, beside its host. */
export type PrivateOriginSource = Omit<PrivateOriginEntry, "host">;

type PrivateOriginsState = {
  /** Normalized host names, sorted: every host in `sources`, kept for older readers. */
  hosts: string[];
  /**
   * Each host with its provenance (MIPI-154), sorted. Optional: a document an older build wrote has none, and each of
   * its hosts reads as locked.
   */
  sources?: PrivateOriginEntry[];
  /**
   * `scannedTo` as it stood when `sources` was last written. An older build (after a rollback) changes `hosts` and
   * `scannedTo` but never `sources`: when they no longer match, `sources` is stale and every host reads as locked.
   */
  sourcesAt?: number;
  /** The newest entry read for a plain reset: one after it clears the set. */
  scannedTo?: number;
};

export const PrivateOrigins = defineDoc<PrivateOriginsState>({
  kind: "app.private-origins",
  version: 1,
  scope: "conversation",
  history: "latest",
  // A fork sees its parent's history up to the fork point, which can hold the data: it starts locked, as its parent
  // is. A fork from before the data was read is locked too, which asks more often, never less.
  fork: "current",
  initial: () => ({ hosts: [] }),
  checkpointWhen: () => true,
});

const PAGE = RAW_ENTRY_BATCH;

const entryKey = (entry: PrivateOriginEntry): string =>
  JSON.stringify([entry.host, entry.shareGroup ?? null, entry.sourceId ?? null]);

const sortEntries = (entries: Iterable<PrivateOriginEntry>): PrivateOriginEntry[] => {
  const unique = new Map<string, PrivateOriginEntry>();
  for (const entry of entries) unique.set(entryKey(entry), entry);
  return [...unique.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, entry]) => entry);
};

const hostsOf = (entries: readonly PrivateOriginEntry[]): string[] =>
  [...new Set(entries.map(({ host }) => host))].sort();

/** One stored entry as read back: anything but a host string reads as nothing; an odd field reads as absent. */
function storedEntry(value: unknown): PrivateOriginEntry | undefined {
  // Stored data an older or newer build may have written: checked field by field (persisted format).
  if (value === null || typeof value !== "object") return undefined;
  const { host, shareGroup, sourceId } = value as Record<string, unknown>;
  if (typeof host !== "string") return undefined;
  return {
    host,
    // A group without the source it came from can't be checked against the caller's list: it reads as locked.
    ...(typeof shareGroup === "string" && typeof sourceId === "string" ? { shareGroup } : {}),
    ...(typeof sourceId === "string" ? { sourceId } : {}),
  };
}

/**
 * The entries a stored document holds. A host with no entry (an older build's) is held locked, and so is every host
 * when an older build wrote the document after `sources` (`sourcesAt`).
 */
function storedEntries(doc: PrivateOriginsState): PrivateOriginEntry[] {
  const hosts: string[] = Array.isArray(doc.hosts)
    ? doc.hosts.filter((host): host is string => typeof host === "string")
    : [];
  const fresh = doc.sourcesAt === doc.scannedTo;
  const sources =
    fresh && Array.isArray(doc.sources)
      ? doc.sources
          .flatMap((value) => storedEntry(value) ?? [])
          .filter(({ host }) => hosts.includes(host))
      : [];
  const covered = new Set(sources.map(({ host }) => host));
  return sortEntries([
    ...sources,
    ...hosts.filter((host) => !covered.has(host)).map((host) => ({ host })),
  ]);
}

/** Reads the entries written since the last look, clearing the set at a plain reset. Writes only when it moved. */
async function current(
  tx: ScanTx,
  conversationId: ConversationId,
): Promise<{ readonly doc: PrivateOriginsState; readonly entries: readonly PrivateOriginEntry[] }> {
  const doc = await tx.doc(PrivateOrigins, conversationId);
  let entries = storedEntries(doc);
  const before = JSON.stringify(entries);
  let scannedTo = typeof doc.scannedTo === "number" ? doc.scannedTo : undefined;
  const query =
    scannedTo === undefined
      ? { conversationId, order: "ascending" as const }
      : { conversationId, minEntryId: (scannedTo + 1) as EntryId, order: "ascending" as const };
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, PAGE, cursor);
    for (const entry of page.items) {
      // A plain reset starts a fresh context; a handoff carries text the model wrote, so it keeps the set.
      if (ResetEntry.is(entry) && entry.model === undefined) entries = [];
      scannedTo = Number(entry.id);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  if (scannedTo !== doc.scannedTo || JSON.stringify(entries) !== before) {
    if (scannedTo === undefined) delete doc.scannedTo;
    else doc.scannedTo = scannedTo;
    write(doc, entries);
  }
  return { doc, entries };
}

/** Writes the set, `hosts` and `sources` together, stamped with the scan they belong to. */
function write(doc: PrivateOriginsState, entries: readonly PrivateOriginEntry[]): void {
  doc.hosts = hostsOf(entries);
  if (entries.length === 0) {
    delete doc.sources;
    delete doc.sourcesAt;
    return;
  }
  doc.sources = entries.map((entry) => ({ ...entry }));
  if (doc.scannedTo === undefined) delete doc.sourcesAt;
  else doc.sourcesAt = doc.scannedTo;
}

/** The hosts this conversation holds private data from, sorted; none when it holds none. */
export async function readOrigins(
  tx: ScanTx,
  conversationId: ConversationId,
): Promise<readonly string[]> {
  return hostsOf((await current(tx, conversationId)).entries);
}

/** What this conversation holds private data from, with where each came from (MIPI-154). */
export async function readOriginEntries(
  tx: ScanTx,
  conversationId: ConversationId,
): Promise<readonly PrivateOriginEntry[]> {
  return [...(await current(tx, conversationId)).entries];
}

/**
 * Adds entries to a conversation's set (hosts normalized), in the caller's commit. Every entry is kept beside the ones
 * already held: a shareable one never replaces a locked one on the same host.
 */
export async function mergeOriginEntries(
  tx: ScanTx,
  conversationId: ConversationId,
  entries: readonly PrivateOriginEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  const { doc, entries: held } = await current(tx, conversationId);
  const next = sortEntries([
    ...held,
    ...entries.map((entry) => ({ ...entry, host: normalHost(entry.host) })),
  ]);
  if (JSON.stringify(next) !== JSON.stringify(held)) write(doc, next);
}

/** Adds hosts to a conversation's set (normalized), each locked to its own host, in the caller's commit. */
export function mergeOrigins(
  tx: ScanTx,
  conversationId: ConversationId,
  hosts: readonly string[],
): Promise<void> {
  return mergeOriginEntries(
    tx,
    conversationId,
    hosts.map((host) => ({ host })),
  );
}

/**
 * Records that a conversation read private data from `host`. Without `source` (a vault secret's response, a login)
 * it is locked to that host; with one, it carries the source's id and group as they stand now.
 */
export function recordOrigin(
  tx: ScanTx,
  conversationId: ConversationId,
  host: string,
  source?: PrivateOriginSource,
): Promise<void> {
  return mergeOriginEntries(tx, conversationId, [{ host, ...source }]);
}

/** Gives `target` the sets of every conversation in `sources` (a history search's matches, its own subagent). */
export async function inheritOrigins(
  tx: ScanTx,
  target: ConversationId,
  sources: Iterable<ConversationId>,
): Promise<void> {
  const entries: PrivateOriginEntry[] = [];
  for (const source of sources) {
    if (source === target) continue;
    entries.push(...(await readOriginEntries(tx, source)));
  }
  await mergeOriginEntries(tx, target, entries);
}

/**
 * What a message carries on from a conversation (a bot message or reply, MIPI-119): its hosts, and with them where
 * each came from (MIPI-154). Nothing when it holds nothing.
 */
export async function originsToCarry(
  tx: ScanTx,
  conversationId: ConversationId,
): Promise<{
  readonly privateOrigins?: readonly string[];
  readonly privateOriginSources?: readonly PrivateOriginEntry[];
}> {
  const entries = await readOriginEntries(tx, conversationId);
  return entries.length === 0
    ? {}
    : { privateOrigins: hostsOf(entries), privateOriginSources: entries };
}

/** Entries as a message carries them on (a bot message or reply): checked, since they are read back from storage. */
export function carriedEntries(
  hosts: readonly unknown[] | undefined,
  sources: readonly unknown[] | undefined,
): PrivateOriginEntry[] {
  return storedEntries({
    hosts: Array.isArray(hosts) ? (hosts as string[]) : [],
    ...(Array.isArray(sources) ? { sources: sources as PrivateOriginEntry[] } : {}),
  });
}

/** How a card names the hosts a chat holds private data from. */
export function describeOrigins(hosts: readonly string[]): string {
  return hosts.length <= 3
    ? hosts.join(", ")
    : `${hosts.slice(0, 3).join(", ")} and ${hosts.length - 3} more`;
}
