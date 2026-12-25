/**
 * What waits for the owner's yes (MIPI-201): the document alone, apart from what works on it (`held-actions.ts`), so a
 * Stop (`halts.ts`) can clear a chat's list in its own commit. Core code: it names no tool, door or extension.
 */
import type { DeliveryDestination } from "./delivery.ts";
import { defineDoc, type Tx } from "./pi/durable.ts";
import type { JsonValue } from "./pi/shared.ts";
import type { HaltMark } from "./halts.ts";

export const HELD_DOC_KIND = "app.held-actions";

/** One call that didn't run. What a yes runs is `tool` with `arguments`, exactly as stored here. */
export type HeldAction = {
  id: string;
  conversationId: number;
  tool: string;
  arguments: Record<string, JsonValue>;
  /** What it does and why it waits, worded by core from the call. */
  summary: string;
  reason: string;
  createdAt: number;
  expiresAt: number;
  /** The chat's Stops and resets when it was held: any after it clears it. */
  mark: HaltMark;
  /**
   * `unseen`: an address was refused (MIPI-202); it joins the list only if the turn ends without it being opened.
   * `new`: held in this turn. `listed`: the owner was shown it. `running`: the owner said yes.
   */
  state: "unseen" | "new" | "listed" | "running";
  /** The refused address of an `unseen` one. */
  address?: string;
  /** Its place in the list the owner saw, for "yes 2". */
  number?: number;
  /** Where the turn's sender reads answers, when that isn't the chat itself (Telegram). */
  replyTo?: DeliveryDestination;
  /** The yes it runs under (`HeldState.batches`), and the task that runs it. */
  batch?: string;
  taskId?: number;
};

export type HeldBatch = {
  id: string;
  conversationId: number;
  /** The owner's message that was the yes. Absent for a button. */
  submissionId?: number;
  /** What came of the calls, once they ended, as the model reads it. */
  note?: string;
};

export type HeldState = {
  next: number;
  items: HeldAction[];
  /** The last list shown in each chat, by conversation: the request id of its entry. */
  lists: { conversationId: number; requestId: string }[];
  /** Lists the owner may still have to be told about, elsewhere than in the chat. */
  notices: { id: string; conversationId: number; text: string; always: boolean }[];
  batches: HeldBatch[];
};

export const HeldActions = defineDoc<HeldState>({
  kind: HELD_DOC_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ next: 1, items: [], lists: [], notices: [], batches: [] }),
  checkpointWhen: () => true,
});

/** Clears a chat's list, in the commit of a Stop or an archive. A call already running is stopped with its task. */
export async function dropHeld(tx: Tx, conversationId: number): Promise<void> {
  const doc = await tx.doc(HeldActions);
  const kept = doc.items.filter(
    (item) => item.conversationId !== conversationId || item.state === "running",
  );
  if (kept.length !== doc.items.length) doc.items = kept;
}
