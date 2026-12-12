/**
 * Whether the open conversation's current run is using the browser (MIPI-118 PR 3c), for Chat's "Using the browser"
 * line, and the site of the latest call that says where the tab is (`details.url`). A call counts while it runs, or
 * once it finished in the browser: a finished call says where the tab is, and one that was refused or denied (the
 * browser off, a card answered Keep off, the month's hours used) doesn't. A call parked on a card counts for nothing:
 * the card shows instead, and the browser may not even be on.
 */
import type { ApprovalSummary, ConversationSummary } from "../../protocol.ts";
import type { ToolProgress } from "./session-state.ts";

/**
 * The `browser_ask_owner` cards the Workbench's Browser answers, oldest first: every bot's, since the browser is the
 * owner's one browser. An archived conversation's card is left out: the agent refuses to answer it, so it would hold
 * the Browser's Done to a card that can't be answered, and it times out on its own.
 */
export function browserTakeoverRequests(
  approvals: readonly ApprovalSummary[],
  conversations: readonly ConversationSummary[],
): ApprovalSummary[] {
  const archived = new Set(
    conversations.flatMap(({ id, archivedAt }) => (archivedAt === undefined ? [] : [id])),
  );
  return approvals.filter(
    ({ browserRequest, conversationId }) =>
      browserRequest?.kind === "takeover" && !archived.has(conversationId),
  );
}

export interface BrowserActivity {
  /** The host the tab was last on, once a call said; absent before. */
  readonly site?: string;
}

const isBrowserTool = (name: string): boolean => name.startsWith("browser_");

/** A call's `details.url`: every call that worked in the browser reports one, and none that was refused does. */
function urlOf(details: unknown): string | undefined {
  if (details === null || typeof details !== "object" || Array.isArray(details)) return undefined;
  const url = (details as { readonly url?: unknown }).url;
  return typeof url === "string" ? url : undefined;
}

/** The host of a call's `details.url`, if it has one worth naming (not `about:blank` or an error page). */
function siteOf(details: unknown): string | undefined {
  const url = urlOf(details);
  if (url === undefined) return undefined;
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return undefined;
  }
  return parsed.host === "" ? undefined : parsed.host;
}

/** The run's browser use, or undefined when it hasn't used the browser. */
export function browserActivity(tools: readonly ToolProgress[]): BrowserActivity | undefined {
  const calls = tools.filter(
    ({ name, status, details }) =>
      isBrowserTool(name) &&
      (status === "pending" ||
        status === "running" ||
        (status === "done" && urlOf(details) !== undefined)),
  );
  if (calls.length === 0) return undefined;
  for (let index = calls.length - 1; index >= 0; index--) {
    const site = siteOf(calls[index]!.details);
    if (site !== undefined) return { site };
  }
  return {};
}
