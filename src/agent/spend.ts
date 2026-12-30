import { AgentSettings } from "./settings.ts";
// Pattern adapted from pi-pocket src/server/spend.ts @ 2f060f2, MIT © 2026 Tanner Middleton (see LICENSES/pi-pocket.txt)
/**
 * The daily spend cap and the pause switch (M9). Both are the agent's, so every door and every kind of background
 * work asks the same question here: may this start a model call now?
 *
 * - **Spend.** Pi Durable records each conversation's own spend in `pi.usage`, and MiPi's side calls (titles, the
 *   memory pass) add theirs there too (`recordUsage`). A measure sums every conversation, task-owned ones included,
 *   and adds what grew since the last measure to today's count. The count only grows, so a conversation whose usage
 *   disappears never gives spend back, and it starts afresh at local midnight. Costs are pi-ai's list prices: an
 *   estimate, whatever the provider bills. The first measure only records where the total stands.
 * - **The cap** (dollars: the owner's from Settings → Usage, or else the lane's `MIPI_DAILY_SPEND_CAP`) holds work nobody asked for at that moment: reminders, the memory
 *   pass, model-written titles. The owner's own messages still go through; the first one over the cap each day gets
 *   one warning line, where it was sent (a door that can push).
 * - **Pause** (`MIPI_PAUSED`) holds every model call: doors refuse messages, and reminders are held as at the cap.
 *
 * pi-ledger L7. Spend is measured where work is decided (a reminder's admission, each tool round of a reminder run,
 * the memory pass, a title, the readout), never in a hook before a request: `beforeRequest` can't write or stop.
 */
import { type Cursor, defineDoc, type Tx, UsageDoc, type UsageState } from "./pi/durable.ts";
import type { Delivery, DeliveryDestination } from "./delivery.ts";
import { capDay } from "../lib/cap-day.ts";
import { noticeId } from "../lib/notice-id.ts";
import type { DailyCapsChange } from "../protocol.ts";

export type SpendState = {
  /** The local day `spent` counts. */
  day?: string;
  /** Dollars spent on `day`, as far as MiPi measured: list-price estimates from `pi.usage`. */
  spent: number;
  /** Every conversation's cost together at the last measure; the next measure adds what grew since. */
  lastTotal?: number;
  /** The day the notice that scheduled work waits went out. */
  noticeDay?: string;
  /** The day the owner was told their own messages are over the cap. */
  ownerNoticeDay?: string;
  /** How often a changed cap made room again on `day` after each notice: the next one needs an id of its own. */
  noticeGen?: { day: string; held: number; owner: number };
  /** The cap in force, in dollars: the owner's, or else the lane's, written by `setSpendCap`. Unset: no cap. */
  limit?: number;
  /**
   * The owner's own cap (MIPI-180), kept over restarts and deploys; null: the owner turned the cap off. Absent: the
   * lane's (`MIPI_DAILY_SPEND_CAP`). An older build ignores it.
   */
  limitOverride?: number | null;
  /** Whether `MIPI_PAUSED` is on, written by the agent at start. */
  paused?: boolean;
};

export const SPEND_DOC_KIND = "app.spend";

export const Spend = defineDoc<SpendState>({
  kind: SPEND_DOC_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ spent: 0 }),
  // A handful of numbers: a full base every time keeps replay at one record.
  checkpointWhen: () => true,
});

/** Why work nobody asked for at that moment may not start: paused, or today's spend reached the cap. */
export type Hold = "paused" | "spend-cap";

export const PAUSED_REPLY = "MiPi is paused, so it can't answer right now.";
export const SPEND_NOTICE =
  "Daily spend cap reached: reminders, bot work and background work stop until tomorrow, unless you raise it in Settings → Usage.";

/**
 * `MIPI_DAILY_SPEND_CAP`: dollars, 0 or more. Unset, empty, `off` or `none`: no cap (`off` lets a lane's Environment
 * variable turn off `wrangler.jsonc`'s cap). Anything else is reported and means no cap.
 */
