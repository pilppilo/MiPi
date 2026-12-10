import { int, obj, opt, str } from "../../../agent/pi/schema.ts";

/** The results are untrusted, so a turn that searched inherits the untrusted-content gates (`remember` asks first). */
export const WEB_SEARCH_TOOL_NAME = "web_search";
export const MAX_QUERY_LENGTH = 400;
export const DEFAULT_COUNT = 5;
export const MAX_COUNT = 10;
/** Each result's snippet, title and address are clipped to these, so a result list is never a page dump. */
export const MAX_SNIPPET_CHARS = 500;
export const MAX_TITLE_CHARS = 200;
export const MAX_RESULT_URL_CHARS = 2048;
/** The whole list given to the model; whole results past it are left out. */
export const MAX_OUTPUT_CHARS = 12_000;
/** The most of one provider's answer read. */
export const MAX_RESPONSE_BYTES = 256 * 1024;

export const webSearchDefinition = {
  name: WEB_SEARCH_TOOL_NAME,
  description:
    "Search the web and get a short ranked list of results (title, address, snippet). Use it to find pages, docs, " +
    "official addresses or current facts; then read a result in full with web_fetch. " +
    "Once this chat has read a response through a vault secret or site login, every search asks the owner first, " +
    "until the chat is reset.",
  parameters: obj({
    query: str({
      minLength: 1,
      maxLength: MAX_QUERY_LENGTH,
      description: "What to search for, as you would type it into a search engine",
    }),
    count: opt(
      int({
        description: `How many results, 1 to ${MAX_COUNT}. Default ${DEFAULT_COUNT}`,
      }),
    ),
  }),
};

/** The count asked for, as a whole number from 1 to `MAX_COUNT`; `DEFAULT_COUNT` when none was given. */
export function clampCount(count: unknown): number {
  if (typeof count !== "number" || !Number.isFinite(count)) return DEFAULT_COUNT;
  return Math.min(MAX_COUNT, Math.max(1, Math.trunc(count)));
}
