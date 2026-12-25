/**
 * What the action check blocked in a chat (MIPI-219): so the owner's yes always works, and so a bot can't try its way
 * past a block.
 *
 * Only a hash of each call is kept, with the line the owner was shown: it can't replay anything. Whether the owner has
 * answered is read from the chat itself. Their first message after the block answers it; once another turn of theirs has
 * passed, the block is over. A plain reset ends it too.
 *
 * Core code: it names no tool, door or extension.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import type { Origins } from "./origin.ts";
import { ownerText } from "./owner-words.ts";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  type EntryId,
  LiveDoc,
  type Tx,
} from "./pi/durable.ts";
import { ResetEntry } from "./pi/shared.ts";

/** One change as the check tells calls apart. */
export interface CallKey {
  /** The service it goes to: another tool of the same one is still a try at the same thing. */
  readonly service: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** `at`: the newest entry then. `run`: the first entry of the turn it was blocked in. */
type Blocked = { hash: string; service: string; line: string; at: number; run: number };

export const BlockedCalls = defineDoc<{ blocked: Blocked[] }>({
  kind: "app.blocked-calls",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ blocked: [] }),
  checkpointWhen: () => true,
});

const MAX_BLOCKED = 20;

/** JSON with every object's fields in one order, so the same call is the same however the bot wrote it down. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );

export const callHash = ({ service, tool, arguments: args }: CallKey): string =>
  btoa(String.fromCharCode(...sha256(new TextEncoder().encode(stable([service, tool, args])))));

/** The running turn, by the entry it began with. */
const turnOf = async (tx: Tx, conversationId: ConversationId): Promise<number> =>
  Number((await tx.doc(LiveDoc, conversationId)).run?.first ?? -1);

/** Remembers a blocked call and the line that says so, in the commit that blocks it. */
export async function noteBlocked(
  tx: Tx,
  conversationId: ConversationId,
  call: CallKey,
  line: string,
): Promise<void> {
  const last = await tx.scanEntries({ conversationId, order: "descending" }, 1, undefined);
  const doc = await tx.doc(BlockedCalls, conversationId);
  const hash = callHash(call);
  doc.blocked = [
    ...doc.blocked.filter((one) => one.hash !== hash),
    {
      hash,
      service: call.service,
      line,
      at: Number(last.items[0]?.id ?? 0),
      run: await turnOf(tx, conversationId),
    },
  ].slice(-MAX_BLOCKED);
}

/** What an earlier block means for a call now, as `ChatCheckInput` takes it. */
export type AfterBlock = {
  readonly retry?: "same-call" | "reworded";
  readonly held?: string;
  readonly answersHeld?: boolean;
};

/** How the owner has reacted to a block at entry `at`. */
type Since = "nothing" | "answered" | "over";

/**
 * What blocks in this chat say about `call`. In the same turn, with no word from the owner since, it is another try. In the turn of their
 * first message after it, the line goes to the check, and the very same call needs only their yes.
 */
export async function afterBlock(
  tx: Tx,
  conversationId: ConversationId,
  call: CallKey,
  { owner, origins }: { readonly owner: string; readonly origins: Origins },
): Promise<AfterBlock> {
  const { blocked } = await tx.doc(BlockedCalls, conversationId);
  const about = blocked.filter(({ service }) => service === call.service);
  if (about.length === 0) return {};
  const first = await turnOf(tx, conversationId);
  const spoken: number[] = [];
  let resetAt = -1;
  let cursor: Cursor | undefined;
  const from = Math.min(...about.map(({ at }) => at)) + 1;
  do {
    const page = await tx.scanEntries(
      { conversationId, minEntryId: from as EntryId, order: "ascending" },
      RAW_ENTRY_BATCH,
      cursor,
    );
    for (const entry of page.items) {
      if (ResetEntry.is(entry) && entry.model === undefined) resetAt = Number(entry.id);
      else if (ownerText(entry, owner, origins) !== undefined) spoken.push(Number(entry.id));
    }
    cursor = page.next;
  } while (cursor !== undefined);
  const since = ({ at, run }: Blocked): Since => {
    if (resetAt > at) return "over";
    const after = spoken.filter((id) => id > at);
    // A later turn that isn't the owner's, such as a reminder's, starts afresh: nothing stays blocked for good.
    if (after.length === 0) return run === first ? "nothing" : "over";
    return after.every((id) => id >= first) ? "answered" : "over";
  };
  const live = about.map((one) => ({ ...one, since: since(one) }));
  const hash = callHash(call);
  const same = live.find((one) => one.hash === hash);
  if (same?.since === "answered") return { held: same.line, answersHeld: true };
  if (same?.since === "nothing") return { retry: "same-call" };
  const answered = live.filter((one) => one.since === "answered");
  if (answered.length > 0) return { held: answered.map(({ line }) => line).join("\n") };
  return live.some((one) => one.since === "nothing") ? { retry: "reworded" } : {};
}
