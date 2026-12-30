/**
 * Settings of this agent that its tasks read, stored in its own session rather than in module state, so every agent
 * (and every test harness) has its own. The Durable Object seeds binding-backed settings on open and saves owner edits.
 */
import type { CompactionPolicy, ModelRef, ModelThinkingLevel } from "./pi/shared.ts";
import { AgentDoc, configure, type ConversationId, type Tx, defineDoc } from "./pi/durable.ts";
import { clampThinkingLevel, type Api, type Model } from "./pi/models.ts";
import { conversationCompaction } from "./pi/compaction.ts";
import { ownerName } from "../lib/identity.ts";

export type ModelDefaults = {
  defaultModel?: ModelRef;
  defaultThinkingLevel?: ModelThinkingLevel;
  compaction?: Partial<CompactionPolicy>;
};

export type AgentDefaults = ModelDefaults & {
  ownerName?: string;
  /** Names the owner's older messages are stamped with, so a rename never makes them someone else's. */
  pastOwnerNames?: string[];
  timeZone?: string;
};

/** Saves the owner's new name and remembers the one their messages carried until now. */
export function renameOwner(settings: AgentDefaults, current: string, next: string): void {
  settings.ownerName = next;
  if (current === next) return;
  const past = settings.pastOwnerNames ?? [];
  if (!past.includes(current)) settings.pastOwnerNames = [...past, current];
}

/** Every name the owner's messages are stamped with. */
export const ownerNames = (
  settings: Readonly<AgentDefaults>,
  legacy: string | undefined,
): readonly string[] => [
  ownerName(settings.ownerName ?? legacy),
  ...(settings.pastOwnerNames ?? []),
];

export const DEFAULT_THINKING_LEVEL: ModelThinkingLevel = "low";

export const AGENT_SETTINGS_KIND = "app.settings";

export const AgentSettings = defineDoc<
  AgentDefaults & {
    /** The profiles' tool lists when every conversation was last given its profile's tools (`syncProfileTools`). */
    profileTools?: string;
    /** The model catalog when conversations were last moved off retired models (`replaceRetiredModels`, MIPI-105). */
    modelCatalog?: string;
    /**
     * The hostnames this agent was reached on (web, Telegram, relay), newest last: `web_fetch` refuses them, so a page
     * can't make MiPi fetch itself (its Access login, its open routes). Recorded by the Durable Object as requests arrive.
     */
    ownHosts?: string[];
    /**
     * The web address (scheme, host and port) the owner last reached this agent on from a browser. A tool that runs
     * from chat or Telegram, with no request of its own, builds a link back to MiPi from it (an OAuth return address).
     * Recorded by the Durable Object from web requests only. Absent until the owner first opens MiPi on the web.
     */
    ownOrigin?: string;
  }
>({
  kind: AGENT_SETTINGS_KIND,
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/** How many hostnames are kept: a lane has one or two (workers.dev, a custom domain). */
export const OWN_HOSTS_KEPT = 8;

/** A hostname as `web_fetch` compares it: lowercase, without trailing dots. */
export const normalHost = (host: string): string => host.toLowerCase().replace(/\.+$/, "");

/** `hosts` with `host` added (or moved to the end), at most `OWN_HOSTS_KEPT`. Undefined when nothing changes. */
export function withOwnHost(
  hosts: readonly string[] | undefined,
  host: string,
): string[] | undefined {
  const normal = normalHost(host);
  if (normal.length === 0) return undefined;
  const current = hosts ?? [];
  if (current.includes(normal)) return undefined;
  return [...current, normal].slice(-OWN_HOSTS_KEPT);
}

/**
 * The origin to keep after a web request reached this agent on `origin`: an `https:` one is never replaced by an
 * `http:` one (a local proxy), otherwise the newest wins. Undefined when nothing changes or the origin isn't a web one.
 */
export function withOwnOrigin(current: string | undefined, origin: string): string | undefined {
  const parsed = URL.parse(origin);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return undefined;
  }
  const next = parsed.origin;
  if (next === current) return undefined;
  if (parsed.protocol === "http:" && current?.startsWith("https:") === true) return undefined;
  return next;
}

/** Set the model and clamp the selected or existing effort in the same transaction, whichever door asked. */
export async function configureModel(
  tx: Tx,
  id: ConversationId,
  model: Model<Api>,
  thinkingLevel?: ModelThinkingLevel,
): Promise<void> {
  const current = await tx.doc(AgentDoc, id);
  const ref = { provider: model.provider, modelId: model.id };
  const compaction = current.compaction;
  await configure(tx, id, {
    model: ref,
    thinkingLevel: clampThinkingLevel(model, thinkingLevel ?? current.thinkingLevel ?? "off"),
    ...(compaction?.reserveTokens === undefined
      ? {}
      : { compaction: conversationCompaction(compaction, ref) }),
  });
}
