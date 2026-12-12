/**
 * Reviewing a refresh before its tools are kept (MIPI-139, slice 3). A service can change a tool's description or
 * arguments at any time, and a tool set to Allow would then run, changed, without a card. So a refresh that finds tools
 * added, removed or changed keeps nothing: it shows the owner what changed and waits for Accept or Discard.
 *
 * A review waiting for its answer lives in memory only, for ten minutes, under a random single-use token bound to the
 * plug, its address and sign-in, and the tools kept when it was made. An evicted object forgets it: the owner refreshes
 * again. Nothing in it is a secret: tool names, descriptions and schemas, as the service wrote them.
 */
import {
  MAX_SHOWN_DESCRIPTION,
  type PlugConfig,
  type PlugToolChange,
  type PlugToolSummary,
} from "../../../lib/plugs.ts";
import { toolPermission } from "./rules.ts";
import type { CachedTool } from "./state.ts";

/** How long the owner has to accept a review. */
export const REVIEW_TTL_MS = 10 * 60_000;

export type ToolDiff = {
  readonly added: readonly (PlugToolSummary & {
    readonly allowed: boolean;
    readonly publicWrite?: true;
  })[];
  readonly removed: readonly string[];
  readonly changed: readonly PlugToolChange[];
  readonly unchanged: number;
};

const shown = (text: string): string =>
  text.length <= MAX_SHOWN_DESCRIPTION ? text : `${text.slice(0, MAX_SHOWN_DESCRIPTION - 1)}…`;

/**
 * What changed between the tools kept and the ones a server lists now, and which of them run without asking. A new
 * tool the directory names as writing somewhere public is flagged (MIPI-154), so the owner can set it to Ask first.
 */
export function diffTools(
  plug: Pick<PlugConfig, "permission" | "toolPermissions">,
  before: readonly CachedTool[],
  after: readonly CachedTool[],
  publicWriteTools: readonly string[] = [],
): ToolDiff {
  const old = new Map(before.map((tool) => [tool.name, tool]));
  const now = new Set(after.map(({ name }) => name));
  const allowed = (name: string) => toolPermission(plug, name) === "allow";
  const changed: PlugToolChange[] = [];
  let unchanged = 0;
  for (const tool of after) {
    const was = old.get(tool.name);
    if (was === undefined) continue;
    const description = was.description !== tool.description;
    const schemaChanged = was.inputSchema !== tool.inputSchema;
    if (!description && !schemaChanged) {
      unchanged += 1;
      continue;
    }
    changed.push({
      name: tool.name,
      ...(description
        ? { description: { before: shown(was.description), after: shown(tool.description) } }
        : {}),
      schemaChanged,
      allowed: allowed(tool.name),
    });
  }
  return {
    added: after
      .filter(({ name }) => !old.has(name))
      .map(({ name, description }) => ({
        name,
        description: shown(description),
        allowed: allowed(name),
        ...(publicWriteTools.includes(name) ? { publicWrite: true as const } : {}),
      })),
    removed: before.filter(({ name }) => !now.has(name)).map(({ name }) => name),
    changed,
    unchanged,
  };
}

/** Whether a diff found anything to review. */
export const hasChanges = (diff: ToolDiff): boolean =>
  diff.added.length > 0 || diff.removed.length > 0 || diff.changed.length > 0;

/** A refresh waiting for the owner's answer. */
export type Review = {
  readonly plugId: string;
  /** The plug as it was refreshed: accepted only while it is still at this address with this sign-in. */
  readonly url: string;
  readonly auth: string;
  /** The tools kept when the review was made, as JSON: accepted only while they still are. */
  readonly base: string;
  readonly tools: readonly CachedTool[];
  readonly protocolVersion: string;
  readonly dropped: number;
  readonly more: boolean;
  readonly expiresAt: number;
};

const reviews = new Map<string, Review>();

const token = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))
    .replaceAll("+", "-")
    .replaceAll("/", "_");

/** The token form a client may send: anything else is refused before the store is read. */
export const REVIEW_TOKEN = /^[A-Za-z0-9_-]{32}$/;

/** Keeps a review and returns its token. A plug has one review at a time: a newer refresh replaces an older one. */
export function putReview(review: Review): string {
  forgetReviews(review.plugId);
  const id = token();
  reviews.set(id, review);
  return id;
}

/** Takes a review, once: gone whether it is still on time or not. */
export function takeReview(id: string, now: number): Review | undefined {
  const review = reviews.get(id);
  reviews.delete(id);
  return review === undefined || review.expiresAt <= now ? undefined : review;
}

/** Drops a plug's waiting reviews (the plug was removed, moved, or the owner discarded one). */
export function forgetReviews(plugId: string): void {
  for (const [id, review] of reviews) if (review.plugId === plugId) reviews.delete(id);
}

/**
 * A plug's tool settings once a review is accepted: a removed tool's setting goes (should the service bring it back,
 * it starts on the default), and when the owner asks, a changed tool that was allowed goes back to Ask first.
 */
export function acceptedPermissions(
  plug: Pick<PlugConfig, "permission" | "toolPermissions">,
  tools: readonly CachedTool[],
  changed: readonly PlugToolChange[],
  askChanged: boolean,
  /** New tools from the review: an allowed one that writes somewhere public goes to Ask first (MIPI-154). */
  askAdded: ToolDiff["added"] = [],
): PlugConfig["toolPermissions"] {
  const kept = new Set(tools.map(({ name }) => name));
  const next = Object.fromEntries(
    Object.entries(plug.toolPermissions).filter(([name]) => kept.has(name)),
  );
  // Defined, not assigned: a plain assignment to a key such as `__proto__` would set the prototype instead.
  const askFor = (name: string) =>
    Object.defineProperty(next, name, {
      value: "ask",
      enumerable: true,
      writable: true,
      configurable: true,
    });
  if (askChanged) {
    for (const { name, allowed } of changed) if (allowed) askFor(name);
  }
  for (const { name, allowed, publicWrite } of askAdded) {
    if (allowed && publicWrite === true && kept.has(name)) askFor(name);
  }
  return next;
}
