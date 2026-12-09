import { describe, expect, it } from "vitest";
import { escapeTarget, sendsMessage } from "../src/client/keys.ts";

const key = (name: string, more: object = {}) => ({
  key: name,
  isComposing: false,
  keyCode: 0,
  shiftKey: false,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  defaultPrevented: false,
  repeat: false,
  ...more,
});

describe("sending with the keyboard (MIPI-108)", () => {
  it("sends on Enter on a desktop, and adds a line on a touch keyboard", () => {
    expect(sendsMessage(key("Enter"), false)).toBe(true);
    expect(sendsMessage(key("Enter"), true)).toBe(false);
    expect(sendsMessage(key("a"), false)).toBe(false);
  });

  it("adds a line on Shift+Enter, and sends on Ctrl or Cmd+Enter everywhere", () => {
    for (const touch of [true, false]) {
      expect(sendsMessage(key("Enter", { shiftKey: true }), touch)).toBe(false);
      expect(sendsMessage(key("Enter", { ctrlKey: true }), touch)).toBe(true);
      expect(sendsMessage(key("Enter", { metaKey: true }), touch)).toBe(true);
    }
  });

  it("never sends while an IME is composing", () => {
    expect(sendsMessage(key("Enter", { isComposing: true }), false)).toBe(false);
    expect(sendsMessage(key("Enter", { keyCode: 229, ctrlKey: true }), false)).toBe(false);
  });
});

describe("Escape (MIPI-129)", () => {
  it("closes the topmost layer, and stops the reply only when nothing is open", () => {
    expect(escapeTarget(key("Escape"), false, ["settings", "details"])).toBe("settings");
    expect(escapeTarget(key("Escape"), false, [])).toBe("stop");
  });

  it("leaves composing, handled and held keys, and other fields alone", () => {
    for (const more of [
      { isComposing: true },
      { keyCode: 229 },
      { defaultPrevented: true },
      { repeat: true },
    ]) {
      expect(escapeTarget(key("Escape", more), false, [])).toBeUndefined();
    }
    expect(escapeTarget(key("Escape"), true, ["settings"])).toBeUndefined();
    expect(escapeTarget(key("Enter"), false, [])).toBeUndefined();
  });
});
