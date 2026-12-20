import { describe, expect, it } from "vitest";
import type { PlatformStorage } from "../src/client/session/platform.ts";
import {
  loadTheme,
  resolveTheme,
  saveTheme,
  THEME_COLORS,
  THEME_KEY,
} from "../src/client/session/theme.ts";

const memory = (): PlatformStorage & { readonly values: Map<string, string> } => {
  const values = new Map<string, string>();
  return {
    values,
    get: (key) => values.get(key),
    set: (key, value) => void values.set(key, value),
    remove: (key) => void values.delete(key),
  };
};

/** MIPI-130 (decision 11): the theme is kept per device, System by default. */
describe("theme choice", () => {
  it("starts on System, and ignores anything it doesn't know", () => {
    const storage = memory();
    expect(loadTheme(storage)).toBe("system");
    storage.set(THEME_KEY, "sepia");
    expect(loadTheme(storage)).toBe("system");
  });

  it("keeps Light or Dark on this device, and System as nothing stored", () => {
    const storage = memory();
    saveTheme(storage, "dark");
    expect(loadTheme(storage)).toBe("dark");
    expect(storage.values.get(THEME_KEY)).toBe("dark");
    saveTheme(storage, "system");
    expect(storage.values.has(THEME_KEY)).toBe(false);
    expect(loadTheme(storage)).toBe("system");
  });

  it("follows the device for System and the choice otherwise", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  it("gives the title bar the page's own background", () => {
    expect(THEME_COLORS).toEqual({
      phone: { light: "#ffffff", dark: "#151517" },
      desktop: { light: "#ffffff", dark: "#1d1d21" },
    });
  });
});
