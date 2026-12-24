/**
 * `web_fetch` (M8): fetches one web page, has it read apart from the chat (`reader.ts`, MIPI-202) and gives the model
 * the answer, fenced as data. Only public `http(s)` hosts are fetched: IP literals, local and internal names,
 * single-label hosts and URLs with credentials are refused, on the first request and on every redirect, which is
 * followed by hand (at most `MAX_REDIRECTS`). One deadline covers every hop and the body; the raw body is read up to
 * `MAX_RAW_BYTES`, and the text given to the reader up to `MAX_TEXT`.
 *
 * A page can say anything, and through the reader's answer it still can. So the answer reaches the model between
 * `<fetched>` tags it can't close, and its extension declares it untrusted, so `remember` refuses in a run that fetched
 * (`src/agent/untrusted.ts`).
 */
import type { ToolRegistration } from "../../../agent/pi/durable.ts";
import { clip } from "../../../lib/fence.ts";
import { htmlLinks, htmlToText, tidyText } from "../../../lib/html-text.ts";
import type { PageLink } from "../../../lib/web-address.ts";
import { MIPI_VERSION } from "../../../version.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import { permissionOf } from "../../../agent/permission.ts";
import { askAside } from "../../../agent/side-calls.ts";
import {
  FETCH_TIMEOUT_MS,
  MAX_RAW_BYTES,
  MAX_REDIRECTS,
  readCapped,
  refusedUrl,
} from "../../../agent/outbound.ts";
import { fencedAnswer } from "./fenced.ts";
import {
  MAX_ANSWER_TOKENS,
  MAX_LINKS,
  type PageAnswer,
  readerRequest,
  withPageAddresses,
} from "./reader.ts";
import { DEFAULT_QUESTION, MAX_TEXT, MAX_URL_LENGTH, webFetchDefinition } from "./definition.ts";

export { MAX_TEXT, MAX_URL_LENGTH, WEB_FETCH_TOOL_NAME } from "./definition.ts";
// The URL rules and limits live in core since COD-255, shared with the vault; re-exported so callers keep one import.
export {
  FETCH_TIMEOUT_MS,
  MAX_RAW_BYTES,
  MAX_REDIRECTS,
  refusedUrl,
} from "../../../agent/outbound.ts";

/** A page as fetched, before it is read. */
export type FetchedPage = {
  readonly url: string;
  readonly status: number;
  readonly text: string;
  /** Where its links go. None for a page that isn't HTML: those stand in its text. */
  readonly links: readonly PageLink[];
  /** The body or the text was longer than the caps. */
  readonly cut: boolean;
};

/** Content types read as text; anything else (images, PDFs, archives) is refused. */
export function textType(contentType: string | null): "html" | "text" | undefined {
  const type = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type.startsWith("text/") || type === "application/json" || type === "application/xml") {
    return "text";
  }
  // `+json` and `+xml` types (feeds, API answers) are text too.
  if (/^application\/[a-z0-9.+-]+\+(json|xml)$/.test(type)) return "text";
  return undefined;
}

function charsetOf(contentType: string | null): string {
  return /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType ?? "")?.[1] ?? "utf-8";
}

export interface WebFetchOptions {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly maxRawBytes?: number;
  /** Hostnames refused besides the local ones: MiPi's own. */
  readonly ownHosts?: readonly string[];
  /**
   * The one origin (scheme, host and port) the owner approved on a card (MIPI-119): every hop must stay on it,
   * so a redirect can't carry the address, and what it holds, to another site, to plain http, or to another port.
   */
  readonly allowedOrigin?: string;
  /** Tests only: reads the page in place of the chat's model. */
  readonly ask?: typeof askAside;
}

/** The address as given, parsed, or the reason it is never fetched: the length, a bad URL, the core rules. */
export function checkAddress(address: string, ownHosts?: readonly string[]): URL {
  if (address.length > MAX_URL_LENGTH)
    throw new Error(`The URL is longer than ${MAX_URL_LENGTH} characters.`);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new Error("That is not a URL. Give a full address, like https://example.com/page.");
  }
  const refused = refusedUrl(url, ownHosts);
  if (refused !== undefined) throw new Error(`Not fetched: ${refused}.`);
  // Never sent, so never part of what was fetched: the result names this address, which makes it one MiPi has seen, and
  // a page's own script could read the fragment once the browser opens it (MIPI-202).
  url.hash = "";
  return url;
}

