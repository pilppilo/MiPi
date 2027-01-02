/**
 * The browser on this lane (MIPI-118 PR 3b): the backends that run here, the one the owner chose in Settings → Browser,
 * and the container-hours meter. The tools ask it whether the browser may be used now (`ready`); the agent asks it
 * for Settings → Browser and on its alarm (`reconcile`).
 *
 * `reconcile` is where runs are billed: it pulls every backend's runs (a backend switched off can still have runs to
 * bill), bills the ended ones once and acknowledges them, and stops a running browser once the month's hours are used,
 * so a forgotten Live View can't spend past the cap. It also works out when the agent must next look (`nextWakeAt`):
 * while a browser runs, when the meter will pass 80% (if the owner wasn't told yet) and 100%.
 *
 * Core code: it names no door, extension or provider.
 */
import {
  BROWSER_OFF_REASON,
  type BrowserBackend,
  type BrowserBackends,
  type BrowserRun,
  NO_BROWSER_REASON,
  NO_BROWSERS,
} from "./browser.ts";
import type { BrowserMeter, BrowserTakeover } from "./browser-meter.ts";
import {
  BROWSER_NOTICE_PERCENT,
  BROWSER_OFF,
  type BrowserReading,
  type BrowserSettings,
  browserCapReason,
  browserReading,
} from "./browser-settings.ts";

export type BrowserReady =
  | { readonly ok: true; readonly backend: BrowserBackend; readonly reading: BrowserReading }
  | { readonly ok: false; readonly reason: string };

