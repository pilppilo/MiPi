/**
 * Whether a plug call only reads (MIPI-198, section 5), told from names in code. A service's own read-only label never
 * counts: the server writes it. Anything these rules don't recognise as a read counts as a change, so a wrong guess
 * costs a card and not a leak.
 *
 * - The name starts with a reading word, after the service's own name and a leading `web` (`notion-fetch`,
 *   `web_search_exa`), and holds no changing word.
 * - A tool that takes an `action`, `operation` or `method` (Plane's `workitem`, GitHub's `issue_read`) is told by that
 *   value, by the same rule; its own name may still hold no changing word.
 * - A tool that takes code, SQL or a command never only reads, whatever it is called (Cloudflare's `search` runs
 *   JavaScript, Supabase's `search_docs` GraphQL). That argument, or an `action`, counts at any depth.
 * - The directory names the reads these rules miss (`readTools`).
 */
import { directoryEntryFor } from "../../../lib/plugs.ts";
import { PLUG_DIRECTORY } from "./directory.ts";
import type { CachedTool, PlugConfig } from "./state.ts";

const READING = new Set(
  "get list read search find fetch retrieve describe show view count lookup".split(" "),
);

/**
 * Words that say a tool changes something, or may. Only what could follow a reading word matters (`get_or_create`,
 * `find_and_replace`), so words that are as often nouns there (`commit`, `comment`, `release`) are left out, and a
 * second verb is caught by the word that joins it.
 */
const CHANGING = new Set(
  (
    "and or then " +
    "add append apply approve archive assign buy cancel change charge clear clone close convert copy create deactivate " +
    "delete deploy destroy disable dismiss drop edit enable erase eval exec execute export flush fork forward generate " +
    "grant import insert install invite invoke kill lock manage mark merge migrate modify move mutate mutation overwrite " +
    "patch pause pay post publish purchase purge push put rebase refund register reject remove rename replace reply reset " +
    "resolve restart restore resume revert revoke rotate run save schedule send set share shell sign sql start stop " +
    "submit subscribe sync terminate toggle transfer trigger truncate unarchive unassign uninstall unlock unsubscribe " +
    "update upload upsert wipe write"
  ).split(" "),
);

/** Arguments that say which of a tool's actions a call takes. */
export const ACTION_ARGUMENTS = ["action", "operation", "method"] as const;

/** Words in an argument's name that say the tool runs what it is given. */
const CODE = new Set(
  "code script sql graphql mutation command cmd shell javascript typescript python expression program".split(
    " ",
  ),
);

/** `getJiraIssue`, `notion-get-users` and `ns:web_search_exa` as lower-case words. */
export const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");

export type ReadPlug = Pick<PlugConfig, "name" | "url">;
export type ReadTool = Pick<CachedTool, "name" | "inputSchema">;

/** The words a service's own name may put in front of its tools': never a reading or a changing word. */
export function serviceWords(plug: ReadPlug): ReadonlySet<string> {
  const entry = directoryEntryFor(PLUG_DIRECTORY, plug.url);
  const host = URL.parse(plug.url)?.hostname.split(".") ?? [];
  return new Set(
    [plug.name, entry?.id ?? "", entry?.name ?? "", ...host, "mcp", "web"]
      .flatMap(wordsOf)
      .filter((word) => !READING.has(word) && !CHANGING.has(word)),
  );
}

const changes = (name: string): boolean => wordsOf(name).some((word) => CHANGING.has(word));

/** Whether `name`, a tool's or an action's, says that it only reads. */
function readsByName(plug: ReadPlug, name: string): boolean {
  if (directoryEntryFor(PLUG_DIRECTORY, plug.url)?.readTools?.includes(name) === true) return true;
  if (changes(name)) return false;
  const service = serviceWords(plug);
  const first = wordsOf(name).find((word) => !service.has(word));
  return first !== undefined && READING.has(first);
}

type Property = { readonly enum?: unknown };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Every field in `value`, at any depth. */
export function* fieldsIn(value: unknown): Generator<readonly [name: string, value: unknown]> {
  if (Array.isArray(value)) {
    for (const one of value) yield* fieldsIn(one);
  } else if (isRecord(value)) {
    for (const [name, inner] of Object.entries(value)) {
      yield [name, inner];
      yield* fieldsIn(inner);
    }
  }
}

/** The arguments a tool's kept schema names. The server wrote it: only their names and choices are read. */
export function argumentsOf(tool: ReadTool): {
  readonly top: Readonly<Record<string, Property | null>>;
  /** Every name a call may use, those inside other arguments too. */
  readonly names: readonly string[];
} {
  let schema: unknown;
  try {
    schema = JSON.parse(tool.inputSchema);
  } catch {
    return { top: {}, names: [] };
  }
  const top = isRecord(schema) && isRecord(schema.properties) ? schema.properties : {};
  const names = [...fieldsIn(schema)].flatMap(([name, value]) =>
    name === "properties" && isRecord(value) ? Object.keys(value) : [],
  );
  return { top: top as Readonly<Record<string, Property | null>>, names };
}

export const takesCode = (argumentNames: readonly string[]): boolean =>
  argumentNames.some((name) => wordsOf(name).some((word) => CODE.has(word)));

const isAction = (name: string): boolean => (ACTION_ARGUMENTS as readonly string[]).includes(name);

/** Whether this call only reads. */
export function callReads(
  plug: ReadPlug,
  tool: ReadTool,
  args: Readonly<Record<string, unknown>>,
): boolean {
  const { top, names } = argumentsOf(tool);
  const given = [...fieldsIn(args)];
  if (takesCode([...names, ...given.map(([name]) => name)])) return false;
  const reads = (value: unknown) => typeof value === "string" && readsByName(plug, value);
  // One inside another argument (`{ request: { method: "DELETE" } }`) can only take the read away.
  const actions = given.filter(([name]) => isAction(name));
  if (!actions.every(([, value]) => reads(value))) return false;
  // One the tool takes itself decides in place of the tool's name, and has to be given.
  const own = ACTION_ARGUMENTS.filter(
    (name) => Object.hasOwn(top, name) || Object.hasOwn(args, name),
  );
  if (own.length === 0) return readsByName(plug, tool.name);
  return !changes(tool.name) && own.every((name) => Object.hasOwn(args, name));
}

/** What `plug_list` can say of a tool before it is called: every call reads, some may, or none does. */
export function toolReads(plug: ReadPlug, tool: ReadTool): "always" | "some" | "never" {
  const { top, names } = argumentsOf(tool);
  if (takesCode(names)) return "never";
  const actions = ACTION_ARGUMENTS.filter((name) => Object.hasOwn(top, name));
  if (actions.length === 0) {
    if (!readsByName(plug, tool.name)) return "never";
    return names.some(isAction) ? "some" : "always";
  }
  if (changes(tool.name)) return "never";
  const [only] = actions;
  const choices = actions.length === 1 ? top[only!]?.enum : undefined;
  if (!Array.isArray(choices) || choices.length === 0) return "some";
  const reading = choices.filter((one) => typeof one === "string" && readsByName(plug, one)).length;
  return reading === 0 ? "never" : reading === choices.length ? "always" : "some";
}
