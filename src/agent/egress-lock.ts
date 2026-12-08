/**
 * The egress lock (MIPI-119): which hosts a conversation holds private data from. A response a vault secret fetched
 * (a saved secret, a saved login, a login entered on a card) stays in the model's context, and a later request can
 * carry it out, in a query string or a message to another bot. So once a conversation has read one, its destination
 * hosts are recorded here, and a request that could leak it asks the owner first: `web_fetch` (any host, the same one
 * too), a secret used on another host, and the gated tools (`untrusted-gate.ts`), which refuse it outright on a relay
 * or bot turn.
 *
 * The set lasts as long as the data can be in the context: across turns and compaction (a summary is written from the
 * data too) and a handoff reset (it carries text the model wrote), until a plain reset starts a fresh context. It
 * travels with the data: a fork starts with its parent's set, a bot message carries the sender's set to the target,
 * a bot's reply carries its set back, and a history search takes on the set of every conversation it read.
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

type PrivateOriginsState = {
  /** Normalized host names, sorted. */
  hosts: string[];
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

const PAGE = 100;

/** Reads the entries written since the last look, clearing the set at a plain reset. Writes only when it moved. */
async function current(
  tx: ScanTx,
  conversationId: ConversationId,
): Promise<{ readonly doc: PrivateOriginsState; readonly hosts: readonly string[] }> {
  const doc = await tx.doc(PrivateOrigins, conversationId);
  // Stored data an older build may have written: anything but a list of strings reads as none.
  let hosts: string[] = Array.isArray(doc.hosts)
    ? doc.hosts.filter((host): host is string => typeof host === "string")
    : [];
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
      if (ResetEntry.is(entry) && entry.model === undefined) hosts = [];
      scannedTo = Number(entry.id);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  if (scannedTo !== doc.scannedTo || hosts.length !== doc.hosts.length) {
    doc.hosts = hosts;
    if (scannedTo === undefined) delete doc.scannedTo;
    else doc.scannedTo = scannedTo;
  }
  return { doc, hosts };
}

/** The hosts this conversation holds private data from, sorted; none when it holds none. */
export async function readOrigins(
  tx: ScanTx,
  conversationId: ConversationId,
): Promise<readonly string[]> {
  return [...(await current(tx, conversationId)).hosts];
}

/** Adds hosts to a conversation's set (normalized), in the caller's commit. */
export async function mergeOrigins(
  tx: ScanTx,
  conversationId: ConversationId,
  hosts: readonly string[],
): Promise<void> {
  if (hosts.length === 0) return;
  const { doc, hosts: held } = await current(tx, conversationId);
  const next = [...new Set([...held, ...hosts.map(normalHost)])].sort();
  if (next.length !== held.length) doc.hosts = next;
}

/** Records that a conversation read private data from `host` (a vault secret's response). */
export function recordOrigin(
  tx: ScanTx,
  conversationId: ConversationId,
  host: string,
): Promise<void> {
  return mergeOrigins(tx, conversationId, [host]);
}

/** Gives `target` the sets of every conversation in `sources` (a history search's matches, its own subagent). */
export async function inheritOrigins(
  tx: ScanTx,
  target: ConversationId,
  sources: Iterable<ConversationId>,
): Promise<void> {
  const hosts = new Set<string>();
  for (const source of sources) {
    if (source === target) continue;
    for (const host of await readOrigins(tx, source)) hosts.add(host);
  }
  await mergeOrigins(tx, target, [...hosts]);
}

/** How a card names the hosts a chat holds private data from. */
export function describeOrigins(hosts: readonly string[]): string {
  return hosts.length <= 3
    ? hosts.join(", ")
    : `${hosts.slice(0, 3).join(", ")} and ${hosts.length - 3} more`;
}
