/**
 * Which held private data a call may carry beside its own host (MIPI-154), as the calling extension knows its sources
 * now. Generic: core knows only groups and source ids.
 */
export type SharePolicy = {
  /** The group the destination belongs to. */
  readonly shareGroup: string;
  /** The sources the caller counts in that group now: each by its host and id, as recorded. */
  readonly eligibleSources: readonly { readonly host: string; readonly sourceId: string }[];
};

/** Where a call goes, as `crossHost` weighs what the chat holds. */
export type CallTarget = {
  /** The caller's id for the destination (one connection of its): then only that source's own data is its own. */
  readonly targetSourceId?: string;
  readonly sharePolicy?: SharePolicy;
};