export function parseSpendCap(value: string | undefined): { cap?: number; invalid?: string } {
  const word = (value ?? "").trim().toLowerCase();
  if (word === "" || word === "off" || word === "none") return {};
  const cap = Number(word);
  return Number.isFinite(cap) && cap >= 0 ? { cap } : { invalid: value ?? "" };
}

const ON = new Set(["1", "true", "yes", "on"]);
const OFF = new Set(["", "0", "false", "no", "off"]);

/** `MIPI_PAUSED`: on or off. A value that is neither is reported and pauses: stopping is the safe side. */
export function parsePaused(value: string | undefined): { paused: boolean; invalid?: string } {
  const word = (value ?? "").trim().toLowerCase();
  if (ON.has(word)) return { paused: true };
  if (OFF.has(word)) return { paused: false };
  return { paused: true, invalid: value ?? "" };
}

/** Dollars as the readout shows them. */
export const dollars = (amount: number): string => `$${amount.toFixed(2)}`;

/** One conversation's `pi.usage`, as stored. */
export type ConversationUsage = Readonly<UsageState>;

/** Every model and tool bucket of one conversation's usage, in dollars. */
export function usageCost(usage: ConversationUsage): number {
  let total = 0;
  for (const bucket of [usage.models, usage.tools]) {
    for (const entry of Object.values(bucket)) {
      // Stored data: a provider that reported no cost leaves nothing to add.
      const cost = entry.cost.total;
      if (Number.isFinite(cost) && cost > 0) total += cost;
    }
  }
  return total;
}

/**
 * Visits every conversation's `pi.usage` once, task-owned ones (subagents), forks and archived bots included. The
 * readout reads its breakdown and the spend total in this one pass (`usage.ts`).
 */
export async function scanUsage(tx: Tx, visit: (usage: ConversationUsage) => void): Promise<void> {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanConversations({}, 100, cursor);
    for (const record of page.items) visit(await tx.doc(UsageDoc, record.id));
    cursor = page.next;
  } while (cursor !== undefined);
}

/** Every conversation's spend together, task-owned ones (subagents) and forks included. */
export async function totalCost(tx: Tx): Promise<number> {
  let total = 0;
  await scanUsage(tx, (usage) => {
    total += usageCost(usage);
  });
  return total;
}

/** Today's spend as of the last measure: nothing yet on a day not measured. */
export const spentToday = (state: Readonly<SpendState>, now: number, zone?: string): number =>
  state.day === capDay(now, zone) ? state.spent : 0;

/** Whether work nobody asked for at that moment is held now, and why. Changes nothing. */
export function holdOf(state: Readonly<SpendState>, now: number, zone?: string): Hold | undefined {
  if (state.paused === true) return "paused";
  if (state.limit !== undefined && spentToday(state, now, zone) >= state.limit) return "spend-cap";
  return undefined;
}

/**
 * Brings today's count up to date: adds what every conversation spent since the last measure. Writes only what
 * changed. Call it before a decision, in a commit that admits nothing (or after the admit): unless the caller passes
 * the total it scanned in this commit, it reads every conversation's usage.
 */
export async function measureSpend(
  tx: Tx,
  now: number,
  /** Every conversation's cost, when the caller already summed it in the same commit (`scanUsage`). */
  scanned?: number,
): Promise<SpendState> {
  const total = scanned ?? (await totalCost(tx));
  const state = await tx.doc(Spend);
  const day = capDay(now, (await tx.doc(AgentSettings)).timeZone);
  const grown = state.lastTotal === undefined ? 0 : Math.max(0, total - state.lastTotal);
  const spent = (state.day === day ? state.spent : 0) + grown;
  if (state.day !== day) state.day = day;
  if (state.spent !== spent) state.spent = spent;
  if (state.lastTotal !== total) state.lastTotal = total;
  return { ...state, spent };
}

/** What the owner makes of the spend cap (MIPI-180): dollars, no cap, or back to the lane's. */
export type SpendCapChange = NonNullable<DailyCapsChange["dailySpendCap"]>;

/**
 * Puts the spend cap in force: the owner's own, or else `laneDefault` (undefined: no cap), with `change` applied first.
 * When a new cap leaves room again after today's notices went out, the next time it is reached tells the owner again.
 * Measure first (`measureSpend`), so today's spend is the real one. In the caller's commit.
 */
