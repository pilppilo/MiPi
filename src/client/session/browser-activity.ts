/**
 * Whether the open conversation's current run is using the browser (MIPI-118 PR 3c), for Chat's "Using the browser"
 * line: any `browser_*` call in the run, and the site of the latest one that says where the tab is (`details.url`).
 */
import type { ToolProgress } from "./session-state.ts";

export interface BrowserActivity {
  /** The host the tab was last on, once a call said; absent before. */
  readonly site?: string;
}

const isBrowserTool = (name: string): boolean => name.startsWith("browser_");

/** The host of a call's `details.url`, if it has one worth naming (not `about:blank` or an error page). */
function siteOf(details: unknown): string | undefined {
  if (details === null || typeof details !== "object" || Array.isArray(details)) return undefined;
  const url = (details as { readonly url?: unknown }).url;
  if (typeof url !== "string") return undefined;
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return undefined;
  }
  return parsed.host === "" ? undefined : parsed.host;
}

/** The run's browser use, or undefined when it hasn't used the browser. */
export function browserActivity(tools: readonly ToolProgress[]): BrowserActivity | undefined {
  const calls = tools.filter(({ name }) => isBrowserTool(name));
  if (calls.length === 0) return undefined;
  for (let index = calls.length - 1; index >= 0; index--) {
    const site = siteOf(calls[index]!.details);
    if (site !== undefined) return { site };
  }
  return {};
}
