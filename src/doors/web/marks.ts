/**
 * Bots' looks in the web door (MIPI-39): reading them for a socket and changing one at the owner's word. How the web
 * draws a bot is the web door's alone, so it lives here and in the door's own document (`state.ts`), never in core or
 * on the conversation summary. The composition root sends the marks and advertises `bot.marks`.
 */
import { BACKGROUND_CONTEXT } from "../../agent/pi/context.ts";
import type { ConversationId, Harness, Tx } from "../../agent/pi/durable.ts";
import { ConversationMeta } from "../../agent/conversations.ts";
import { archivedRefusal } from "../../agent/archive.ts";
import {
  BOT_AVATARS_CAPABILITY,
  BOT_MARKS_CAPABILITY,
  type BotLook,
  type BotMark,
  parseBotLook,
} from "../../protocol.ts";
import { type StoredLook, WebMarks } from "./state.ts";

/** What the web door adds to the session's capabilities. */
export const WEB_DOOR_CAPABILITIES: readonly string[] = [
  BOT_MARKS_CAPABILITY,
  BOT_AVATARS_CAPABILITY,
];

export const NOT_A_BOT_MARK = "Only a bot has a look of its own: a cobot or a chat has none.";

/**
 * Every bot's look, by conversation id. An entry that doesn't read as a look (a newer build's shape, after a rollback)
 * is left out, so that bot shows the default rather than breaking the list.
 */
export async function readBotMarks(harness: Harness): Promise<readonly BotMark[]> {
  const state = await harness.snapshot(WebMarks, BACKGROUND_CONTEXT);
  return Object.entries(state?.marks ?? {})
    .flatMap(([id, look]): BotMark[] => {
      const conversationId = Number(id);
      if (!Number.isSafeInteger(conversationId) || conversationId < 1) return [];
      try {
        return [{ conversationId, look: parseBotLook(look) }];
      } catch {
        return [];
      }
    })
    .sort((left, right) => left.conversationId - right.conversationId);
}

/**
 * Sets a bot's look, or with null drops it back to the default. Only a live main bot or purpose bot: a cobot, a chat
 * from before bots, a subagent or an archived bot is refused with why. False when nothing changed (a reset of a bot
 * with no look), so nothing is written and no tab needs telling.
 */
export async function setBotMark(
  tx: Tx,
  id: ConversationId,
  look: BotLook | null,
): Promise<boolean> {
  const meta = await tx.doc(ConversationMeta, id);
  if (meta.kind !== "main" && meta.kind !== "bot") throw new Error(NOT_A_BOT_MARK);
  const archived = await archivedRefusal(tx, id);
  if (archived !== undefined) throw new Error(archived);
  const state = await tx.doc(WebMarks);
  // Read, not assigned: a draft left alone writes nothing.
  if (look === null && state.marks[String(id)] === undefined) return false;
  const { [String(id)]: _dropped, ...kept } = state.marks;
  // Assigned, not changed in place: a value assigned to a draft is copied.
  state.marks = look === null ? kept : { ...kept, [String(id)]: storedLook(look) };
  return true;
}

const storedLook = ({ shape, hue, text, chatColor }: BotLook): StoredLook => ({
  shape,
  hue,
  text:
    text.kind === "letters" || text.kind === "emoji"
      ? { kind: text.kind, text: text.text }
      : { kind: text.kind },
  ...(chatColor === undefined ? {} : { chatColor }),
});
