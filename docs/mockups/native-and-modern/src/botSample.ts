/**
 * Sample only: what a bot's page shows that the app can't send to the phone yet (reminders, rules, per-bot pause and
 * access). Kept in memory, so every switch works in the mockup.
 */
import { useSyncExternalStore } from "react";

export type RuleKind = "Never" | "Ask first" | "No need to ask";
export interface Reminder {
  readonly id: number;
  readonly text: string;
  readonly time: string;
  readonly repeat: string;
  readonly on: boolean;
}
export interface BotExtras {
  readonly paused: boolean;
  readonly reminders: readonly Reminder[];
  readonly rules: readonly {
    readonly id: number;
    readonly text: string;
    readonly kind: RuleKind;
  }[];
  readonly access: Readonly<Record<string, string>>;
}

const EMPTY: BotExtras = {
  paused: false,
  reminders: [],
  rules: [],
  access: { "Web search": "On", Browser: "Off", Computers: "Off" },
};

const all = new Map<number, BotExtras>([
  [
    4,
    {
      ...EMPTY,
      reminders: [{ id: 1, text: "Morning brief", time: "07:30", repeat: "Weekdays", on: true }],
      rules: [{ id: 1, text: "Send messages to other people", kind: "Ask first" }],
      access: { Calendar: "Ask first", "Web search": "On", Browser: "On", Computers: "Off" },
    },
  ],
  [
    5,
    {
      ...EMPTY,
      reminders: [
        { id: 1, text: "Plan the week", time: "08:00", repeat: "Mondays", on: true },
        { id: 2, text: "Check tomorrow for clashes", time: "18:00", repeat: "Weekdays", on: true },
      ],
      rules: [
        { id: 1, text: "Move or cancel a meeting", kind: "Ask first" },
        { id: 2, text: "Book anything before 9:00", kind: "Never" },
      ],
      access: { Calendar: "Ask first", "Web search": "On", Browser: "Off", Computers: "Off" },
    },
  ],
  [6, { ...EMPTY, access: { ...EMPTY.access, Browser: "On" } }],
  [
    7,
    {
      ...EMPTY,
      reminders: [
        { id: 1, text: "Ask what we're out of", time: "17:00", repeat: "Fridays", on: true },
      ],
      access: { "Web search": "Off" },
    },
  ],
]);
const listeners = new Set<() => void>();
let version = 0;

export const extras = (id: number): BotExtras => all.get(id) ?? EMPTY;

export function changeExtras(id: number, change: Partial<BotExtras>): void {
  all.set(id, { ...extras(id), ...change });
  version++;
  for (const listener of listeners) listener();
}

export const useExtras = (): number =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
    () => 0,
  );

export const clock = (time: string): string => {
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  return new Date(2026, 0, 1, hour, minute).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
};
