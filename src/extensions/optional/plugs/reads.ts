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
 *   JavaScript, Supabase's `search_docs` GraphQL).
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
    "add append apply approve archive assign cancel change clear close convert create deactivate delete deploy destroy " +
    "disable dismiss drop edit enable erase exec execute fork generate import insert install invite invoke manage mark " +
    "merge modify move mutate mutation overwrite patch pause post publish purge push put rebase refund register reject " +
    "remove rename replace reset resolve restart restore resume revert revoke rotate run save schedule send set shell sql " +
    "start stop submit subscribe sync toggle transfer trigger truncate unarchive unassign uninstall unsubscribe update " +
    "upload upsert write"
  ).split(" "),
);

/** Arguments that say which of a tool's actions a call takes. */
const ACTION_ARGUMENTS = ["action", "operation", "method"] as const;

/** Words in an argument's name that say the tool runs what it is given. */
const CODE = new Set(
  "code script sql graphql mutation command cmd shell javascript typescript python expression program".split(
    " ",
  ),
);

/** `getJiraIssue`, `notion-get-users` and `ns:web_search_exa` as lower-case words. */
const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");

type ReadPlug = Pick<PlugConfig, "name" | "url">;
type ReadTool = Pick<CachedTool, "name" | "inputSchema">;

/** The words a service's own name may put in front of its tools': never a reading or a changing word. */
function serviceWords(plug: ReadPlug): ReadonlySet<string> {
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

/** The arguments a tool's kept schema names. The server wrote it: only their names and choices are read. */
function propertiesOf(tool: ReadTool): Readonly<Record<string, Property | null>> {
  try {
    const schema = JSON.parse(tool.inputSchema) as { readonly properties?: unknown } | null;
    const properties = schema?.properties;
    return properties !== null && typeof properties === "object" && !Array.isArray(properties)
      ? (properties as Record<string, Property | null>)
      : {};
  } catch {
    return {};
  }
}

const takesCode = (argumentNames: readonly string[]): boolean =>
  argumentNames.some((name) => wordsOf(name).some((word) => CODE.has(word)));

/** Whether this call only reads. */
export function callReads(
  plug: ReadPlug,
  tool: ReadTool,
  args: Readonly<Record<string, unknown>>,
): boolean {
  const names = [...new Set([...Object.keys(propertiesOf(tool)), ...Object.keys(args)])];
  if (takesCode(names)) return false;
  const actions = ACTION_ARGUMENTS.filter((name) => names.includes(name));
  if (actions.length === 0) return readsByName(plug, tool.name);
  if (changes(tool.name)) return false;
  return actions.every((name) => {
    const value = Object.hasOwn(args, name) ? args[name] : undefined;
    return typeof value === "string" && readsByName(plug, value);
  });
}

/** What `plug_list` can say of a tool before it is called: every call reads, some may, or none does. */
export function toolReads(plug: ReadPlug, tool: ReadTool): "always" | "some" | "never" {
  const properties = propertiesOf(tool);
  const names = Object.keys(properties);
  if (takesCode(names)) return "never";
  const actions = ACTION_ARGUMENTS.filter((name) => names.includes(name));
  if (actions.length === 0) return readsByName(plug, tool.name) ? "always" : "never";
  if (changes(tool.name)) return "never";
  const [only] = actions;
  const choices = actions.length === 1 ? properties[only!]?.enum : undefined;
  if (!Array.isArray(choices) || choices.length === 0) return "some";
  const reading = choices.filter((one) => typeof one === "string" && readsByName(plug, one)).length;
  return reading === 0 ? "never" : reading === choices.length ? "always" : "some";
}
