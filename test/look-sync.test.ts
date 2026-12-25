import { describe, expect, it } from "vitest";
import { LookSync } from "../src/client/look-sync.ts";
import type { BotLook } from "../src/protocol.ts";

const look = (hue: number): BotLook => ({ shape: "squircle", hue, text: { kind: "initial" } });

describe("what the Look editor sent and what the agent will hold (PR #97 review)", () => {
  it("sends Reset after a hue released on a bot with no look, before the hue's echo", () => {
    const sync = new LookSync(undefined);
    expect(sync.send(look(120))).toBe(true);
    // The echo hasn't come: the agent will still hold the hue, so Reset must be sent.
    expect(sync.send(null)).toBe(true);
    expect(sync.heard(look(120))).toBe("ours");
    expect(sync.heard(undefined)).toBe("ours");
    expect(sync.held).toBeNull();
  });

  it("never sends the same look twice: a blur right after the release sends nothing", () => {
    const sync = new LookSync(look(10));
    expect(sync.send(look(200))).toBe(true);
    expect(sync.send(look(200))).toBe(false);
    expect(sync.send(null)).toBe(true);
    expect(sync.send(null)).toBe(false);
  });

  it("takes an earlier save's echo as its own, so a drag in progress isn't snapped back", () => {
    const sync = new LookSync(undefined);
    sync.send(look(28));
    // The owner is dragging the slider when the swatch's echo comes back: nothing to show.
    expect(sync.heard(look(28))).toBe("ours");
    // Another bot's change brings the same look again: still nothing.
    expect(sync.heard(look(28))).toBe("ours");
  });

  it("shows what another tab saved, and judges later sends against it", () => {
    const sync = new LookSync(look(10));
    expect(sync.heard(look(300))).toBe("theirs");
    expect(sync.held).toEqual(look(300));
    expect(sync.send(look(300))).toBe(false);
    expect(sync.heard(undefined)).toBe("theirs");
    expect(sync.send(null)).toBe(false);
  });

  it("sends a chat color change alone, and hears one from another tab (MIPI-226)", () => {
    const mipis: BotLook = { ...look(10), chatColor: "mipi" };
    const sync = new LookSync(look(10));
    expect(sync.send(mipis)).toBe(true);
    expect(sync.send(mipis)).toBe(false);
    expect(sync.heard(mipis)).toBe("ours");
    expect(sync.heard(look(10))).toBe("theirs");
    expect(sync.send(look(10))).toBe(false);
  });
});
