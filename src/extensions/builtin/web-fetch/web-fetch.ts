/**
 * `web_fetch` (M8): reads one web page and gives the model its text, fenced as data. Only public `http(s)` hosts are
 * fetched: IP literals, local and internal names, single-label hosts and URLs with credentials are refused, on the
 * first request and on every redirect, which is followed by hand (at most `MAX_REDIRECTS`). One deadline covers every
 * hop and the body; the raw body is read up to `MAX_RAW_BYTES`, and the text given to the model up to `MAX_TEXT`.
 *
 * A page can say anything, so what it says reaches the model between `<fetched>` tags it can't close, and its
 * extension declares it untrusted, so `remember` refuses in a run that fetched (`src/agent/untrusted.ts`).
 */
import type { ToolRegistration } from "../../../agent/pi/durable.ts";
import { clip } from "../../../lib/fence.ts";
import { htmlToText, tidyText } from "../../../lib/html-text.ts";
import { MIPI_VERSION } from "../../../version.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import {
  ApprovalSummaryDoc,
  awaitApproval,
  CARD_REASON,
  clipForCard,
} from "../../../agent/approvals.ts";
import { describeOrigins, readOrigins } from "../../../agent/egress-lock.ts";
import {
  FETCH_TIMEOUT_MS,
  MAX_RAW_BYTES,
  MAX_REDIRECTS,
  readCapped,
  refusedUrl,
} from "../../../agent/outbound.ts";
import { fencedPage, type FetchedPage } from "./fenced.ts";
import { MAX_TEXT, MAX_URL_LENGTH, webFetchDefinition } from "./definition.ts";

export { fencedPage, type FetchedPage } from "./fenced.ts";
export { MAX_TEXT, MAX_URL_LENGTH, WEB_FETCH_TOOL_NAME } from "./definition.ts";
// The URL rules and limits live in core since COD-255, shared with the vault; re-exported so callers keep one import.
export {
  FETCH_TIMEOUT_MS,
  MAX_RAW_BYTES,
  MAX_REDIRECTS,
  refusedUrl,
} from "../../../agent/outbound.ts";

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
   * The one origin (scheme, host and port) the owner approved (MIPI-119, the egress lock): every hop must stay on it,
   * so a redirect can't carry the address, and what it holds, to another site, to plain http, or to another port.
   */
  readonly allowedOrigin?: string;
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

/** Why a fetch asks while the chat holds private data (MIPI-119). */
export const EGRESS_LOCK_REASON =
  "This chat holds data read with a vault secret or site login. A web address can carry that data out, even to the same site. Approve only if you expected this page.";

/** What the card names: the host and path, never the query, which is where data would ride. */
function describeFetch(url: unknown): string {
  const parsed = typeof url === "string" ? URL.parse(url.trim()) : null;
  return parsed === null
    ? "Fetch a web page"
    : `Fetch ${clipForCard(parsed.host + parsed.pathname)}${parsed.search === "" ? "" : " (with a query)"}`;
}

export function createWebFetchTool(options: WebFetchOptions): ToolRegistration {
  return {
    ...webFetchDefinition,
    label: "Web pages",
    // A GET changes nothing, so a rerun after a restart fetches again.
    replay: "safe",
    // The egress lock (MIPI-119): asks only while the chat holds private data; otherwise a fetch goes as before.
    approval: {
      kind: "self",
      describe: (args) => ({ summary: describeFetch(args["url"]), reason: EGRESS_LOCK_REASON }),
    },
    execute: async (args, api, context) => {
      const { url } = args as { url: string };
      const address = url.trim();
      const ownHosts = [
        ...(options.ownHosts ?? []),
        ...((await api.snapshot(AgentSettings, context))?.ownHosts ?? []),
      ];
      let allowedOrigin: string | undefined;
      if (api.wake !== undefined) {
        // Woken from the park below: the owner answered this call, or the time ran out.
        const step = await awaitApproval(api, context);
        switch (step.kind) {
          case "approved":
            allowedOrigin = checkAddress(address, ownHosts).origin;
            break;
          case "refused":
            return step.result;
          case "park":
            return step.park;
          default: {
            const _: never = step;
            throw new Error("Unknown approval step");
          }
        }
      } else {
        // Refused before any card: the owner is never asked about an address that can't be fetched.
        checkAddress(address, ownHosts);
        const locked = await api.commit(async (tx) => {
          const origins = await readOrigins(tx, api.conversationId);
          if (origins.length === 0) return false;
          const card = await tx.doc(ApprovalSummaryDoc, api.taskId);
          card.summary = `${describeFetch(address)}. This chat holds private data from ${describeOrigins(origins)}.`;
          card.reasonCode = CARD_REASON.privateData;
          return true;
        }, context);
        if (locked) {
          const step = await awaitApproval(api, context);
          if (step.kind === "park") return step.park;
          throw new Error("Not fetched: the owner's approval could not be asked for.");
        }
      }
      const page = await fetchPage(address, {
        ...options,
        ownHosts,
        ...(allowedOrigin === undefined ? {} : { allowedOrigin }),
      });
      return {
        output: [{ type: "text", text: fencedPage(page) }],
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
