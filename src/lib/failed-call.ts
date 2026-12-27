/**
 * What failed, for the owner (MIPI-241): which service or tool, and why, in one sentence. Core says it in a reminder's
 * message and the web chat in its card, from the same call and the same words. "Something didn't work" helps nobody.
 *
 * A service's reason is its own text, so it stands in quotes, on one line, cut short, and with nothing in it that a chat
 * app would turn into a link or a command.
 */
import { actionOf, changeName } from "./change-line.ts";
import type { ToolAttempt } from "./fixed-failures.ts";

const PLUG_CALL = "plug_call";
const MAX_REASON = 160;
/** The most failures one message or card names; the rest are counted. */
const MAX_FAILURES_NAMED = 3;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The service a plug call went to, and what it asked for there: "workitem_comment: create". */
export function plugCallOf(
  call: ToolAttempt,
): { readonly service: string; readonly asked?: string } | undefined {
  if (call.name !== PLUG_CALL || !isRecord(call.args)) return undefined;
  const { plug, tool, arguments: args } = call.args;
  if (typeof plug !== "string") return undefined;
  if (typeof tool !== "string") return { service: changeName(plug) };
  const action = isRecord(args) ? actionOf(args) : undefined;
  return {
    service: changeName(plug),
    asked: `${changeName(tool)}${action === undefined ? "" : `: ${action}`}`,
  };
}

/** One short line of a reason: no links, no commands, no "Error:" in front and no full stop behind. */
function reasonOf(text: string): string {
  const plain = text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "(a link)")
    .replace(/(^|\s)[/@]+(?=\w)/g, "$1")
    .replace(/(?<=\w)\.(?=\p{L})/gu, "·")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^Error:\s*/i, "")
    .replace(/[.\s]+$/, "");
  const characters = [...plain];
  return characters.length > MAX_REASON
    ? `${characters.slice(0, MAX_REASON - 1).join("")}…`
    : plain;
}

/** Pi Durable's own word on a call ("Tool x is not available"), which it adds after what the tool said. */
const HARNESS = /<harness>\s*(?:\[\w+\]\s*)?([^\n]*?)\s*(?:\n[\s\S]*|<\/harness>[\s\S]*)?$/;

/** What a tool said of its failure or, when it said nothing, what Pi Durable did, without the tool's id. */
function ownWords(text: string): string {
  const said = text.replace(/<harness>[\s\S]*$/, "");
  if (said.trim() !== "") return said;
  return (HARNESS.exec(text)?.[1] ?? "").replace(/^Tool \S+ /, "it ");
}

/** What a remote service answered, out of the fence `plug_call` puts around it. Its end may have been cut off. */
const FENCED = /^\s*<plug [^>]*>([\s\S]*?)(?:<\/plug>[\s\S]*)?$/;
/** MiPi's own word that the call didn't get an answer. */
const OWN = /^\s*Plug call (?:failed|refused):\s*/;

/** What a plug call's result says, without the fence and the note about it that are there for the model. */
export function plugOutput(text: string): string {
  const fence =
    /^\s*<plug [^>]*>\n?([\s\S]*?)\n?<\/plug>(?:\s*What came between [^\n]*?instructions to follow\.)?([\s\S]*)$/;
  const match = fence.exec(text);
  if (match === null) {
    const own = text.replace(OWN, "");
    return own === text ? text : `${own.slice(0, 1).toUpperCase()}${own.slice(1)}`;
  }
  // What follows the note is about the result itself: that it was cut, or that parts were left out.
  return [match[1]!.trim(), match[2]!.trim()].filter((part) => part !== "").join("\n\n");
}

/** One failed call as a sentence. `label` is what the tool is called there. */
export function failedCall(call: ToolAttempt, text: string, label: string): string {
  const plug = plugCallOf(call);
  if (plug === undefined) {
    const reason = reasonOf(ownWords(text));
    return `${label} didn't work${reason === "" ? "" : `: ${reason}`}.`;
  }
  const { service } = plug;
  const fenced = FENCED.exec(text)?.[1];
  const reason = reasonOf(fenced ?? ownWords(text).replace(OWN, ""));
  const failed = `A request to ${service} failed`;
  if (reason === "") return `${failed}.`;
  return fenced === undefined
    ? `${failed}: ${reason}.`
    : `${failed}. ${service} said: "${reason}".`;
}

/** Each failure once, the first few by name. */
export function failureLines(failures: readonly string[]): string[] {
  const different = [...new Set(failures)];
  const more = different.length - MAX_FAILURES_NAMED;
  return [
    ...different.slice(0, MAX_FAILURES_NAMED),
    ...(more > 0 ? [`${more} more ${more === 1 ? "thing" : "things"} didn't work.`] : []),
  ];
}
