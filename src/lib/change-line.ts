/**
 * The line that tells the owner what a reminder changed (MIPI-236): "Changed: Plane (workitem_comment: create)". Core
 * writes it in a message and the web chat under an answer, from the same tally and in the same words.
 *
 * It names the service, the tool and its action, and nothing else that was sent or came back. A tool's name is its
 * server's own text, so every name is made one plain line first.
 */

/** `uncertain`: it was sent, and nobody knows how it ended. */
export type ChangeOutcome = "changed" | "uncertain";

/** One change, and how many times it was made with the same outcome. */
export type ChangeTally = {
  readonly service: string;
  readonly tool: string;
  readonly action?: string;
  readonly outcome: ChangeOutcome;
  readonly times: number;
};

/** The most different changes one line names; the rest are counted. */
export const MAX_CHANGES_NAMED = 10;
const MAX_NAME = 60;
const MAX_ACTION = 40;

/**
 * A name as the line shows it: letters, digits and plain joining marks, on one line. Nothing in it becomes a link, since
 * a chat app makes one of a bare address by itself: a scheme's slashes go, a leading slash (a bot command) goes, and a
 * dot inside a word, as in a host name, shows as a middle dot. A name with nothing left (one of emoji) is "unnamed".
 */
export function changeName(text: string): string {
  const plain = text
    .replace(/[^\p{L}\p{N}_.:/ -]+/gu, " ")
    .replace(/:?\/{2,}/g, " ")
    .replace(/(^|\s)\/+/g, "$1")
    .replace(/(?<=\S)\.(?=\S)/g, "·")
    .replace(/\s+/g, " ")
    .trim();
  if (plain === "") return "unnamed";
  const characters = [...plain];
  return characters.length > MAX_NAME ? `${characters.slice(0, MAX_NAME - 1).join("")}…` : plain;
}

/** The arguments that name what a call does, in the order they are looked for. */
const ACTION_ARGUMENTS = ["action", "operation", "method"] as const;
const ACTION = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** What a call says it does, only when that is a single word: any other text could be what the owner's data holds. */
export function actionOf(args: Readonly<Record<string, unknown>>): string | undefined {
  for (const name of ACTION_ARGUMENTS) {
    const value = args[name];
    if (typeof value === "string" && value.length <= MAX_ACTION && ACTION.test(value)) return value;
  }
  return undefined;
}

/** The same change made several times becomes one, with a count. */
export function tallyChanges(changes: readonly Omit<ChangeTally, "times">[]): ChangeTally[] {
  const tallies = new Map<string, ChangeTally>();
  for (const change of changes) {
    const key = JSON.stringify([change.outcome, change.service, change.tool, change.action]);
    const same = tallies.get(key);
    tallies.set(key, { ...change, times: (same?.times ?? 0) + 1 });
  }
  return [...tallies.values()];
}

function part(label: string, changes: readonly ChangeTally[]): string[] {
  if (changes.length === 0) return [];
  const named = changes
    .slice(0, MAX_CHANGES_NAMED)
    .map(
      ({ service, tool, action, times }) =>
        `${service} (${tool}${action === undefined ? "" : `: ${action}`})${times === 1 ? "" : ` ×${times}`}`,
    );
  const more = changes.length - named.length;
  return [`${label}: ${named.join(", ")}${more === 0 ? "" : `, and ${more} more`}`];
}

/** The line, or two where some changes are certain and others aren't. Empty for no changes. */
export function changeLine(changes: readonly ChangeTally[]): string {
  return [
    ...part(
      "Changed",
      changes.filter(({ outcome }) => outcome === "changed"),
    ),
    ...part(
      "May have changed",
      changes.filter(({ outcome }) => outcome === "uncertain"),
    ),
  ].join("\n");
}

/** What the transcript keeps of a reminder's changes, for the web chat. The model never reads it. */
export type ChangeEntryData = {
  /** The answer it belongs under. Absent when the run ended without one. */
  readonly answer?: number;
  /** What to call the run where there is no answer: `The reminder "Check the mail"`. */
  readonly subject: string;
  readonly changes: ChangeTally[];
};

/** The stored data read back, which another build may have written: anything not understood is left out. */
export function readChangeEntry(value: unknown): ChangeEntryData | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { answer, subject, changes } = value as Record<string, unknown>;
  if (typeof subject !== "string" || !Array.isArray(changes)) return undefined;
  const read = changes.flatMap((change: unknown): ChangeTally[] => {
    if (change === null || typeof change !== "object") return [];
    const { service, tool, action, outcome, times } = change as Record<string, unknown>;
    if (typeof service !== "string" || typeof tool !== "string") return [];
    if (typeof times !== "number" || !Number.isInteger(times) || times < 1) return [];
    if (outcome !== "changed" && outcome !== "uncertain") return [];
    return [{ service, tool, outcome, times, ...(typeof action === "string" ? { action } : {}) }];
  });
  if (read.length === 0) return undefined;
  return {
    subject,
    changes: read,
    ...(typeof answer === "number" && Number.isInteger(answer) ? { answer } : {}),
  };
}
