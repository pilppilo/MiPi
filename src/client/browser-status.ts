/** How the browser's state reads to the owner (MIPI-118): shared by Settings → Browser and the Workbench's Browser. */
import type { BrowserStatusView } from "../lib/browser.ts";

/** Container hours as the meter shows them: one decimal. */
export const browserHours = (seconds: number): string => (seconds / 3600).toFixed(1);

export function browserStatusText(status: BrowserStatusView): string {
  switch (status.kind) {
    case "off":
      return "Off";
    case "unavailable":
      return "Not available here";
    case "stopped":
      return "Stopped";
    case "running":
      return status.ready
        ? `Running${status.screen === null ? "" : ` · ${status.screen}`}`
        : "Starting…";
    default: {
      const _: never = status;
      return _;
    }
  }
}
