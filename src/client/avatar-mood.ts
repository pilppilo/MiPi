/** Which mood a bot's face shows (MIPI-225): one place decides, from what the web app already knows. */
import type { BotActivity } from "./session/bots-list.ts";

export type AvatarMood =
  | "needs-you"
  | "thinking"
  | "working"
  | "listening"
  | "done"
  | "asleep"
  | "idle";

export interface MoodFacts {
  /** An approval waits in the bot's chat, or in a cobot's under it. */
  readonly approval?: boolean;
  readonly activity?: BotActivity | undefined;
  /** The open chat only: a run has begun and nothing of its reply has arrived (`chatDoing`). */
  readonly thinking?: boolean;
  /** The open chat only: the owner is typing. */
  readonly typing?: boolean;
  readonly unread?: boolean;
  /** MiPi is paused. A spend cap or a provider's limit isn't sleep: the owner's messages still go through. */
  readonly paused?: boolean;
  readonly archived?: boolean;
}

/** The first that applies, in this order. A preview passes nothing, and is idle. */
export function resolveAvatarMood(facts: MoodFacts): AvatarMood {
  if (facts.approval === true) return "needs-you";
  if (facts.thinking === true || facts.activity === "waiting") return "thinking";
  if (facts.activity === "running") return "working";
  if (facts.typing === true) return "listening";
  if (facts.unread === true) return "done";
  if (facts.paused === true || facts.archived === true) return "asleep";
  return "idle";
}
