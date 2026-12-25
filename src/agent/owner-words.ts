/**
 * The owner's own words in a chat, for the action check (MIPI-200, `action-check.ts`): what the owner sent for the
 * running turn, and a few of their messages before it.
 *
 * An entry has no link to the input it was placed for (pi-ledger L8), so a message is told by the stamp MiPi put on it.
 * By an exact match only: a user entry whose stamp names the owner, as the web and Telegram doors write it. Everything
 * else a chat holds as a user message is left out without being named here: the relay, another bot, MiPi's own notes, and
 * anything without a stamp. Text the owner pasted counts as theirs.
 *
 * Two more turns carry the owner's words (MIPI-219):
 *
 * - A reminder's: its instruction is what the owner asked to have done each time. It counts for its own turn only, marked
 *   as a standing request.
 * - Another bot's: work handed over takes along the words it was handed over for, and so does the answer to it
 *   (`carryWords`). The message itself, which a bot wrote, never counts. Work from a relay turn takes none along, since
 *   that turn has none.
 */
import { parseScheduledInstruction, parseStamp, userInputText } from "../protocol.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import type { Origins } from "./origin.ts";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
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

/** A reminder's instruction as the check reads it, or undefined when the entry isn't a reminder's input. */
function reminderText(entry: EntryRecord): string | undefined {
  if (!UserEntry.is(entry)) return undefined;
  const [message, ...more] = entry.model ?? [];
  if (message?.role !== "user" || more.length > 0) return undefined;
  // As in `seen-addresses.ts`: a reminder's input has no stamp, and every other sender's has one.
  const { text, stamp } = parseStamp(userInputText(message.content));
  const instruction = stamp === undefined ? parseScheduledInstruction(text)?.trim() : undefined;
  return instruction === undefined || instruction === ""
    ? undefined
    : `${STANDING_REQUEST} ${instruction}`;
}

/** What stands before a reminder's instruction. */
export const STANDING_REQUEST =
  "[A reminder the owner set up. It is due now, so what it says is asked for now.]";

/** Inputs whose words are kept: far more than one run ever answers. */
const MAX_CARRIED_INPUTS = 50;

type CarriedWordsState = {
  inputs: { submissionId: number; now: string[]; earlier: string[] }[];
};

/** The owner's words that came with other bots' messages, by the input each message became. */
export const CarriedWords = defineDoc<CarriedWordsState>({
  kind: "app.carried-words",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ inputs: [] }),
  checkpointWhen: () => true,
});

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];

/** Keeps the words a bot's message brought along, in the commit that admits it. Read back from storage, so checked. */
export async function carryWords(
  tx: Tx,
  conversationId: ConversationId,
  submissionId: number,
  words: Partial<Record<keyof OwnerWords, unknown>> | undefined,
): Promise<void> {
  const now = strings(words?.now);
  if (now.length === 0) return;
  const doc = await tx.doc(CarriedWords, conversationId);
  doc.inputs = [
    ...doc.inputs.filter((one) => one.submissionId !== submissionId),
    { submissionId, now, earlier: strings(words?.earlier) },
  ].slice(-MAX_CARRIED_INPUTS);
}

/** Every text once, in order. */
const joined = (lists: readonly (readonly string[])[]): string[] => [...new Set(lists.flat())];

/** The words these inputs brought along, for the turn they start and for the answer to them. */
export async function carriedWords(
  tx: Tx,
  conversationId: ConversationId,
  submissionIds: readonly number[],
): Promise<OwnerWords> {
  const held = (await tx.doc(CarriedWords, conversationId)).inputs.filter((one) =>
    submissionIds.includes(one.submissionId),
  );
  return {
    now: joined(held.map(({ now }) => now)),
    earlier: joined(held.map(({ earlier }) => earlier)),
  };
}

/** `words` as a field of a message to another bot: none at all when the turn has none. */
export const wordsToCarry = (words: OwnerWords): { readonly ownerWords?: OwnerWords } =>
  words.now.length === 0
    ? {}
    : { ownerWords: { now: [...words.now], earlier: [...words.earlier] } };

/**
 * The owner's words for the running turn. The chat's own are read only when the owner, or a reminder they set up, sent
 * one of the turn's inputs: on a relay or bot turn their earlier messages say nothing about what that sender wants.
 */
export async function ownerWords(
  tx: Tx,
  conversationId: ConversationId,
  { owner, origins }: { readonly owner: string; readonly origins: Origins },
): Promise<OwnerWords> {
  const inputs = await origins.runInputs(tx, conversationId);
  const carried = await carriedWords(
    tx,
    conversationId,
    inputs.map(({ submissionId }) => submissionId),
  );
  const automated = inputs.some(({ authority }) => authority === "owner-automated");
  if (!automated && !inputs.some(({ authority }) => authority === "owner")) return carried;
  const own = await chatWords(tx, conversationId, { owner, origins, automated });
  return {
    now: joined([carried.now, own.now]),
    earlier: joined([carried.earlier, own.earlier]),
  };
}

/** The owner's words in the chat's own entries. */
async function chatWords(
  tx: Tx,
  conversationId: ConversationId,
  {
    owner,
    origins,
    automated,
  }: { readonly owner: string; readonly origins: Origins; readonly automated: boolean },
): Promise<OwnerWords> {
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
      const running = Number(entry.id) >= Number(first);
      const text =
        ownerText(entry, owner, origins) ??
        (running && automated ? reminderText(entry) : undefined);
      if (text === undefined) continue;
      if (running) {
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
