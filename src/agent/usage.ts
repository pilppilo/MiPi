/**
 * The usage readout (M9), the same for every door that shows it: the web's Settings → Usage and the admin status.
 * One pass over every conversation's `pi.usage` gives both today's spend measure and the all-time breakdown by model
 * and tool (MIPI-81); each provider's own figures are added where MiPi can read them (`providers.ts`). What holds
 * MiPi now (`readHolds`) reads no usage at all, so every session snapshot can carry it.
 */
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import type { Harness, Tx } from "./pi/durable.ts";
import { runCap } from "./gates.ts";
import {
  type ConversationUsage,
  holdOf,
  measureSpend,
  scanUsage,
  Spend,
  spentToday,
  usageCost,
} from "./spend.ts";
import { activeLimits, limitText, ProviderLimits } from "./limits.ts";
import { AgentSettings } from "./settings.ts";
import type { ProviderUsageCache } from "./providers.ts";
import { ownerTimeZone } from "../lib/when.ts";
import { capDay } from "../lib/cap-day.ts";
import type {
  HoldReason,
  ModelUsageRow,
  ProviderLimitNotice,
  SessionHolds,
  ToolUsageRow,
  UsageCounters,
  UsageReadout,
} from "../protocol.ts";

/** What holds MiPi now: paused, the spend cap, or a provider's limit. Reads no conversation's usage and no provider. */
async function holdsIn(
  tx: Tx,
  now: number,
): Promise<{ held?: HoldReason; limits: readonly ProviderLimitNotice[] }> {
  const spend = await tx.doc(Spend);
  const active = activeLimits(await tx.doc(ProviderLimits), now);
  const zone = (await tx.doc(AgentSettings)).timeZone;
  const limits = active.map(({ provider, entry }) => ({
    provider,
    label: entry.label,
    ...(entry.resetAt === undefined ? {} : { resetAt: entry.resetAt }),
    text: limitText({ kind: "usage", label: entry.label }, entry, zone),
  }));
  const held = holdOf(spend, now, zone) ?? (limits.length > 0 ? "provider-limit" : undefined);
  return { ...(held === undefined ? {} : { held }), limits };
}

/**
 * What holds MiPi now, for a session snapshot: undefined when nothing does. Spend as last measured, so it writes
 * nothing; the doors' own work measures as it decides.
 */
export async function readHolds(tx: Tx, now: number): Promise<SessionHolds | undefined> {
  const { held, limits } = await holdsIn(tx, now);
  if (held === undefined && limits.length === 0) return undefined;
  return { ...(held === undefined ? {} : { held }), ...(limits.length === 0 ? {} : { limits }) };
}

/**
 * What holds the open sockets were last sent, so a spend or limit commit sends a snapshot only when the holds change
 * (MIPI-81). It must stay true for every open socket: a stale value would drop the next change to the same holds.
 */
export class SessionHoldsTracker {
  /** JSON of the holds every open socket was last sent; unknown until a socket is sent any. */
  #sent: string | undefined;

  /**
   * A socket connected and is sent `holds`. The only open socket sets what was sent outright. With others open, holds
   * that changed since they were sent (time passed a reset, say) go to every socket: `"all"`.
   */
  connected(holds: SessionHolds | undefined, alone: boolean): "socket" | "all" {
    const json = JSON.stringify(holds ?? null);
    const target = alone || json === this.#sent ? "socket" : "all";
    this.#sent = json;
    return target;
  }

  /** Whether a commit's holds differ from what the open sockets hold, so every socket needs a snapshot. */
  changed(holds: SessionHolds | undefined): boolean {
    return JSON.stringify(holds ?? null) !== this.#sent;
  }

  /** Every open socket was just sent `holds`. */
  sent(holds: SessionHolds | undefined): void {
    this.#sent = JSON.stringify(holds ?? null);
  }

  /** Every socket closed (maintenance): the next open starts from its first socket. */
  reset(): void {
    this.#sent = undefined;
  }
}

type Counters = { -readonly [K in keyof UsageCounters]: UsageCounters[K] };

/** One stored `pi.usage` bucket entry: pi-ai's `Usage` as JSON. */
type StoredUsage = ConversationUsage["models"][string];

/** Stored data: a counter a provider left out or garbled adds nothing. */
const counted = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;

const emptyCounters = (): Counters => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: 0,
});

function addCounters(sum: Counters, entry: StoredUsage): void {
  sum.input += counted(entry.input);
  sum.output += counted(entry.output);
  sum.cacheRead += counted(entry.cacheRead);
  sum.cacheWrite += counted(entry.cacheWrite);
  // Optional counters appear once any entry reports them, as pi-ai's own sums do. Image output is left out: MiPi
  // makes no images.
  if (entry.cacheWrite1h !== undefined) {
    sum.cacheWrite1h = (sum.cacheWrite1h ?? 0) + counted(entry.cacheWrite1h);
  }
  if (entry.reasoning !== undefined)
    sum.reasoning = (sum.reasoning ?? 0) + counted(entry.reasoning);
  sum.totalTokens += counted(entry.totalTokens);
  sum.cost += counted(entry.cost.total);
}

/**
 * A `pi.usage` model key, `provider/modelId`, split at the first `/`: a model id may hold more (OpenRouter's
 * `anthropic/claude-sonnet-4`, say). A key with none, or with nothing after it, names no provider: the model keeps
 * the whole key, so the wire never carries an empty model id.
 */
export function splitModelKey(key: string): { provider: string; modelId: string } {
  const slash = key.indexOf("/");
  return slash === -1 || slash === key.length - 1
    ? { provider: "", modelId: key }
    : { provider: key.slice(0, slash), modelId: key.slice(slash + 1) };
}

