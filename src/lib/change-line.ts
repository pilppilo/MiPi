/**
 * What the owner reads of a reminder's changes (MIPI-236), in plain words (MIPI-240): "1 change made in Plane". Core
 * writes it in a message and the web chat under an answer, from the same tally and in the same words.
 *
 * It names the services and nothing else. The tools are only in the web chat's Details (`changeDetails`) and tool rows. A
 * service's or tool's name can be someone else's text, so every name is made one plain line first.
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

/** The most services one line names; the rest are counted. */
const MAX_SERVICES_NAMED = 3;
/** What `changeName` makes of a name with nothing left to show. */
const UNNAMED = "unnamed";
const MAX_REMINDER_LABEL = 60;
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
  if (plain === "") return UNNAMED;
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

const timesOf = (changes: readonly ChangeTally[]): number =>
  changes.reduce((sum, { times }) => sum + times, 0);

const counted = (count: number): string => `${count} change${count === 1 ? "" : "s"}`;

/** "3 changes in Plane, 1 in GitHub", each service with its own count, or only the count when none has a name. */
function byService(changes: readonly ChangeTally[], verb: string): string[] {
  const services = new Map<string, number>();
  for (const { service, times } of changes) {
    services.set(service, (services.get(service) ?? 0) + times);
  }
  const unnamed = services.get(UNNAMED) ?? 0;
  services.delete(UNNAMED);
  if (services.size === 0) return [`${counted(unnamed)}${verb}`];
  const places = [...services].map(([service, times]) => ({ times, place: `in ${service}` }));
  if (unnamed > 0) places.push({ times: unnamed, place: "elsewhere" });
  const more = places.length - MAX_SERVICES_NAMED;
  return [
    ...places
      .slice(0, MAX_SERVICES_NAMED)
      .map(({ times, place }, at) =>
        at === 0 ? `${counted(times)}${verb} ${place}` : `${times} ${place}`,
      ),
    ...(more > 0 ? [`${more} more service${more === 1 ? "" : "s"}`] : []),
  ];
}

const joined = (parts: readonly string[]): string =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

const madeIn = (changes: readonly ChangeTally[], verb: string): string => {
  const parts = byService(changes, verb);
  // Only the count of the services left out is joined by "and".
  return parts.length > MAX_SERVICES_NAMED ? joined(parts) : parts.join(", ");
};

/** Changes that were sent, with no word of how they ended. */
function unsure(changes: readonly ChangeTally[]): string {
  if (timesOf(changes) > 1) {
    const named = changes.some(({ service }) => service !== UNNAMED);
    return `${joined(byService(changes, ""))} may not have gone through.${named ? " Check them there." : ""}`;
  }
  const service = changes[0]!.service;
  return service === UNNAMED
    ? "A change may not have gone through."
    : `A change in ${service} may not have gone through. Check it there.`;
}

const split = (changes: readonly ChangeTally[]) => ({
  made: changes.filter(({ outcome }) => outcome === "changed"),
  maybe: changes.filter(({ outcome }) => outcome === "uncertain"),
});

/** What goes under a notice of MiPi's own: one line, or two with the certain one first. */
export function changeLine(changes: readonly ChangeTally[]): string {
  const { made, maybe } = split(changes);
  return [
    ...(made.length === 0 ? [] : [madeIn(made, " made")]),
    ...(maybe.length === 0 ? [] : [unsure(maybe)]),
  ].join("\n");
}

/** The same with no answer to go under, so it says whose changes they were. */
export function changesAlone({ subject, changes }: ChangeEntryData): string {
  const { made, maybe } = split(changes);
  const who = shownSubject(subject);
  if (made.length === 0) {
    const text = unsure(maybe);
    return `${who}: ${text.startsWith("A ") ? `a ${text.slice(2)}` : text}`;
  }
  const line = `${who} made ${madeIn(made, "")}.`;
  return maybe.length === 0 ? line : `${line}\n${unsure(maybe)}`;
}

/** What goes under an answer (MIPI-241): the bot told what it changed, so only what may not have gone through. */
export function warningLine(changes: readonly ChangeTally[]): string {
  const { maybe } = split(changes);
  return maybe.length === 0 ? "" : unsure(maybe);
}

/** The same two texts for the web chat, which draws each with its own icon. */
export function changeTexts(changes: readonly ChangeTally[]): {
  readonly made?: string;
  readonly maybe?: string;
} {
  const { made, maybe } = split(changes);
  const service = maybe[0]?.service;
  // With one change in the whole run, "this change" can't be another one.
  const only =
    service !== undefined && timesOf(changes) === 1
      ? `This change may not have gone through.${service === UNNAMED ? "" : ` Check it in ${service}.`}`
      : undefined;
  return {
    ...(made.length === 0 ? {} : { made: madeIn(made, " made") }),
    ...(maybe.length === 0 ? {} : { maybe: only ?? unsure(maybe) }),
  };
}

/** One row for each kind of change, for whoever asks: "Plane · workitem: update ×3 · done". */
export function changeDetails(changes: readonly ChangeTally[]): string[] {
  return changes.map(({ service, tool, action, outcome, times }) =>
    [
      ...(service === UNNAMED ? [] : [service]),
      `${tool}${action === undefined ? "" : `: ${action}`}${times === 1 ? "" : ` ×${times}`}`,
      outcome === "changed" ? "done" : "may not have gone through",
    ].join(" · "),
  );
}

/** What a reminder is called in what is stored. */
export const reminderSubject = (instruction: string): string =>
  `The reminder "${instruction.length > MAX_REMINDER_LABEL ? `${instruction.slice(0, MAX_REMINDER_LABEL - 1)}…` : instruction}"`;

/** A stored subject as the owner reads it: a reminder is theirs. Any other name ("The sign-in to Cloud") stays. */
export const shownSubject = (subject: string): string =>
  subject
    .replace(/^The reminder "/, 'Your reminder "')
    .replaceAll(', The reminder "', ', your reminder "');

/** Only the names in a stored subject: "Tidy the board". */
export const subjectNames = (subject: string): string =>
  subject.startsWith('The reminder "')
    ? subject
        .replace(/^The reminder "/, "")
        .replace(/"$/, "")
        .replaceAll('", The reminder "', ", ")
    : subject;

/** What failed, with whose work it was: `Your reminder "Tidy": a request to Plane failed.` */
export function failedText(subject: string, failures: readonly string[]): string {
  const [first = "", ...rest] = failures;
  const line = `${shownSubject(subject)}: ${first.slice(0, 1).toLowerCase()}${first.slice(1)}`;
  return [line, ...rest].join("\n");
}

/**
 * Whether a run's failed calls are all changes that the line already says may not have gone through, so that telling of
 * a failure too would say it twice. An uncertain change doesn't count where a call that worked may have put it right
 * (`fixes`: the same tool, and no other action): then the failure is another one.
 */
export function toldAsUncertain(failures: number, changes: readonly ChangeTally[]): boolean {
  const { made, maybe } = split(changes);
  const open = maybe.filter(
    ({ service, tool, action }) =>
      !made.some(
        (one) =>
          one.service === service &&
          one.tool === tool &&
          (one.action === action || one.action === undefined || action === undefined),
      ),
  );
  return failures > 0 && failures <= timesOf(open);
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
