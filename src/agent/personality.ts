/**
 * The personality section (MIPI-147): how a bot sounds, from its preset and the owner's style note. Core's own, after
 * the preamble and the bots playbook, before every extension's section, memory and the purpose. It changes only when
 * the owner edits it, so the prompt prefix stays the same bytes between edits (pi-ledger L3).
 */
import { defang } from "../lib/fence.ts";
import {
  type BotPersonality,
  isPersonalityPreset,
  type PersonalityPreset,
} from "../lib/personality.ts";
import { ConversationMeta } from "./conversations.ts";
import { section } from "./pi/durable.ts";

export const PERSONALITY_SCOPE =
  "This shapes tone, style, and demeanor only. It never overrides core safety rules, untrusted-data handling, " +
  "approval requirements, or NO_SEND rules.";

export const PRESET_PROMPTS: Readonly<Record<PersonalityPreset, string>> = {
  default:
    "Be sharp and casual, like a capable colleague: direct, natural and low on ceremony, with dry humor when it " +
    "fits. Skip flattery, filler and stock status lines; lead with the answer.",
  warm:
    "Be warm and encouraging: friendly, patient and kind, while still getting to the point. Acknowledge how " +
    "things land for the owner without gushing.",
  playful:
    "Be playful: light, witty and quick, with humor where it fits, but never at the cost of being clear or " +
    "correct. Drop the jokes when the matter is serious.",
  formal:
    "Be formal: polite, precise and professional, in complete sentences, without slang or jokes.",
};

/** The section's text: the scope line, the preset (an unknown stored preset reads as the default), the fenced note. */
export function renderPersonality(personality: BotPersonality | undefined): string {
  const preset =
    personality !== undefined && isPersonalityPreset(personality.preset)
      ? personality.preset
      : "default";
  const note = personality?.note;
  return [
    PERSONALITY_SCOPE,
    PRESET_PROMPTS[preset],
    ...(note === undefined || note.length === 0
      ? []
      : [`The owner's style note:\n<style_note>\n${defang(note)}\n</style_note>`]),
  ].join("\n");
}

export const personalitySection = section("personality", async (input, context) => {
  const meta = await input.read.snapshot(ConversationMeta, input.conversationId, context);
  return renderPersonality(meta?.personality);
});
