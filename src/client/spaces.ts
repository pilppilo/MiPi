/**
 * Spaces (COD-249, D · Spaces): the app's navigation. The drawer, the sidebar and (on a phone) the bottom tabs list
 * the same spaces. Each space names the capabilities it needs (COD-246), and shows only when the agent advertises
 * them: an agent without them has one space fewer, never a broken screen. Chat needs nothing; it is the door itself.
 */

export type SpaceId = "chat" | "workbench";

export interface Space {
  readonly id: SpaceId;
  readonly label: string;
  /** One line on what it shows, for the drawer and screen readers. */
  readonly summary: string;
}

const SPACES: readonly (Space & { readonly requires: readonly string[] })[] = [
  { id: "chat", label: "Chat", summary: "Talk to the bot", requires: [] },
  {
    id: "workbench",
    label: "Workbench",
    summary: "What the bot is doing, waiting on, and the other bots",
    requires: ["activity"],
  },
];

/** The spaces this agent can back, in their order. Chat always. */
export function availableSpaces(capabilities: ReadonlySet<string>): readonly Space[] {
  return SPACES.filter(({ requires }) => requires.every((id) => capabilities.has(id))).map(
    ({ id, label, summary }) => ({ id, label, summary }),
  );
}

/** The space to show: the one chosen if this agent still backs it, otherwise Chat. */
export const shownSpace = (chosen: SpaceId, spaces: readonly Space[]): SpaceId =>
  spaces.some(({ id }) => id === chosen) ? chosen : "chat";

/** `?space=<id>` on the page: a link straight into a space. Anything unknown, or nothing, is Chat. */
export function spaceFromSearch(search: string): SpaceId {
  const named = new URLSearchParams(search).get("space");
  return SPACES.find(({ id }) => id === named)?.id ?? "chat";
}

/** What the Workbench shows (MIPI-118 PR 3c): the bot's activity, or the browser where its work happens. */
export type WorkbenchView = "activity" | "browser";

/** `&view=browser` on the page: a link straight to the Workbench's Browser. Anything else is the activity. */
export const workbenchViewFromSearch = (search: string): WorkbenchView =>
  new URLSearchParams(search).get("view") === "browser" ? "browser" : "activity";

/**
 * The page's query once it shows `space` (and, in the Workbench, `view`): the rest of `search` (the conversation) is
 * kept. Chat and the activity are the defaults, so they leave no `space` or `view` behind, and nothing at all leaves
 * no query: the caller then links to the bare path.
 */
export function spaceSearch(search: string, space: SpaceId, view: WorkbenchView): string {
  const params = new URLSearchParams(search);
  if (space === "chat") params.delete("space");
  else params.set("space", space);
  if (space === "workbench" && view === "browser") params.set("view", "browser");
  else params.delete("view");
  const query = params.toString();
  return query.length === 0 ? "" : `?${query}`;
}

/** The link to a conversation in a space. Chat is the default, so its links stay bare. */
export const conversationHref = (
  conversationId: number,
  space: SpaceId,
  view: WorkbenchView = "activity",
): string =>
  space === "chat"
    ? `?conversation=${conversationId}`
    : `?conversation=${conversationId}&space=${space}${space === "workbench" && view === "browser" ? "&view=browser" : ""}`;
