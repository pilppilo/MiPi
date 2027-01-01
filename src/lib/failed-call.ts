/**
 * What failed, for the owner (MIPI-241): which service or tool, and why, in one sentence. Core says it in a reminder's
 * message and the web chat in its card, from the same call and the same words. "Something didn't work" helps nobody.
 *
 * A service's reason is its own text, so it stands in quotes, on one line, cut short, and with nothing in it that a chat
 * app would turn into a link or a command.
 */
import { actionOf, changeName, type ChangeTally, UNNAMED } from "./change-line.ts";
import type { ToolAttempt } from "./fixed-failures.ts";

export const PLUG_CALL = "plug_call";
const MAX_REASON = 160;
/** The most failures one message or card names; the rest are counted. */
const MAX_FAILURES_NAMED = 3;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The service a plug call went to, and what it asked for there: "workitem_comment: create". */
export function plugCallOf(
  call: ToolAttempt,
): { readonly service: string; readonly tool?: string; readonly action?: string } | undefined {
  if (call.name !== PLUG_CALL || !isRecord(call.args)) return undefined;
  const { plug, tool, arguments: args } = call.args;
  if (typeof plug !== "string") return undefined;
  if (typeof tool !== "string") return { service: changeName(plug) };
  const action = isRecord(args) ? actionOf(args) : undefined;
  return {
    service: changeName(plug),
    tool: changeName(tool),
    ...(action === undefined ? {} : { action }),
  };
}

/** The detail on a plug call's result that holds the service's own name: a bot may ask for it by its id, or in lowercase. */
export const SERVICE = "service";

export const serviceIn = (details: unknown): string | undefined => {
  const service = isRecord(details) ? details[SERVICE] : undefined;
  return typeof service === "string" ? service : undefined;
};

/** The call with the service named as its result has it, for telling the owner. Never for comparing what was sent. */
export const withService = (call: ToolAttempt, service: string | undefined): ToolAttempt =>
  service === undefined
    ? call
    : { name: call.name, args: { ...(isRecord(call.args) ? call.args : {}), plug: service } };

/** The detail on a tool's result that says that nobody knows whether the call did its work. */
export const MAY_HAVE_RUN = "mayHaveRun";
/** Core's and Pi Durable's codes for a call that a Stop or a restart cut off while it ran. */
const CUT_OFF: ReadonlySet<string | undefined> = new Set(["outcome_unknown", "interrupted"]);

/** Whether nobody knows how a failed call ended, by its stored result. */
export const outcomeUnknown = (
  details: unknown,
  diagnostics: readonly { readonly code?: string }[] = [],
): boolean =>
  (isRecord(details) && details[MAY_HAVE_RUN] === true) ||
  diagnostics.some(({ code }) => CUT_OFF.has(code));

/** Whether the run's line already says of this call that it may not have gone through: it isn't told as failed too. */
export function toldAsUncertain(call: ToolAttempt, changes: readonly ChangeTally[]): boolean {
  const plug = plugCallOf(call);
  return changes.some(
    ({ outcome, service, tool, action }) =>
      outcome === "uncertain" &&
      // A call that a restart cut off has no result of its own, so only what the bot wrote.
      service.toLowerCase() === plug?.service.toLowerCase() &&
      tool === plug.tool &&
      action === plug.action,
  );
}

/**
 * One short line of a reason: no links, commands or marks a chat app would read, no "Error:" in front and no full stop
 * behind. Its double quotes become single ones, so it can't end the quote it stands in and go on as MiPi.
 */
function reasonOf(text: string): string {
  const plain = text
    .replace(/\s+/g, " ")
    // Characters nobody sees, which can hide a link or turn the text around.
    .replace(/[\p{Cc}\p{Cf}]+/gu, "")
    // Before the links, or taking these out would put one together.
    .replace(/[`*~|<>]+/g, "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "(a link)")
    .replace(/["“”„«»]/g, "'")
    .replaceAll("[", "(")
    .replaceAll("]", ")")
    .replace(/(?<![\p{L}\p{N}])[/@]+(?=[\p{L}\p{N}])/gu, "")
    .replace(/(?<=[\p{L}\p{N}])\.(?=\p{L})/gu, "·")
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
const FENCED = /^[^<]*<plug [^>]*>([\s\S]*?)(?:<\/plug>[\s\S]*)?$/;
/** MiPi's own word that the call didn't get an answer. */
const OWN = /^\s*Plug call (?:failed|refused):\s*/;
/** Which of its tools the model should look at next, in MiPi's own refusals: nothing for the owner. */
const MODEL_HINT = /[:.]?\s*\bsee plug_\w+(?: for [^\s.]+)?\.?/gi;
/** A closing tag that was cut off partway, as core keeps only the start of a long text. */
const CUT_TAG = /<\/(?:p(?:l(?:ug?)?)?)?$/;
const FENCE_NAME = /^[^<]*<plug name="([^"]*)"/;

/** A failed plug call's service, by the fence around its answer or else by the call. Empty when it has no name to show. */
const serviceOf = (call: ToolAttempt, text: string): string | undefined => {
  if (call.name !== PLUG_CALL) return undefined;
  const fenced = FENCE_NAME.exec(text)?.[1];
  const service = fenced === undefined ? plugCallOf(call)?.service : changeName(fenced);
  return service === undefined || service === UNNAMED ? "" : service;
};

/** What a plug call's result says, without the fence and the notes around it that are there for the model. */
export function plugOutput(text: string): string {
  const fence =
    /^[^<]*<plug [^>]*>\n?([\s\S]*?)\n?<\/plug>(?:\s*What came between [^\n]*?instructions to follow\.)?([\s\S]*)$/;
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
  const service = serviceOf(call, text);
  if (service === undefined) {
    const reason = reasonOf(ownWords(text));
    return `${label} didn't work${reason === "" ? "" : `: ${reason}`}.`;
  }
  const fenced = FENCED.exec(text)?.[1]?.trimEnd().replace(CUT_TAG, "");
  const reason = reasonOf(fenced ?? ownWords(text).replace(OWN, "").replace(MODEL_HINT, "."));
  const failed = `A request to ${service || "a connected service"} failed`;
  if (reason === "") return `${failed}.`;
  return fenced === undefined
    ? `${failed}: ${reason}.`
    : `${failed}. ${service || "It"} said: "${reason}".`;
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
