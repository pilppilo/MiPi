/**
 * Seen (MIPI-157): Pi Durable adds a message to the conversation only in the commit that places it in a run, so an
 * owner's message is seen once it is an entry. Nothing is stored or sent for it.
 */
import type { TranscriptEntry } from "./session-state.ts";

/** Speakers other than the owner (`stampInput`'s callers), beside `bot:<name>`: the relay, a plug's wake, core. */
const NOT_THE_OWNER: ReadonlySet<string> = new Set(["PiDu", "plug sign-in", "system"]);
/** How another agent's message starts, for an entry stored without a stamp. */
const OTHER_AGENTS = ["<bot_message>\n", '<relay from="pidu">\n'] as const;

/** Whether the owner wrote it, on any door. Its text counts only without a stamp: the owner may quote a bot. */
export function isOwnerEntry({ role, stamp, text }: TranscriptEntry): boolean {
  if (role !== "user") return false;
  return stamp === undefined
    ? !OTHER_AGENTS.some((start) => text.startsWith(start))
    : !stamp.speaker.startsWith("bot:") && !NOT_THE_OWNER.has(stamp.speaker);
}

/** The entry that shows Seen: the owner's last message since the last context reset. */
export function seenEntry(entries: readonly TranscriptEntry[]): number | undefined {
  const last = entries.findLast((entry) => entry.role === "reset" || isOwnerEntry(entry));
  return last === undefined || last.role === "reset" ? undefined : last.id;
}
