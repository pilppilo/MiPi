/**
 * The theme on the page (MIPI-130): the choice sets the colour scheme on `<html>` (`data-theme`, which `styles.css`
 * reads through `light-dark()`), and `<meta name="theme-color">` follows what is shown, so the installed app's title
 * bar matches (MIPI-133). System leaves both to the device: the CSS and the metas' own `media` follow it live.
 */
import { useSyncExternalStore } from "react";
import { webPlatform } from "./platform/web.ts";
import { loadTheme, saveTheme, THEME_COLORS, type ThemeChoice } from "./session/theme.ts";

const listeners = new Set<() => void>();
let current: ThemeChoice | undefined;

const choice = (): ThemeChoice => {
  current ??= loadTheme(webPlatform.storage);
  return current;
};

/** Sets the page to `theme`. Safe to call before React renders, so the first paint is already right. */
export function applyTheme(theme: ThemeChoice = choice()): void {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  root.style.colorScheme = theme === "system" ? "light dark" : theme;
  document
    .querySelector('meta[name="color-scheme"]')
    ?.setAttribute("content", theme === "system" ? "light dark" : theme);
  // Each meta keeps its `media`: for System it answers for its own scheme, otherwise both say the chosen colour.
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    const own = meta.getAttribute("media")?.includes("dark") === true ? "dark" : "light";
    const layout =
      meta.getAttribute("media")?.includes("width < 44rem") === true ? "phone" : "desktop";
    meta.setAttribute("content", THEME_COLORS[layout][theme === "system" ? own : theme]);
  }
}

/** Changes the theme on this device: stored, applied, and every `useTheme` re-renders. */
export function setTheme(theme: ThemeChoice): void {
  current = theme;
  saveTheme(webPlatform.storage, theme);
  applyTheme(theme);
  for (const listener of listeners) listener();
}

/** The theme chosen on this device; `system` where there is no page (a test's server render). */
export function useTheme(): ThemeChoice {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    choice,
    () => "system",
  );
}
