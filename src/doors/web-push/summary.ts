/**
 * What a push notification says (MIPI-134): redacted, always. A notification shows on a lock screen and passes
 * through the browser vendor's push service, so it names at most the bot and what kind of thing happened, never a
 * message's words, a secret's name, an address or a tool's arguments. The owner opens MiPi to read the rest.
 */
import type { PushSummary } from "../../agent/delivery.ts";

/** A notification as the outbox keeps it and the service worker shows it. */
export type PushNotification = {
  readonly title: string;
  readonly body: string;
  /** The conversation a click opens, when there is one. */
  readonly conversationId?: number;
  /** Notifications with one tag replace each other on the device: one per conversation and kind. */
  readonly tag: string;
};

export const FALLBACK_TITLE = "New activity in MiPi";
export const TEST_TITLE = "Test notification from MiPi";
const OPEN = "Open MiPi to see it.";

/** A bot's name as a notification shows it: one line, short, or MiPi's when it has none. */
export function shownName(name: string | undefined): string {
  const line = (name ?? "").replace(/\s+/g, " ").trim();
  if (line.length === 0) return "MiPi";
  return line.length > 40 ? `${line.slice(0, 39)}…` : line;
}

/** What the door shows: core's summaries, and its own test from Settings. */
export type DoorSummary = PushSummary | { readonly kind: "test" };

export function renderSummary(summary: DoorSummary, botName: string | undefined): PushNotification {
  const name = shownName(botName);
  switch (summary.kind) {
    case "reminder":
      return {
        title: `Reminder from ${name}`,
        body: OPEN,
        conversationId: summary.conversationId,
        tag: `reminder:${summary.conversationId}`,
      };
    case "activity":
      return {
        title: `Update from ${name}`,
        body: OPEN,
        conversationId: summary.conversationId,
        tag: `activity:${summary.conversationId}`,
      };
    case "approval":
      return {
        title: `${name} needs your approval`,
        body: "Open MiPi to approve or deny.",
        conversationId: summary.conversationId,
        tag: `approval:${summary.conversationId}`,
      };
    case "notice":
      return {
        title: summary.label.trim().length === 0 ? FALLBACK_TITLE : summary.label,
        body: OPEN,
        ...(summary.conversationId === undefined ? {} : { conversationId: summary.conversationId }),
        tag: `notice:${summary.label}`,
      };
    case "test":
      return { title: TEST_TITLE, body: "Notifications from MiPi reach this device.", tag: "test" };
    default: {
      const _: never = summary;
      return { title: FALLBACK_TITLE, body: OPEN, tag: "activity" };
    }
  }
}
