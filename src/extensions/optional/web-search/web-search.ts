/**
 * `web_search` (MIPI-145): one query, a short ranked list of results, fenced as data. The backends are whichever of
 * Exa, Tavily, TinyFish and SearXNG the lane's bindings configure, tried in order (`WEB_SEARCH_PROVIDERS` can change
 * it): a quota, rate limit, refused key, outage, timeout or redirect moves on to the next, and each move is logged.
 *
 * A query can carry data out as a URL can, so it follows `web_fetch`'s egress lock (MIPI-119): while the chat holds
 * data read with a vault secret or site login, every search asks the owner first. Settings and the query are checked
 * before that card, so the owner is never asked about a search that can't run.
 */
import type { ToolRegistration } from "../../../agent/pi/durable.ts";
import type { ReadEnv } from "../../../agent/pi/models.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import { ApprovalSummaryDoc, awaitApproval, clipForCard } from "../../../agent/approvals.ts";
import { connectorsOf, diagOf } from "../../../agent/connectors.ts";
import { describeOrigins, readOrigins } from "../../../agent/egress-lock.ts";
import type { NoRedirectFetcher } from "../../../lib/fetch-no-redirect.ts";
import { clampCount, MAX_QUERY_LENGTH, webSearchDefinition } from "./definition.ts";
import { fencedResults } from "./fenced.ts";
import {
  type ConfiguredProvider,
  describeFailure,
  failureStatus,
  PROVIDER_LABELS,
  readSearchConfig,
  type SearchConfig,
  searchProvider,
  SETUP_BINDINGS,
} from "./providers.ts";

export const DIAG_SOURCE = "ext:web-search";

/** Why a search asks while the chat holds private data (MIPI-119). */
export const SEARCH_LOCK_REASON =
  "This chat holds data read with a vault secret or site login. A search query can carry that data out to the search service. Approve only if you expected this search.";

export interface WebSearchOptions {
  readonly fetch?: NoRedirectFetcher;
  readonly timeoutMs?: number;
  /** Tests only: the bindings, in place of the agent's (`Connectors.readEnv`). */
  readonly readEnv?: ReadEnv;
}

/** What the card names: the query, clipped. */
function describeSearch(query: unknown): string {
  return typeof query === "string" && query.trim() !== ""
    ? `Search the web for "${clipForCard(query.trim().replace(/\s+/g, " "))}"`
    : "Search the web";
}

/** The query as given, trimmed, or the reason it is never sent. */
function checkQuery(query: unknown): string {
  const trimmed = typeof query === "string" ? query.trim() : "";
  if (trimmed === "") throw new Error("Give a search query.");
  if (trimmed.length > MAX_QUERY_LENGTH) {
    throw new Error(`The query is longer than ${MAX_QUERY_LENGTH} characters.`);
  }
  return trimmed;
}

export function createWebSearchTool(options: WebSearchOptions = {}): ToolRegistration {
  return {
    ...webSearchDefinition,
    label: "Web search",
    // A search changes nothing, so a rerun after a restart searches again.
    replay: "safe",
    // The egress lock (MIPI-119): asks only while the chat holds private data; otherwise a search goes straight out.
    approval: {
      kind: "self",
      describe: (args) => ({ summary: describeSearch(args["query"]), reason: SEARCH_LOCK_REASON }),
    },
    execute: async (args, api, context) => {
      const { query: asked, count: wanted } = args as { query: unknown; count?: unknown };
      const query = checkQuery(asked);
      const count = clampCount(wanted);
      const diag = diagOf(api.registry);
      const readEnv = options.readEnv ?? connectorsOf(api.registry).readEnv;
      // Read when it is used: before the card (to refuse a search that can't run) and again once the owner approved,
      // since a deploy in between can change the bindings. The owner's answer is honoured first.
      const settings = async () =>
        readSearchConfig(readEnv, (await api.snapshot(AgentSettings, context))?.ownHosts ?? []);
      let config: SearchConfig | undefined;
      if (api.wake !== undefined) {
        // Woken from the park below: the owner answered this call, or the time ran out.
        const step = await awaitApproval(api, context);
        switch (step.kind) {
          case "approved":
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
        // Refused before any card: the owner is never asked about a search that can't run.
        config = usable(await settings(), diag);
        const locked = await api.commit(async (tx) => {
          const origins = await readOrigins(tx, api.conversationId);
          if (origins.length === 0) return false;
          (await tx.doc(ApprovalSummaryDoc, api.taskId)).summary =
            `${describeSearch(query)}. This chat holds private data from ${describeOrigins(origins)}.`;
          return true;
        }, context);
        if (locked) {
          const step = await awaitApproval(api, context);
          if (step.kind === "park") return step.park;
          throw new Error("Not searched: the owner's approval could not be asked for.");
        }
      }
      config ??= usable(await settings(), diag);
      // Once per search that runs: a parked call logs its ignored settings when it runs, not when it asks.
      noteIgnored(config, diag);

      const tried: string[] = [];
      for (const [index, provider] of config.providers.entries()) {
        const outcome = await searchProvider(provider, query, count, options);
        if (outcome.kind === "ok") {
          return {
            output: [{ type: "text", text: fencedResults(query, outcome.results) }],
            details: {
              provider: provider.name,
              results: outcome.results.length,
              ...(tried.length === 0 ? {} : { failedOver: tried.length }),
            },
          };
        }
        tried.push(describeFailure(provider.name, outcome.failure));
        logFallback(diag, provider, outcome.failure, config.providers[index + 1]);
      }
      throw new Error(`Web search failed on every provider: ${tried.join("; ")}.`);
    },
  };
}

function noteIgnored(config: SearchConfig, diag: ReturnType<typeof diagOf>): void {
  for (const reason of config.ignored) {
    diag.emit({
      level: "warn",
      source: DIAG_SOURCE,
      kind: "web_search.setting_ignored",
      outcome: "refused",
      summary: `A web search setting was ignored: ${reason}`,
    });
  }
}

/** The settings, or the refusal that says what to set: logged once, with the settings it ignored. */
function usable(config: SearchConfig, diag: ReturnType<typeof diagOf>): SearchConfig {
  if (config.providers.length > 0) return config;
  noteIgnored(config, diag);
  const excluded = config.excluded.map((name) => PROVIDER_LABELS[name]);
  throw new Error(
    excluded.length > 0
      ? `Web search isn't usable on this MiPi: WEB_SEARCH_PROVIDERS leaves out every configured provider (${excluded.join(", ")}).`
      : `Web search isn't set up on this MiPi: the owner needs to set one of ${SETUP_BINDINGS.join(", ")}.` +
          (config.ignored.length > 0 ? ` Ignored: ${config.ignored.join("; ")}.` : ""),
  );
}

const statusDetail = (status: number | undefined) => (status === undefined ? {} : { status });

function logFallback(
  diag: ReturnType<typeof diagOf>,
  provider: ConfiguredProvider,
  failure: Parameters<typeof describeFailure>[1],
  next: ConfiguredProvider | undefined,
): void {
  diag.emit({
    level: "warn",
    source: DIAG_SOURCE,
    kind: "web_search.fallback",
    outcome: next === undefined ? "fault" : "retry",
    summary:
      `${describeFailure(provider.name, failure)}` +
      (next === undefined ? "; no provider left" : `; trying ${PROVIDER_LABELS[next.name]}`),
    detail: {
      provider: provider.name,
      failure: failure.kind,
      ...statusDetail(failureStatus(failure)),
    },
  });
}

/** The tool profiles offer, on the Worker's own `fetch` and the agent's bindings. */
export const webSearchTool = createWebSearchTool();
