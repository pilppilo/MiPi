/**
 * What Settings → Usage shows (MIPI-82), as plain functions of the readout: provider names, the all-time rows grouped
 * by provider, the cache hit rate and the number formats. The hold lines are here too, since the chat header shows the
 * same ones. The section's component (`SettingsUsageSection.tsx`) only renders these.
 */
import type {
  ModelUsageRow,
  Options,
  ProviderUsage,
  SessionHolds,
  UsageCounters,
  UsageReadout,
} from "../protocol.ts";
import { modelOptions } from "./models-settings.ts";

/** One line on what holds MiPi now. */
export interface HoldNotice {
  readonly key: string;
  readonly text: string;
}

const SPEND_CAP_HOLD = "Daily spend cap reached: reminders and bot work stop until tomorrow";

/** Why reminders and bot work stop for the round cap, or undefined while it has room. */
export function roundCapNotice(runs: UsageReadout["runs"]): HoldNotice | undefined {
  if (runs.cap === 0) {
    return { key: "run-cap", text: "Reminders and bot work are paused: the daily round cap is 0." };
  }
  return runs.used >= runs.cap
    ? {
        key: "run-cap",
        text: "Daily round cap reached: reminders and bot work stop until tomorrow.",
      }
    : undefined;
}

/**
 * What holds MiPi, one line each, with no figures. A provider's limit speaks for itself when it has a line. The chat
 * also says where to raise a cap; Settings → Usage (`place`) is that page.
 */
export function holdNotices(
  holds: SessionHolds | undefined,
  place: "chat" | "usage" = "chat",
): HoldNotice[] {
  const limits = (holds?.limits ?? []).map(({ provider, text }) => ({
    key: `limit:${provider}`,
    text,
  }));
  const held = holds?.held;
  switch (held) {
    case undefined:
      return limits;
    case "paused":
      return [{ key: held, text: "MiPi is paused." }, ...limits];
    case "spend-cap":
      return [
        {
          key: held,
          text: `${SPEND_CAP_HOLD}${place === "usage" ? "" : ", unless you raise it in Settings → Usage"}.`,
        },
        ...limits,
      ];
    case "provider-limit":
      return limits.length > 0
        ? limits
        : [{ key: held, text: "A provider's usage limit is reached." }];
    default: {
      const _: never = held;
      return limits;
    }
  }
}

/**
 * A provider's name: as configured now (on, off or built in), else as its own usage names it, else its id. Usage
 * outlives its provider, so a deleted one shows its id. A record that named none is "Unknown".
 */
export function providerLabel(
  id: string,
  options: Options | undefined,
  providers: readonly ProviderUsage[],
): string {
  if (id === "") return "Unknown";
  const known = modelOptions(options);
  const choice = [
    ...(known?.providers ?? []),
    ...(known?.builtinProviders ?? []),
    ...(known?.disabledCustomProviders ?? []),
  ].find((provider) => provider.id === id);
  return choice?.name ?? providers.find(({ provider }) => provider === id)?.label ?? id;
}

export interface UsageGroup {
  readonly provider: string;
  readonly label: string;
  readonly rows: readonly ModelUsageRow[];
  readonly totalTokens: number;
  readonly cost: number;
  /** Every row of it is a model with no known price. */
  readonly unpriced: boolean;
}

/** The all-time rows by provider, in the order the agent sent them. */
export function groupByProvider(
  models: readonly ModelUsageRow[],
  options: Options | undefined,
  providers: readonly ProviderUsage[],
): UsageGroup[] {
  return [...Map.groupBy(models, ({ provider }) => provider)].map(([provider, rows]) => ({
    provider,
    label: providerLabel(provider, options, providers),
    rows,
    totalTokens: rows.reduce((sum, row) => sum + row.totalTokens, 0),
    cost: rows.reduce((sum, row) => sum + row.cost, 0),
    unpriced: rows.every((row) => row.unpriced === true),
  }));
}

/**
 * How much of the prompt came from the provider's cache, the measure COD-166 keeps high: `62%`, or a dash with no
 * prompt. `cacheWrite1h` is already part of `cacheWrite`.
 */
export function formatCacheHit({
  input,
  cacheRead,
  cacheWrite,
}: Pick<UsageCounters, "input" | "cacheRead" | "cacheWrite">): string {
  const prompt = input + cacheRead + cacheWrite;
  return prompt === 0 ? "—" : formatPercent((cacheRead / prompt) * 100);
}

export const formatPercent = (percent: number): string => `${Math.round(percent)}%`;

export const formatTokens = (tokens: number): string => tokens.toLocaleString();

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Dollars and cents; a cost too small for a cent says so rather than reading as free. */
export const formatCost = (cost: number): string =>
  cost > 0 && cost < 0.01 ? "<$0.01" : dollars.format(cost);

/** A model's or a provider's cost, or that no price is known: $0.00 would read as free (MIPI-189). */
export const formatRowCost = (row: {
  readonly cost: number;
  readonly unpriced?: boolean;
}): string => (row.unpriced === true ? "No price" : formatCost(row.cost));
