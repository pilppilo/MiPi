import { AGENT_SETTINGS_KIND, AgentSettings } from "./settings.ts";
/**
 * The gates (COD-210): may work start a model call now? Core owns the run cap (`proactive.ts`) and the spend cap and
 * pause (`spend.ts`); doors and extensions ask here, read-only, and never read those documents themselves. The one
 * write is charging a round, which happens when bot work is admitted (`expectProactive`). No extension can replace a gate.
 *
 * The run cap limits bot work only (MIPI-213, `botWorkHold`). Reminders, wakes and background work ask `heldAsMeasured`,
 * which knows the pause, the spend cap and a provider's limit, and never the run cap.
 *
 * The approval gate (COD-173), which holds one tool call for the owner's yes, is its own module: `approvals.ts`.
 */
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import { defineSignal, type Harness, type Tx } from "./pi/durable.ts";
import { str } from "./pi/schema.ts";
import type { Delivery, DeliveryDestination } from "./delivery.ts";
import {
  DEFAULT_DAILY_RUN_CAP,
  hasRound,
  noticeCap,
  Proactive,
  PROACTIVE_DOC_KIND,
} from "./proactive.ts";
import {
  type Hold as SpendHold,
  holdOf,
  measureSpend,
  noticeSpend,
  Spend,
  SPEND_DOC_KIND,
} from "./spend.ts";
import {
  PROVIDER_LIMIT_DOC_KIND,
  ProviderLimits,
  providerHeldUntil,
  tellProviderLimit,
} from "./limits.ts";
import { afterNextMidnight, capDay } from "../lib/cap-day.ts";

export { PAUSED_REPLY, warnOwnerOverCap } from "./spend.ts";
export { expectProactive } from "./proactive.ts";

/** A clock change can move a daily deadline in either direction. Each sleep has its own key. */
export const CapClock = defineSignal({ name: "app.cap-clock", version: 1, schema: str() });

