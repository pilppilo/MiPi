/**
 * Bot personalities (MIPI-147): the presets and the owner's style note, shared by core, the wire contract and the web
 * client. A personality shapes how a bot sounds, never what it may do: core renders it after its own rules
 * (`src/agent/personality.ts`). No Pi imports and no DOM: `src/protocol.ts` re-exports it for the client.
 */
import { INVISIBLE_CLASS } from "./fence.ts";

export const PERSONALITY_PRESETS = ["default", "warm", "playful", "formal"] as const;
export type PersonalityPreset = (typeof PERSONALITY_PRESETS)[number];

/** The longest style note, in code points. */
export const MAX_PERSONALITY_NOTE_CHARACTERS = 500;

/** A type, not an interface, so it fits a stored document's JSON shape. */
export type BotPersonality = {
  readonly preset: PersonalityPreset;
  readonly note?: string;
};

/** The presets in picker order, with what the owner sees. */
export const PERSONALITY_PRESET_INFO: readonly {
  readonly id: PersonalityPreset;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    id: "default",
    label: "Sharp & casual",
    description: "Direct and relaxed, like a capable colleague",
  },
  { id: "warm", label: "Warm", description: "Friendly and encouraging, still to the point" },
  { id: "playful", label: "Playful", description: "Light and witty, with some humor" },
  { id: "formal", label: "Formal", description: "Polite and professional, no slang" },
];

const PRESET_SET: ReadonlySet<string> = new Set(PERSONALITY_PRESETS);

export const isPersonalityPreset = (value: unknown): value is PersonalityPreset =>
  typeof value === "string" && PRESET_SET.has(value);

/** Invisible characters, except the line breaks a note keeps. */
const INVISIBLE = new RegExp(`(?!\\n)[${INVISIBLE_CLASS}]`, "gu");

/**
 * A style note as it is stored: line breaks made `\n`, tabs made spaces, invisible characters dropped, trimmed.
 * `undefined` when nothing is left.
 */
export function normalizePersonalityNote(raw: string): string | undefined {
  const note = raw.replace(/\r\n?/gu, "\n").replace(/\t/gu, " ").replace(INVISIBLE, "").trim();
  return note.length === 0 ? undefined : note;
}

/** The core default: no personality stored, or the default preset with no note. */
export function isDefaultPersonality(personality: BotPersonality | undefined): boolean {
  return (
    personality === undefined ||
    (personality.preset === "default" && personality.note === undefined)
  );
}
