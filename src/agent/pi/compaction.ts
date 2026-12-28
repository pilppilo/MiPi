// Adapted from pi-pocket src/server/compaction.ts @ 2f060f2, MIT © 2026 Tanner Middleton (see LICENSES/pi-pocket.txt)
import type { Model } from "@earendil-works/pi-ai";
import { type CompactionSettings, DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";

import type { CompactionPolicy, ModelRef } from "./shared.ts";

export { DEFAULT_COMPACTION_POLICY };

/** What `summaryReserve` reads of a model. */
export type ReserveModel = Pick<Model<never>, "provider" | "id" | "contextWindow" | "maxTokens">;

/** The most free context kept by default: compaction starts this far below the end of a large context window. */
export const RESERVE_LIMIT = 32_768;

/**
 * The free context kept for a model: room for all the output it can write, up to `RESERVE_LIMIT` and a quarter of its
 * context window, and never less than Pi Durable's default (16,384).
 *
 * It only decides when compaction starts. Up to Pi Durable 1.11.0 it also capped the summary, thinking included, at 80%
 * of itself: 13,107 tokens by default, which a long-lived conversation's summary grows past, and then every compaction
 * and every run after it failed. MiPi raised the reserve for that. From 1.12.0 the provider sizes the summary from the
 * model's limit and the context (pi #13546), so the larger reserve stays only to keep compaction starting where it did.
 */
// pi-ledger L4: larger reserve than Pi Durable's default.
export function summaryReserve(model: ReserveModel): number {
  const fallback = DEFAULT_COMPACTION_POLICY.reserveTokens;
  const output = model.maxTokens > 0 ? Math.ceil(model.maxTokens / 0.8) : RESERVE_LIMIT;
  const quarter = model.contextWindow > 0 ? Math.floor(model.contextWindow / 4) : fallback;

  return Math.max(fallback, Math.min(output, RESERVE_LIMIT, quarter));
}

/** Harness compaction settings with every listed model's own reserve, keyed `provider/modelId`. */
export function compactionSettings(
  models: readonly ReserveModel[],
  overrides?: Partial<CompactionPolicy>,
): CompactionSettings {
  // An explicit global reserve takes the place of the automatic per-model reserves.
  if (overrides?.reserveTokens !== undefined) return overrides;
  return {
    ...overrides,
    modelOverrides: Object.fromEntries(
      models.map((model) => [
        `${model.provider}/${model.id}`,
        { reserveTokens: summaryReserve(model) },
      ]),
    ),
  };
}

/** Pi Durable gives model overrides priority over generic conversation fields. */
export function conversationCompaction(
  policy: Partial<CompactionPolicy>,
  model: ModelRef | undefined,
): CompactionSettings {
  const { reserveTokens } = policy;
  if (reserveTokens === undefined || model === undefined) return policy;
  // pi-ledger L4: a bot's explicit reserve wins over MiPi's automatic reserve for its active model.
  return {
    ...policy,
    modelOverrides: { [model.provider + "/" + model.modelId]: { reserveTokens } },
  };
}

/** Defaults shown for the selected model, including MiPi's automatic reserve when enabled. */
export function compactionDefaults(
  settings: CompactionSettings,
  model: ModelRef,
): CompactionPolicy {
  const { modelOverrides, ...policy } = settings;
  return {
    ...DEFAULT_COMPACTION_POLICY,
    ...policy,
    ...modelOverrides?.[`${model.provider}/${model.modelId}`],
  };
}
