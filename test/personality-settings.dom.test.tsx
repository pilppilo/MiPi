/**
 * Bot Settings' Personality rows (MIPI-147): the preset menu saves at once and keeps the note; the style note has its
 * own Save and Clear; nothing shows without the agent's capability (the header passes no `personality`).
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationDetails } from "../src/client/ConversationDetails.tsx";
import type { ConversationSnapshot } from "../src/client/session/session-state.ts";
import type { BotPersonality } from "../src/protocol.ts";
import { choicesOf, choiceTrigger, cleanup, click, mount, pickChoice } from "./helpers/dom.tsx";
import { modelOptionsFixture as options } from "./helpers/model-options.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const conversation: ConversationSnapshot = {
  id: 6,
  entries: [],
  earlier: false,
  gaps: [],
  live: null,
  tools: [],
  compactions: [],
  queued: [],
  typing: [],
  agent: { model: { provider: "opencode-go", modelId: "deepseek" } },
};

const panel = (
  personality: { readonly value: BotPersonality | undefined } | undefined,
  onConfigure = vi.fn(async () => ({ ok: true as const })),
) => {
  const mounted = mount(
    <ConversationDetails
      conversation={conversation}
      profile="default"
      fixedProfile={false}
      options={options}
      configurable
      disabled={false}
      onConfigure={onConfigure}
      {...(personality === undefined ? {} : { personality })}
    />,
  );
  return { ...mounted, onConfigure };
};

const noteBox = () => document.querySelector<HTMLTextAreaElement>("#personality-note")!;
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".bot-personality button")].find(
    (node) => node.textContent === label,
  )!;
const typeNote = (text: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      noteBox(),
      text,
    );
    noteBox().dispatchEvent(new Event("input", { bubbles: true }));
  });
const settle = () => act(async () => {});

describe("a bot's personality settings", () => {
  it("shows nothing without the capability", () => {
    panel(undefined);
    expect(document.querySelector(".bot-personality")).toBeNull();
  });

  it("offers the four presets and saves a pick at once, keeping the note", async () => {
    const { onConfigure } = panel({ value: { preset: "default", note: "Short." } });
    expect(choicesOf(choiceTrigger("Personality"))).toEqual([
      "✓ Sharp & casual · Direct and relaxed, like a capable colleague",
      "Warm · Friendly and encouraging, still to the point",
      "Playful · Light and witty, with some humor",
      "Formal · Polite and professional, no slang",
    ]);
    pickChoice(choiceTrigger("Personality"), "Warm");
    await settle();
    expect(onConfigure).toHaveBeenLastCalledWith({
      personality: { preset: "warm", note: "Short." },
    });
    expect(noteBox().value).toBe("Short.");
  });

  it("saves and clears the style note", async () => {
    const { onConfigure } = panel({ value: { preset: "formal" } });
    expect(button("Save").disabled).toBe(true);
    typeNote("  No exclamation marks.​ ");
    click(button("Save"));
    await settle();
    expect(onConfigure).toHaveBeenLastCalledWith({
      personality: { preset: "formal", note: "No exclamation marks." },
    });
    expect(document.querySelector('.bot-personality [role="status"]')?.textContent).toBe("Saved.");
  });

  it("clears a saved note back to the preset alone, and refuses a note that is too long", async () => {
    const { onConfigure } = panel({ value: { preset: "playful", note: "Puns welcome." } });
    click(button("Clear"));
    await settle();
    expect(onConfigure).toHaveBeenLastCalledWith({ personality: { preset: "playful" } });
    typeNote("x".repeat(501));
    click(button("Save"));
    await settle();
    expect(document.querySelector('.bot-personality [role="alert"]')?.textContent).toMatch(/500/u);
    expect(onConfigure).toHaveBeenCalledTimes(1);
  });

  it("shows the agent's refusal", async () => {
    panel(
      { value: undefined },
      vi.fn(async () => ({ ok: false as const, message: "Only MiPi and purpose bots" })),
    );
    pickChoice(choiceTrigger("Personality"), "Formal");
    await settle();
    expect(document.querySelector('.bot-personality [role="alert"]')?.textContent).toBe(
      "Only MiPi and purpose bots",
    );
  });
});