/** Wake only tasks waiting on the cap clock, in the same commit as the profile change. */
export async function refreshCapClock(tx: Tx, zone: string): Promise<void> {
  let cursor: Parameters<typeof tx.scanTasks>[2];
  do {
    const page = await tx.scanTasks({ status: "sleeping" }, 100, cursor);
    for (const task of page.items) {
      if (task.state.status !== "sleeping") continue;
      for (const signal of task.state.signals ?? []) {
        if (signal.signal === CapClock.name) await tx.signal(task.id, CapClock, signal.key, zone);
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
}

/** The documents the gates read: a commit that changes one may open or close a gate. */
export const GATE_DOC_KINDS: readonly string[] = [
  AGENT_SETTINGS_KIND,
  PROACTIVE_DOC_KIND,
  SPEND_DOC_KIND,
  PROVIDER_LIMIT_DOC_KIND,
];

export type Hold = SpendHold | "provider-limit";

/** Why bot work may not start: a hold, or today's run cap. */
export type BotWorkHold = Hold | "run-cap";

/**
 * What holds reminders, as last measured, with the effective deadline of timed holds. Never the run cap: it doesn't hold
 * them, so naming it here would excuse one that is stuck (`heartbeat.ts`).
 */
export async function readProactiveHold(harness: Harness, now: number) {
  const [spend, limits, proactive, settings] = await Promise.all([
    harness.snapshot(Spend, BACKGROUND_CONTEXT),
    harness.snapshot(ProviderLimits, BACKGROUND_CONTEXT),
    harness.snapshot(Proactive, BACKGROUND_CONTEXT),
    harness.snapshot(AgentSettings, BACKGROUND_CONTEXT),
  ]);
  const zone = settings?.timeZone;
  const spendHold = spend === undefined ? undefined : holdOf(spend, now, zone);
  const providerUntil = providerHeldUntil(limits, now);
  const held: Hold | undefined =
    spendHold ?? (providerUntil === undefined ? undefined : "provider-limit");
  const heldUntil =
    held === "paused"
      ? undefined
      : maxDeadline(
          spendHold === "spend-cap" ? afterNextMidnight(now, zone) : undefined,
          providerUntil,
        );
  return { held, heldUntil, lastProactiveRun: proactive?.lastRun };
}

/** Whether MiPi is paused (`MIPI_PAUSED`): every model call is held, the owner's messages too. */
export async function isPaused(tx: Tx): Promise<boolean> {
  return (await tx.doc(Spend)).paused === true;
}

/** `isPaused` outside a commit: a snapshot, which writes nothing. */
export async function isPausedNow(harness: Harness): Promise<boolean> {
  return (await harness.snapshot(Spend, BACKGROUND_CONTEXT))?.paused === true;
}

/** Brings today's spend up to date (`measureSpend`). Reads every conversation's usage: call it before deciding. */
export async function measureToday(tx: Tx, now: number): Promise<void> {
  await measureSpend(tx, now);
}

/** Whether work nobody asked for at that moment is held, as of the last measure. Changes nothing. */
export async function heldAsMeasured(tx: Tx, now: number): Promise<Hold | undefined> {
  return (
    holdOf(await tx.doc(Spend), now, (await tx.doc(AgentSettings)).timeZone) ??
    ((await providerHoldUntil(tx, now)) === undefined ? undefined : "provider-limit")
  );
}

/** Takes a read-only view of the background gate for the alarm planner. */
export async function backgroundHoldNow(harness: Harness, now: number) {
  const spend = await harness.snapshot(Spend, BACKGROUND_CONTEXT);
  const zone = (await harness.snapshot(AgentSettings, BACKGROUND_CONTEXT))?.timeZone;
  const cap = spend === undefined ? undefined : holdOf(spend, now, zone);
  const provider = providerHeldUntil(
    await harness.snapshot(ProviderLimits, BACKGROUND_CONTEXT),
    now,
  );
  return {
    paused: cap === "paused",
    spendHeld: cap === "spend-cap",
    until: maxDeadline(cap === "spend-cap" ? afterNextMidnight(now, zone) : undefined, provider),
  };
}

const maxDeadline = (cap: number | undefined, provider: number | undefined) =>
  cap === undefined ? provider : Math.max(cap, provider ?? cap);

export async function providerHoldUntil(tx: Tx, now: number) {
  return providerHeldUntil(await tx.doc(ProviderLimits), now);
}

/** The next time to check a timed hold, considering all applicable caps and provider deadlines (`botWork`: the run cap too). */
export async function heldUntil(
  tx: Tx,
  hold: BotWorkHold,
  now: number,
  botWork = false,
): Promise<number> {
  const zone = (await tx.doc(AgentSettings)).timeZone;
  if (hold === "paused") return afterNextMidnight(now, zone);
  const cap =
    hold === "spend-cap" ||
    hold === "run-cap" ||
    holdOf(await tx.doc(Spend), now, zone) === "spend-cap" ||
    (botWork && !hasRound(await tx.doc(Proactive), now, zone));
  return (
    maxDeadline(cap ? afterNextMidnight(now, zone) : undefined, await providerHoldUntil(tx, now)) ??
    now
  );
}

/** Whether work nobody asked for at that moment is held, with today's spend measured first. */
export async function holdNow(tx: Tx, now: number): Promise<Hold | undefined> {
  await measureSpend(tx, now);
  return heldAsMeasured(tx, now);
}

/**
 * Whether bot work may start now, as of the last measure: a hold first, then today's run cap. Changes nothing;
 * the round is charged when the input is admitted (`expectProactive`).
 */
export async function botWorkHold(tx: Tx, now: number): Promise<BotWorkHold | undefined> {
  return (
    (await heldAsMeasured(tx, now)) ??
    (hasRound(await tx.doc(Proactive), now, (await tx.doc(AgentSettings)).timeZone)
      ? undefined
      : "run-cap")
  );
}

/** Whether the run cap is 0 (the owner's, or `MIPI_DAILY_RUN_CAP=0`): bot work is switched off. */
export async function botWorkOff(tx: Tx): Promise<boolean> {
  return (await tx.doc(Proactive)).limit === 0;
}

/** Today's rounds of bot work, the cap in force and whether it is the owner's own, for the readout. */
export async function runCap(
  tx: Tx,
  now: number,
): Promise<{ used: number; cap: number; custom?: true }> {
  const proactive = await tx.doc(Proactive);
  return {
    used:
      proactive.cap?.day === capDay(now, (await tx.doc(AgentSettings)).timeZone)
        ? proactive.cap.count
        : 0,
    cap: proactive.limit ?? DEFAULT_DAILY_RUN_CAP,
    ...(proactive.limitOverride === undefined ? {} : { custom: true }),
  };
}

/**
 * Today's one notice that work waits for a cap (`run-cap` or `spend-cap`), in the caller's commit: at `prefer` when it
 * can push, otherwise wherever delivery says the owner is. A pause tells nothing, nor does a run cap of 0, which is one.
 */
export async function tellHeld(
  tx: Tx,
  delivery: Delivery,
  held: BotWorkHold,
  prefer: DeliveryDestination | undefined,
  now: number,
): Promise<void> {
  switch (held) {
    case "run-cap":
      await noticeCap(tx, await tx.doc(Proactive), delivery, prefer, now);
      return;
    case "spend-cap":
      await noticeSpend(tx, await tx.doc(Spend), delivery, prefer, now);
      return;
    case "provider-limit":
      await tellProviderLimit(tx, delivery, prefer, now);
      return;
    case "paused":
      return;
    default: {
      const _: never = held;
      throw new Error("Unknown hold");
    }
  }
}
