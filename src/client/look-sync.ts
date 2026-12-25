/**
 * What the Look editor has sent and what the agent will hold once it lands (MIPI-39). The agent answers a `bot.mark`
 * with `bot.marks` a round trip later, so the editor can't judge from the saved look alone: a hue released and then
 * Reset clicked before the echo would leave the hue saved, a blur right after a release would send the same look twice,
 * and the echo of an earlier save would snap a drag in progress back. Judged here instead, against what was sent.
 */
import type { BotLook, BotMarkText } from "../protocol.ts";

export function sameText(left: BotMarkText, right: BotMarkText): boolean {
  switch (left.kind) {
    case "initial":
    case "none":
      return right.kind === left.kind;
    case "letters":
    case "emoji":
      return right.kind === left.kind && right.text === left.text;
    default: {
      const _: never = left;
      return false;
    }
  }
}

export const sameLook = (left: BotLook, right: BotLook): boolean =>
  left.shape === right.shape &&
  left.hue === right.hue &&
  left.chatColor === right.chatColor &&
  sameText(left.text, right.text);

/** Two looks the same, null being the default (no look of its own). */
const sameHeld = (left: BotLook | null, right: BotLook | null): boolean =>
  left === null || right === null ? left === right : sameLook(left, right);

export class LookSync {
  /** What the agent holds once everything sent has landed: null is the default. */
  #held: BotLook | null;
  /** Sent and not echoed yet, oldest first. */
  #pending: Array<BotLook | null> = [];

  constructor(saved: BotLook | undefined) {
    this.#held = saved ?? null;
  }

  get held(): BotLook | null {
    return this.#held;
  }

  /** Whether `look` (null: back to the default) needs sending; if so it is counted as sent. */
  send(look: BotLook | null): boolean {
    if (sameHeld(look, this.#held)) return false;
    this.#held = look;
    this.#pending.push(look);
    return true;
  }

  /**
   * The agent's latest look for the bot. `ours` when it is an echo of what this editor sent, or nothing changed;
   * `theirs` when another tab changed it, and the editor should show it. Calling it twice with the same look is the
   * same as once.
   */
  heard(saved: BotLook | undefined): "ours" | "theirs" {
    const look = saved ?? null;
    const echoed = this.#pending.findIndex((sent) => sameHeld(sent, look));
    if (echoed !== -1) {
      this.#pending.splice(0, echoed + 1);
      return "ours";
    }
    if (this.#pending.length === 0 && sameHeld(look, this.#held)) return "ours";
    this.#held = look;
    this.#pending = [];
    return "theirs";
  }
}
