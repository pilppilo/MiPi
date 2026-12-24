/**
 * The owner's own words in a chat, for the action check (MIPI-200, `action-check.ts`): what the owner sent for the
 * running turn, and a few of their messages before it.
 *
 * An entry has no link to the input it was placed for (pi-ledger L8), so a message is told by the stamp MiPi put on it.
 * By an exact match only: a user entry whose stamp names the owner, as the web and Telegram doors write it. Everything
 * else a chat holds as a user message is left out without being named here: the relay, another bot, a reminder, MiPi's own
 * notes, and anything without a stamp. Text the owner pasted counts as theirs.
 */
import { parseStamp, userInputText } from "../protocol.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import type { Origins } from "./origin.ts";
import {
  type ConversationId,
  type Cursor,
  type EntryRecord,
  LiveDoc,
  type Tx,
  UserEntry,
} from "./pi/durable.ts";
import { ResetEntry } from "./pi/shared.ts";

/** The owner's messages, oldest first in each. */
export interface OwnerWords {
  /** This turn's, whole. None when the turn isn't the owner's. */
  readonly now: readonly string[];
  /** Before this turn, since the chat's last plain reset. */
  readonly earlier: readonly string[];
}

export const NO_WORDS: OwnerWords = { now: [], earlier: [] };

/** The most messages from before the running turn. */
export const MAX_EARLIER_MESSAGES = 10;
/** Characters in all. This turn's messages are never cut: the earlier ones get what is left. */
export const MAX_OWNER_CHARACTERS = 16_000;
/** Entries read back at most. A chat with fewer owner messages than that gives fewer: the check then holds more. */
export const MAX_ENTRIES_READ = 600;

/** What the owner wrote in this entry, or undefined when it isn't the owner's message. */
export function ownerText(
  entry: EntryRecord,
  owner: string,
  origins: Pick<Origins, "isExternalTranscript">,
): string | undefined {
  if (!UserEntry.is(entry)) return undefined;
  const [message, ...more] = entry.model ?? [];
  if (message?.role !== "user" || more.length > 0) return undefined;
  const content = userInputText(message.content);
  const { text, stamp } = parseStamp(content);
  if (stamp?.speaker !== owner) return undefined;
  // An owner named like a door's speaker (`MIPI_OWNER`) must not turn that door's messages into the owner's.
  if (origins.isExternalTranscript(content)) return undefined;
  return text.trim() === "" ? undefined : text;
}

/**
 * The owner's words for the running turn. None at all unless the owner sent one of the turn's inputs: on a relay or bot
 * turn their earlier messages say nothing about what that sender wants.
 */
export async function ownerWords(
  tx: Tx,
  conversationId: ConversationId,
  { owner, origins }: { readonly owner: string; readonly origins: Origins },
): Promise<OwnerWords> {
  const inputs = await origins.runInputs(tx, conversationId);
  if (!inputs.some(({ authority }) => authority === "owner")) return NO_WORDS;
  const first = (await tx.doc(LiveDoc, conversationId)).run?.first;
  if (first === undefined) return NO_WORDS;

  const now: string[] = [];
  const earlier: string[] = [];
  let left = MAX_OWNER_CHARACTERS;
  let read = 0;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      { conversationId, order: "descending" },
      RAW_ENTRY_BATCH,
      cursor,
    );
    for (const entry of page.items) {
      // A plain reset starts a fresh context. One with a handoff goes on with what was said.
      if (ResetEntry.is(entry) && entry.model === undefined) return { now, earlier };
      const text = ownerText(entry, owner, origins);
      if (text === undefined) continue;
      if (Number(entry.id) >= Number(first)) {
        now.unshift(text);
        left -= text.length;
        continue;
      }
      if (text.length > left || earlier.length >= MAX_EARLIER_MESSAGES) return { now, earlier };
      earlier.unshift(text);
      left -= text.length;
    }
    read += page.items.length;
    cursor = page.next;
  } while (cursor !== undefined && read < MAX_ENTRIES_READ);
  return { now, earlier };
}