/** What `BrowserLane.look` finds. `off` is the owner's own switch; `unavailable` is anything else that stops it. */
export type BrowserLook =
  | { readonly kind: "ready" }
  | { readonly kind: "off"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/** Why the tools refuse where the agent has no meter (outside a Durable Object). */
export const NO_METER_REASON =
  "The browser's meter isn't available here, so the browser stays off.";

/** Why the tools wait while the owner has the browser (Take over, PR 3c). */
export const TAKEN_OVER_REASON =
  "The owner is using the browser right now. Wait until they finish before calling browser tools.";

/**
 * How soon the agent looks again when a look left things unsettled: a backend didn't answer (it may have a browser
 * running that only it knows of), or a browser over the cap is still running after the stop. Doubles while it stays
 * unsettled, up to `RETRY_MAX_MS`, so a backend that keeps failing doesn't wake the agent every minute forever.
 */
export const RETRY_MS = 60_000;
export const RETRY_MAX_MS = 15 * 60_000;

export class BrowserLane {
  readonly backends: BrowserBackends;
  readonly #meter: BrowserMeter | undefined;
  #nextWakeAt: number | undefined;
  /** Looks in a row that left things unsettled; sets the retry's back-off. */
  #unsettled = 0;
  #onWakeChange: (() => void) | undefined;

  constructor(backends: BrowserBackends = NO_BROWSERS, meter?: BrowserMeter) {
    this.backends = backends;
    this.#meter = meter;
  }

  /** When the agent should next reconcile; undefined while no browser runs. */
  get nextWakeAt(): number | undefined {
    return this.#nextWakeAt;
  }

  /** Called when `nextWakeAt` changes (the agent re-arms its alarm). */
  onWakeChange(listener: () => void): void {
    this.#onWakeChange = listener;
  }

  /** The owner's take-over, if they have the browser (kept in storage, so it survives the agent hibernating). */
  takeover(): BrowserTakeover | undefined {
    return this.#meter?.takeover();
  }

  /**
   * How many times the owner took the browser or handed it back (`BrowserMeter.takeoverEpoch`, PR 3d): a sign-in
   * approved before a take-over refuses after it, even once the browser was handed back.
   */
  takeoverEpoch(): number {
    return this.#meter?.takeoverEpoch() ?? 0;
  }

  /**
   * Hands the browser back to the agent (Done, Cancel, a `browser_ask_owner` card answered or timed out). True when the
   * owner had it. Views opened during the take-over then stop carrying input: a view's mark is read when it opens. A
   * backend that fails to answer is logged; the take-over has ended either way.
   *
   * With `startedBy`, only a take-over that began then or earlier ends (`BrowserMeter.release`): a card answered at
   * that time hands back the take-over it was about, never one the owner started again since.
   */
  async releaseTakeover(startedBy?: number): Promise<boolean> {
    const released = this.#meter?.release(startedBy) ?? false;
    if (released) {
      for (const backend of this.backends.all) {
        try {
          await backend.liveView?.viewOnly();
        } catch (error) {
          console.error("browser.view-only", backend.id, String(error));
        }
      }
    }
    return released;
  }

  /** The backend the owner chose, when it runs on this lane. */
  chosen(settings: BrowserSettings): BrowserBackend | undefined {
    return settings.backend === BROWSER_OFF
      ? undefined
      : this.backends.all.find(({ id }) => id === settings.backend);
  }

  /** Why the chosen backend can't be used, before the meter is read; undefined when it can. */
  #unusable(settings: BrowserSettings): string | undefined {
    if (this.backends.all.length === 0) return NO_BROWSER_REASON;
    if (settings.backend === BROWSER_OFF) return BROWSER_OFF_REASON;
    if (this.chosen(settings) === undefined) {
      return "The browser chosen in Settings → Browser doesn't run on this MiPi. The owner can choose another there.";
    }
    if (this.#meter === undefined) return NO_METER_REASON;
    return undefined;
  }

  /**
   * Whether the tools may use the browser now: one is chosen and runs here, and the month's hours aren't used.
   * Reconciles first, so the meter counts every run up to now.
   */
  async ready(
    settings: BrowserSettings,
    now: number,
    options: { readonly whileTakenOver?: boolean } = {},
  ): Promise<BrowserReady> {
    const unusable = this.#unusable(settings);
    if (unusable !== undefined) return { ok: false, reason: unusable };
    const reading = await this.reconcile(settings, now);
    if (reading.overCap) return { ok: false, reason: browserCapReason(reading) };
    // After the look: a take-over whose browser has stopped was cleared by it.
    if (options.whileTakenOver !== true && this.#meter?.takeover() !== undefined) {
      return { ok: false, reason: TAKEN_OVER_REASON };
    }
    return { ok: true, backend: this.chosen(settings)!, reading };
  }

  /**
   * How the browser stands, from the settings and what is billed so far (MIPI-237): it asks no backend, bills nothing and
   * stops nothing, so a browser running now isn't counted yet. `ready` decides whether a tool may use it.
   */
  look(settings: BrowserSettings, now: number): BrowserLook {
    const reason = this.#unusable(settings);
    if (reason !== undefined) {
      return { kind: reason === BROWSER_OFF_REASON ? "off" : "unavailable", reason };
    }
    const reading = browserReading(this.#meter?.used(now, []) ?? 0, settings.hoursPerMonth, now);
    return reading.overCap
      ? { kind: "unavailable", reason: browserCapReason(reading) }
      : { kind: "ready" };
  }

  /**
   * Bills every backend's ended runs once and acknowledges them, stops a running browser once the month's hours are
   * used, and works out the next wake. A backend that fails to answer is logged and skipped, and the agent looks again
   * soon (`RETRY_MS`), so its runs are billed and capped then rather than when some unrelated request comes.
   */
  async reconcile(settings: BrowserSettings, now: number): Promise<BrowserReading> {
    const meter = this.#meter;
    if (meter === undefined) return browserReading(0, settings.hoursPerMonth, now);
    let pulled = await this.#pull(meter);
    let reading = browserReading(meter.used(now, pulled.running), settings.hoursPerMonth, now);
    if (reading.overCap && pulled.running.length > 0) {
      for (const backend of this.backends.all) {
        try {
          const status = await backend.lifecycle.status();
          if (status.kind === "running") await backend.lifecycle.stop();
        } catch (error) {
          console.error("browser.cap-stop", backend.id, String(error));
        }
      }
      pulled = await this.#pull(meter);
      reading = browserReading(meter.used(now, pulled.running), settings.hoursPerMonth, now);
    }
    // No browser runs (an idle stop, a crash, the cap): nobody can be in control of it, so a take-over can't get stuck.
    // Not after a backend failed to answer: its browser may still run.
    if (!pulled.failed && pulled.running.length === 0) meter.release();
    // Over the cap, a run still going means the stop failed: it is retried, not waited on at `now` in a loop.
    const unsettled = pulled.failed || (reading.overCap && pulled.running.length > 0);
    this.#unsettled = unsettled ? this.#unsettled + 1 : 0;
    const due = this.#wakeFor(settings, reading, pulled.running, now);
    const retry = unsettled
      ? now + Math.min(RETRY_MS * 2 ** (this.#unsettled - 1), RETRY_MAX_MS)
      : undefined;
    this.#setNextWake(
      retry === undefined || (due !== undefined && due < retry && !reading.overCap) ? due : retry,
    );
    return reading;
  }

  /**
   * Pulls and bills every backend's runs; returns the runs still going, and whether any backend failed to answer. One
   * that fails is logged and skipped, so the others aren't held up by it.
   */
  async #pull(meter: BrowserMeter): Promise<{ running: BrowserRun[]; failed: boolean }> {
    const running: BrowserRun[] = [];
    let failed = false;
    for (const backend of this.backends.all) {
      try {
        const runs = await backend.lifecycle.runs();
        const billed = meter.bill(runs);
        if (billed.length > 0) await backend.lifecycle.acknowledge(billed);
        running.push(...runs.filter((run) => run.endedAt === undefined));
      } catch (error) {
        failed = true;
        console.error("browser.runs", backend.id, String(error));
      }
    }
    return { running, failed };
  }

  /** While a browser runs: when the meter passes 80% (not yet told this month) or 100%. */
  #wakeFor(
    settings: BrowserSettings,
    reading: BrowserReading,
    running: readonly BrowserRun[],
    now: number,
  ): number | undefined {
    if (running.length === 0) return undefined;
    const limit = settings.hoursPerMonth * 3600;
    // Each running browser adds a second every second.
    const at = (seconds: number) =>
      now + Math.max(0, Math.ceil(((seconds - reading.usedSeconds) / running.length) * 1000));
    const told = settings.noticeMonth === reading.month;
    const notice = (limit * BROWSER_NOTICE_PERCENT) / 100;
    return !told && reading.usedSeconds < notice ? at(notice) : at(limit);
  }

  #setNextWake(at: number | undefined): void {
    if (at === this.#nextWakeAt) return;
    this.#nextWakeAt = at;
    this.#onWakeChange?.();
  }
}
