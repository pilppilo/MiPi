/**
 * The theme switch (MIPI-130, decision 11): System, Light or Dark, kept per device in `Platform.storage` (a UI
 * convenience, allowed by invariant 3). System follows the device's own setting. Pure, so the core's tests check it
 * without a page; `src/client/theme.ts` applies it to the page.
 */
import type { PlatformStorage } from "./platform.ts";

export const THEME_CHOICES = ["system", "light", "dark"] as const;

export type ThemeChoice = (typeof THEME_CHOICES)[number];

export type ResolvedTheme = "light" | "dark";

export const THEME_KEY = "mipi:theme";

/** `--bg` in each theme: the installed app's title bar (MIPI-133) and the browser's chrome take it. */
export const THEME_COLORS: Readonly<
  Record<"phone" | "desktop", Readonly<Record<ResolvedTheme, string>>>
> = {
  phone: { light: "#ffffff", dark: "#151517" },
  desktop: { light: "#ffffff", dark: "#1d1d21" },
};

export const THEME_LABELS: Readonly<Record<ThemeChoice, string>> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

/** The stored choice; anything unknown, or nothing stored, is System. */
export function loadTheme(storage: PlatformStorage): ThemeChoice {
  const stored = storage.get(THEME_KEY);
  return THEME_CHOICES.find((choice) => choice === stored) ?? "system";
}

/** Stores the choice. System is the default, so it leaves nothing behind. */
export function saveTheme(storage: PlatformStorage, choice: ThemeChoice): void {
  if (choice === "system") storage.remove(THEME_KEY);
  else storage.set(THEME_KEY, choice);
}

/** What the page shows: the choice, or the device's own setting for System. */
export function resolveTheme(choice: ThemeChoice, systemDark: boolean): ResolvedTheme {
  switch (choice) {
    case "system":
      return systemDark ? "dark" : "light";
    case "light":
    case "dark":
      return choice;
    default: {
      const _: never = choice;
      return _;
    }
  }
}