const isZero = (row: UsageCounters): boolean =>
  row.input === 0 &&
  row.output === 0 &&
  row.cacheRead === 0 &&
  row.cacheWrite === 0 &&
  (row.cacheWrite1h ?? 0) === 0 &&
  (row.reasoning ?? 0) === 0 &&
  row.totalTokens === 0 &&
  row.cost === 0;

/** Larger first: cost, then tokens. */
const bySize = (a: UsageCounters, b: UsageCounters): number =>
  b.cost - a.cost || b.totalTokens - a.totalTokens;

/** Every conversation's usage by model and tool, all time, summed as it's scanned, with the spend total besides. */
export class UsageRollup {
  #total = 0;
  readonly #models = new Map<string, Counters>();
  readonly #tools = new Map<string, Counters>();

  /** Every conversation's cost together: `measureSpend`'s total. */
  get total(): number {
    return this.#total;
  }

  add(usage: ConversationUsage): void {
    this.#total += usageCost(usage);
    for (const [key, entry] of Object.entries(usage.models)) {
      // Stored data: an empty key names no model, and the wire refuses an empty model id. Its cost still counts.
      if (key !== "") this.#bucket(this.#models, key, entry);
    }
    for (const [key, entry] of Object.entries(usage.tools)) {
      if (key !== "") this.#bucket(this.#tools, key, entry);
    }
  }

  /**
   * By provider, then largest first. Providers turned off or deleted since keep their rows: this is what was spent,
   * not what is configured.
   */
  models(): ModelUsageRow[] {
    return [...this.#models]
      .map(([key, counters]) => ({ ...splitModelKey(key), ...counters }))
      .sort(
        (a, b) =>
          compareText(a.provider, b.provider) || bySize(a, b) || compareText(a.modelId, b.modelId),
      );
  }

  /** Tools that reported anything, largest first. Absent when none did. */
  tools(): ToolUsageRow[] | undefined {
    const rows = [...this.#tools]
      .map(([tool, counters]) => ({ tool, ...counters }))
      .filter((row) => !isZero(row))
      .sort((a, b) => bySize(a, b) || compareText(a.tool, b.tool));
    return rows.length === 0 ? undefined : rows;
  }

  #bucket(map: Map<string, Counters>, key: string, entry: StoredUsage): void {
    let sum = map.get(key);
    if (sum === undefined) {
      sum = emptyCounters();
      map.set(key, sum);
    }
    addCounters(sum, entry);
  }
}

/** Code-point order, the same on every runtime (no locale). */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Every conversation's usage, all time, in one pass. */
export async function rollUpUsage(tx: Tx): Promise<UsageRollup> {
  const rollup = new UsageRollup();
  await scanUsage(tx, (usage) => rollup.add(usage));
  return rollup;
}

/** The daily caps the lane is deployed with (`MIPI_DAILY_RUN_CAP`, `MIPI_DAILY_SPEND_CAP`). */
export type LaneCaps = { readonly run: number; readonly spend: number | undefined };

/**
 * Today's readout, with today's spend measured first from the same scan as the breakdown. `fresh: false` measures
 * nothing and asks no provider: it shows the spend as last measured and what providers said in the last five
 * minutes, still with the all-time breakdown. The admin status uses it, so a GET writes nothing and a deploy's checks
 * never wait on a provider.
 */
export async function readUsage(
  harness: Harness,
  providers: ProviderUsageCache,
  now: number,
  options: {
    readonly fresh?: boolean;
    /** The lane's own caps, which apply without the owner's (`spend` undefined: no cap). */
    readonly laneCaps?: LaneCaps;
    /** Whether no price is known for a model (`ProviderRuntime.isUnpriced`). */
    readonly isUnpriced?: (provider: string, modelId: string) => boolean;
  } = {},
): Promise<UsageReadout> {
  const { laneCaps, isUnpriced } = options;
  const own = await harness.commit(async (tx) => {
    const timeZone = ownerTimeZone((await tx.doc(AgentSettings)).timeZone);
    const rollup = await rollUpUsage(tx);
    // Measured first, so the holds below see today's count; a stale read writes nothing.
    if (options.fresh !== false) await measureSpend(tx, now, rollup.total);
    const spend = await tx.doc(Spend);
    const { held, limits } = await holdsIn(tx, now);
    const tools = rollup.tools();
    return {
      day: capDay(now, timeZone),
      timeZone,
      spent: spentToday(spend, now, timeZone),
      ...(spend.limit === undefined ? {} : { cap: spend.limit }),
      ...(laneCaps === undefined ? {} : { capDefault: laneCaps.spend ?? null }),
      ...(spend.limitOverride === undefined ? {} : { capCustom: true as const }),
      ...(held === undefined ? {} : { held }),
      runs: {
        ...(await runCap(tx, now)),
        ...(laneCaps === undefined ? {} : { defaultCap: laneCaps.run }),
      },
      ...(limits.length === 0 ? {} : { limits }),
      // A cost above 0 was priced when it was spent, or billed by the provider itself: it is shown as it counted.
      models: rollup
        .models()
        .map((row) =>
          row.cost === 0 && row.totalTokens > 0 && isUnpriced?.(row.provider, row.modelId) === true
            ? { ...row, unpriced: true as const }
            : row,
        ),
      ...(tools === undefined ? {} : { tools }),
    };
  }, BACKGROUND_CONTEXT);
  return {
    ...own,
    providers: options.fresh === false ? providers.cached(now) : await providers.read(now),
  };
}