/** Fetches a page by the rules: checked hosts, manual redirects, one deadline, capped body, text only. */
export async function fetchPage(address: string, options: WebFetchOptions): Promise<FetchedPage> {
  let url = checkAddress(address, options.ownHosts);
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  try {
    for (let hop = 0; ; hop++) {
      const refused = refusedUrl(url, options.ownHosts);
      if (refused !== undefined) {
        throw new Error(
          hop === 0
            ? `Not fetched: ${refused}.`
            : `Not fetched: it redirects to ${url.host}, and ${refused}.`,
        );
      }
      if (options.allowedOrigin !== undefined && url.origin !== options.allowedOrigin) {
        throw new Error(
          `Not fetched: it redirects to ${url.origin}, and the owner approved only ${options.allowedOrigin}.`,
        );
      }
      const response = await options.fetch(
        new Request(url, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "User-Agent": `mipi/${MIPI_VERSION}`,
            Accept: "text/html, text/plain;q=0.9, application/json;q=0.8, */*;q=0.1",
          },
        }),
      );
      const location = response.headers.get("Location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.body?.cancel().catch(() => undefined);
        if (hop >= MAX_REDIRECTS)
          throw new Error(`Not fetched: more than ${MAX_REDIRECTS} redirects.`);
        try {
          url = new URL(location, url);
          url.hash = "";
        } catch {
          throw new Error("Not fetched: the page redirects to an address that isn't a URL.");
        }
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`The page answered ${response.status} ${response.statusText}`.trim() + ".");
      }
      const contentType = response.headers.get("Content-Type");
      const kind = textType(contentType);
      if (kind === undefined) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Not read: the page is ${contentType ?? "of no stated type"}, not text.`);
      }
      const { bytes, cut } = await readCapped(response, options.maxRawBytes ?? MAX_RAW_BYTES);
      let decoded: string;
      try {
        decoded = new TextDecoder(charsetOf(contentType)).decode(bytes);
      } catch {
        decoded = new TextDecoder().decode(bytes);
      }
      const text = kind === "html" ? await htmlToText(decoded) : tidyText(decoded);
      return {
        url: url.toString(),
        status: response.status,
        text: clip(text, MAX_TEXT),
        links: kind === "html" ? await htmlLinks(decoded, url.toString(), MAX_LINKS) : [],
        cut: cut || text.length > MAX_TEXT,
      };
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        `Not fetched: no full answer within ${Math.round(timeoutMs / 1000)} seconds.`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function createWebFetchTool(options: WebFetchOptions): ToolRegistration {
  return {
    ...webFetchDefinition,
    label: "Web pages",
    // A GET changes nothing, so a rerun after a restart fetches again.
    replay: "safe",
    // The fragment stays here: a request never carries it.
    action: (args) => ({ kind: "open", address: String(args["url"]).trim().split("#", 1)[0]! }),
    execute: async (args, api, context) => {
      // No question: a call from before there was one, woken from its card.
      const { url, question = DEFAULT_QUESTION } = args as { url: string; question?: string };
      const address = url.trim();
      const ownHosts = [
        ...(options.ownHosts ?? []),
        ...((await api.snapshot(AgentSettings, context))?.ownHosts ?? []),
      ];
      const permission = permissionOf(api);
      const page = await fetchPage(address, {
        ...options,
        ownHosts,
        ...(permission.kind === "run" && permission.approved === true
          ? { allowedOrigin: checkAddress(address, ownHosts).origin }
          : {}),
      });
      let reply: PageAnswer;
      try {
        reply = await (options.ask ?? askAside)(api, context, {
          text: readerRequest(page, question),
          maxTokens: MAX_ANSWER_TOKENS,
        });
      } catch (error) {
        // Stopped by the owner: nothing to try again.
        if (context.abortSignal?.aborted === true) throw error;
        // Never the page itself in its place: the chat asked for an answer so that the page stays out of it.
        throw new Error(
          `The page was fetched but not read: ${error instanceof Error ? error.message : "the model request failed"}. Try again.`,
        );
      }
      const answer = { ...reply, text: withPageAddresses(reply.text, page) };
      return {
        output: [{ type: "text", text: fencedAnswer(page, answer) }],
        details: {
          url: page.url,
          status: page.status,
          characters: page.text.length,
          cut: page.cut,
        },
      };
    },
  };
}

/** The tool profiles offer, on the Worker's own `fetch`. */
export const webFetchTool = createWebFetchTool({ fetch: (request) => fetch(request) });
