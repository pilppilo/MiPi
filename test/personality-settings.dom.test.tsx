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

type Result = { readonly ok: true } | { readonly ok: false; readonly message: string };

const details = (
  personality: { readonly value: BotPersonality | undefined } | undefined,
  onConfigure: () => Promise<Result>,
) => (
  <ConversationDetails
    conversation={conversation}
    profile="default"
    fixedProfile={false}
    options={options}
    configurable
    disabled={false}
    onConfigure={onConfigure}
    {...(personality === undefined ? {} : { personality })}
  />
);

const panel = (
  personality: { readonly value: BotPersonality | undefined } | undefined,
  onConfigure = vi.fn(async (): Promise<Result> => ({ ok: true })),
) => {
  const mounted = mount(details(personality, onConfigure));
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

  it("keeps an unsaved note draft when a preset is picked (MIPI-147 review)", async () => {
    const { onConfigure, rerender } = panel({ value: { preset: "default", note: "Short." } });
    typeNote("Short. And dry.");
    pickChoice(choiceTrigger("Personality"), "Warm");
    await settle();
    expect(onConfigure).toHaveBeenLastCalledWith({
      personality: { preset: "warm", note: "Short." },
    });
    // The snapshot comes back with the new preset and the same saved note: the draft stays.
    rerender(details({ value: { preset: "warm", note: "Short." } }, onConfigure));
    expect(noteBox().value).toBe("Short. And dry.");
    expect(button("Save").disabled).toBe(false);
  });

  it("keeps the saved note in the box when clearing it fails (MIPI-147 review)", async () => {
    const { onConfigure } = panel(
      { value: { preset: "playful", note: "Puns welcome." } },
      vi.fn(async (): Promise<Result> => ({ ok: false, message: "Offline" })),
    );
    click(button("Clear"));
    await settle();
    expect(onConfigure).toHaveBeenCalledTimes(1);
    expect(noteBox().value).toBe("Puns welcome.");
    expect(button("Save").disabled).toBe(true);
    expect(document.querySelector('.bot-personality [role="alert"]')?.textContent).toBe("Offline");
  });

  it("drops an unsaved draft and its error on Clear, and clears the error while typing (MIPI-147 review)", async () => {
    const { onConfigure } = panel({ value: { preset: "formal" } });
    const alert = () => document.querySelector('.bot-personality [role="alert"]');
    typeNote("x".repeat(501));
    click(button("Save"));
    await settle();
    expect(alert()).not.toBeNull();
    typeNote("x".repeat(500));
    expect(alert()).toBeNull();
    typeNote("x".repeat(501));
    click(button("Save"));
    await settle();
    expect(alert()).not.toBeNull();
    click(button("Clear"));
    await settle();
    expect(noteBox().value).toBe("");
    expect(alert()).toBeNull();
    expect(onConfigure).not.toHaveBeenCalled();
  });

  it("counts the note as the agent does, after normalizing (MIPI-147 review)", async () => {
    const { onConfigure } = panel({ value: { preset: "formal" } });
    typeNote(`${"x".repeat(500)}\n\u200b`);
    click(button("Save"));
    await settle();
    expect(document.querySelector('.bot-personality [role="alert"]')).toBeNull();
    expect(onConfigure).toHaveBeenLastCalledWith({
      personality: { preset: "formal", note: "x".repeat(500) },
    });
  });

  it("shows the note as it was kept when it normalizes to the saved one (MIPI-147 review)", async () => {
    panel({ value: { preset: "formal", note: "Short." } });
    typeNote("  Short.  ");
    click(button("Save"));
    await settle();
    expect(noteBox().value).toBe("Short.");
    expect(button("Save").disabled).toBe(true);
    expect(document.querySelector('.bot-personality [role="status"]')?.textContent).toBe("Saved.");
  });
});