export async function setSpendCap(
  tx: Tx,
  laneDefault: number | undefined,
  now: number,
  change?: SpendCapChange,
): Promise<void> {
  const state = await tx.doc(Spend);
  if (change !== undefined) {
    switch (change.kind) {
      case "value":
        if (state.limitOverride !== change.value) state.limitOverride = change.value;
        break;
      case "off":
        if (state.limitOverride !== null) state.limitOverride = null;
        break;
      case "default":
        if (state.limitOverride !== undefined) delete state.limitOverride;
        break;
      default: {
        const _: never = change;
        throw new Error("Unknown spend cap change");
      }
    }
  }
  const limit =
    state.limitOverride === undefined ? laneDefault : (state.limitOverride ?? undefined);
  if (state.limit === limit) return;
  if (limit === undefined) delete state.limit;
  else state.limit = limit;
  const zone = (await tx.doc(AgentSettings)).timeZone;
  if (limit !== undefined && spentToday(state, now, zone) >= limit) return;
  const day = capDay(now, zone);
  const held = state.noticeDay === day;
  const owner = state.ownerNoticeDay === day;
  if (!held && !owner) return;
  const sent = state.noticeGen?.day === day ? state.noticeGen : { held: 0, owner: 0 };
  state.noticeGen = {
    day,
    held: sent.held + (held ? 1 : 0),
    owner: sent.owner + (owner ? 1 : 0),
  };
  if (held) delete state.noticeDay;
  if (owner) delete state.ownerNoticeDay;
}

/** Today's generation of a notice (`noticeGen`): none on a day no cap change made room. */
const generationOf = (
  state: Readonly<SpendState>,
  day: string,
  notice: "held" | "owner",
): number | undefined => (state.noticeGen?.day === day ? state.noticeGen[notice] : undefined);

/**
 * Today's one notice that scheduled work waits for the spend cap: at `prefer` when the held work answers somewhere that
 * can push, otherwise wherever delivery says the owner is (`tellOwner`). With nobody to tell, nothing is sent and the
 * day isn't marked, so later held work can still tell. In the caller's commit.
 */
export async function noticeSpend(
  tx: Tx,
  state: SpendState,
  delivery: Delivery,
  prefer: DeliveryDestination | undefined,
  now: number,
): Promise<void> {
  const day = capDay(now, (await tx.doc(AgentSettings)).timeZone);
  if (state.noticeDay === day) return;
  const told = await delivery.tellOwner(
    tx,
    {
      id: noticeId("spend-cap", day, generationOf(state, day, "held")),
      text: SPEND_NOTICE,
      push: { kind: "notice", label: "Daily spend cap reached" },
    },
    now,
    prefer,
  );
  if (told) state.noticeDay = day;
}

/**
 * The owner's first message over the cap each day gets one line saying so, at the destination it came from. Their
 * messages still go through. Measures first; call it after the commit's submit. Returns whether a line was queued.
 */
export async function warnOwnerOverCap(
  tx: Tx,
  delivery: Delivery,
  destination: DeliveryDestination,
  now: number,
): Promise<boolean> {
  const day = capDay(now, (await tx.doc(AgentSettings)).timeZone);
  const stored = await tx.doc(Spend);
  // No cap, or told today already: no need to read every conversation's usage.
  if (stored.limit === undefined || stored.paused === true || stored.ownerNoticeDay === day) {
    return false;
  }
  const state = await measureSpend(tx, now);
  if (holdOf(state, now, (await tx.doc(AgentSettings)).timeZone) !== "spend-cap") return false;
  const queued = await delivery.send(
    tx,
    destination,
    {
      id: noticeId("spend-owner", day, generationOf(stored, day, "owner")),
      text: `Heads up: MiPi has spent about ${dollars(state.spent)} today, over its ${dollars(state.limit ?? 0)} daily cap. Your messages still go through; reminders and bot work stop until tomorrow, unless you raise it in Settings → Usage.`,
    },
    now,
  );
  if (queued) stored.ownerNoticeDay = day;
  return queued;
}
