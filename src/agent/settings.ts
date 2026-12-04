/**
 * Settings of this agent that its tasks read, stored in its own session rather than in module state, so every agent
 * (and every test harness) has its own. The Durable Object seeds binding-backed settings on open and saves owner edits.
 */
import type { CompactionPolicy, ModelRef, ModelThinkingLevel } from "./pi/shared.ts";
import { AgentDoc, configure, type ConversationId, type Tx, defineDoc } from "./pi/durable.ts";
import { clampThinkingLevel, type Api, type Model } from "./pi/models.ts";
import { conversationCompaction } from "./pi/compaction.ts";

export type ModelDefaults = {
  defaultModel?: ModelRef;
  defaultThinkingLevel?: ModelThinkingLevel;
  compaction?: Partial<CompactionPolicy>;
};

export const DEFAULT_THINKING_LEVEL: ModelThinkingLevel = "low";

export const AGENT_SETTINGS_KIND = "app.settings";

export const AgentSettings = defineDoc<
  ModelDefaults & {
    timeZone?: string;
    /** The profiles' tool lists when every conversation was last given its profile's tools (`syncProfileTools`). */
    profileTools?: string;
    /** The model catalog when conversations were last moved off retired models (`replaceRetiredModels`, MIPI-105). */
    modelCatalog?: string;
    /**
     * The hostnames this agent was reached on (web, Telegram, relay), newest last: `web_fetch` refuses them, so a page
     * can't make MiPi fetch itself (its Access login, its open routes). Recorded by the Durable Object as requests arrive.
     */
    ownHosts?: string[];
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
