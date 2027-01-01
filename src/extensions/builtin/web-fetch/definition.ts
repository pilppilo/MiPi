import { obj, str } from "../../../agent/pi/schema.ts";
import { MAX_TEXT } from "../../../agent/outbound.ts";

/** The result is untrusted, so `remember` refuses in a run that called this tool. */
export const WEB_FETCH_TOOL_NAME = "web_fetch";
export { MAX_TEXT };
export const MAX_URL_LENGTH = 2048;
export const MAX_QUESTION_LENGTH = 2000;

/** For a call without a question: one that a build before MIPI-202 stored, still waiting on its card. */
export const DEFAULT_QUESTION = "What does this page say? Give its main points and its key links.";

export const webFetchDefinition = {
  name: WEB_FETCH_TOOL_NAME,
  description:
    "Ask a question about one public web page (http or https) and get the answer, read from the page. Use it when the owner gives a link or asks about a specific page. " +
    "You get only the answer, never the page itself, so ask for everything you need from it at once: facts, exact quotes, code, or the links to follow next. " +
    `Text only, the first ${MAX_TEXT.toLocaleString("en-US")} characters; images and files are not read. ` +
    "Nothing from a fetched page can be remembered in the same turn. " +
    "In a chat that holds private data, only an address MiPi has already seen can be read: one from the owner's message, a search result or a page.",
  parameters: obj({
    url: str({
      minLength: 1,
      maxLength: MAX_URL_LENGTH,
      description: "The full address, like https://example.com/page",
    }),
    question: str({
      minLength: 1,
      maxLength: MAX_QUESTION_LENGTH,
      description:
        "What you want to know from the page, complete in itself: whoever reads the page sees nothing of this chat",
    }),
  }),
};
