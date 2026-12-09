import { describe, expect, it } from "vitest";
import {
  escapeTarget,
  sendsMessage,
  switcherShortcut,
  togglesSwitcher,
} from "../src/client/keys.ts";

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

describe("the quick switcher's shortcut (MIPI-131)", () => {
  it("toggles on Ctrl+K or Cmd+K, either case", () => {
    expect(togglesSwitcher(key("k", { ctrlKey: true }))).toBe(true);
    expect(togglesSwitcher(key("k", { metaKey: true }))).toBe(true);
    expect(togglesSwitcher(key("K", { ctrlKey: true }))).toBe(true);
  });

  it("leaves a plain K, other shortcuts, composing and held keys alone", () => {
    expect(togglesSwitcher(key("k"))).toBe(false);
    expect(togglesSwitcher(key("j", { ctrlKey: true }))).toBe(false);
    for (const more of [
      { shiftKey: true },
      { altKey: true },
      { isComposing: true },
      { keyCode: 229 },
      { repeat: true },
    ]) {
      expect(togglesSwitcher(key("k", { ctrlKey: true, ...more }))).toBe(false);
    }
  });

  it("shows ⌘K on Apple's systems and Ctrl K elsewhere", () => {
    expect(switcherShortcut("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("⌘K");
    expect(switcherShortcut("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)")).toBe("⌘K");
    expect(switcherShortcut("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("Ctrl K");
    expect(switcherShortcut("")).toBe("Ctrl K");
  });
});
