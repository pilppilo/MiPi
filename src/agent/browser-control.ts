/**
 * Settings → Browser in the agent (MIPI-118 PR 3b): what the Worker's `/api/browser` routes ask the Durable Object
 * for, and the meter's wake. The owner reads the settings, the backends on this lane, the chosen browser's status and
 * this month's hours; chooses a backend (or off), the cap and the screen; starts and stops the browser; and gets the
 * Live View link of a browser that runs.
 *
 * Switching backends, or off, stops a browser still running, and its run is billed at once. Starting checks the meter
 * first. The Live View link is returned only in the response that asks for it: never stored, logged or sent to a door.
 *
 * Core code: it names no door, extension or provider.
 */
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import type { Harness } from "./pi/durable.ts";
import type { BrowserBackend, BrowserStatus } from "./browser.ts";
import type { BrowserLane } from "./browser-lane.ts";
import type { BrowserMeter } from "./browser-meter.ts";
import {
  BROWSER_OFF,
  type BrowserReading,
  type BrowserSettings,
  browserSettingsOf,
  BrowserSettingsDoc,
  noticeBrowserHours,
  parseBrowserSettingsPatch,
  writeBrowserSettings,
} from "./browser-settings.ts";
import type { Delivery } from "./delivery.ts";
import type { SourceWake, WakeSource } from "./wake-sources.ts";
import type {
  BrowserReply,
  BrowserStarted,
  BrowserStatusView,
  BrowserView,
} from "../lib/browser.ts";

/** Core's route for the Live View (`src/worker/browser.ts`): a backend's viewer is served below it. */
export const BROWSER_VIEW_PREFIX = "/api/browser/view";

const UNANSWERED = "The browser didn't answer; try again in a minute.";

export interface BrowserControlOptions {
  readonly harness: Harness;
  readonly lane: BrowserLane;
  readonly meter: BrowserMeter;
  readonly delivery: Pick<Delivery, "tellOwner">;
  readonly report: (message: string, error: unknown) => void;
  readonly now?: () => number;
}

export class BrowserControl {
  readonly #harness: Harness;
  readonly #lane: BrowserLane;
  readonly #meter: BrowserMeter;
  readonly #delivery: Pick<Delivery, "tellOwner">;
  readonly #report: (message: string, error: unknown) => void;
  readonly #now: () => number;

  constructor(options: BrowserControlOptions) {
    this.#harness = options.harness;
    this.#lane = options.lane;
    this.#meter = options.meter;
    this.#delivery = options.delivery;
    this.#report = options.report;
    this.#now = options.now ?? Date.now;
  }

  async #settings(): Promise<BrowserSettings> {
    return browserSettingsOf(await this.#harness.snapshot(BrowserSettingsDoc, BACKGROUND_CONTEXT));
  }

  /** Bills the runs up to now and tells the owner past 80%, once a month. */
  async #reconcile(settings: BrowserSettings): Promise<BrowserReading> {
    const now = this.#now();
    const reading = await this.#lane.reconcile(settings, now);
    await this.#harness.commit(
      (tx) => noticeBrowserHours(tx, this.#delivery, reading, now),
      BACKGROUND_CONTEXT,
    );
    return reading;
  }

  /** The meter's wake (the alarm): bills what ended, tells past 80%, stops at 100%, forgets old run ids. */
  async wake(): Promise<void> {
    await this.#reconcile(await this.#settings());
    this.#meter.prune(this.#now());
  }

  async #status(settings: BrowserSettings): Promise<BrowserStatusView> {
    if (settings.backend === BROWSER_OFF) return { kind: "off" };
    const backend = this.#lane.chosen(settings);
    if (backend === undefined) return { kind: "unavailable" };
    return backend.lifecycle.status();
  }

  async #view(settings: BrowserSettings, reading: BrowserReading): Promise<BrowserView> {
    return {
      settings: {
        backend: settings.backend,
        hoursPerMonth: settings.hoursPerMonth,
        screen: settings.screen,
      },
      backends: this.#lane.backends.all.map(({ id, label, liveView }) => ({
        id,
        label,
        liveView: liveView !== undefined,
      })),
      status: await this.#status(settings),
      meter: reading,
    };
  }

  /** Runs `work`, turning a backend that fails to answer into a plain `503`. */
  async #guard<T>(what: string, work: () => Promise<BrowserReply<T>>): Promise<BrowserReply<T>> {
    try {
      return await work();
    } catch (error) {
      this.#report(`Settings → Browser: ${what} failed`, error);
      return { ok: false, status: 503, reason: UNANSWERED };
    }
  }

  view(): Promise<BrowserReply<BrowserView>> {
    return this.#guard("reading", async () => {
      const settings = await this.#settings();
      return { ok: true, data: await this.#view(settings, await this.#reconcile(settings)) };
    });
  }

  /**
   * Saves the owner's changes. A backend must run on this lane (or be `off`). Choosing another backend, or off, stops
   * every other browser still running, so it is billed now and stops costing.
   */
  update(input: unknown): Promise<BrowserReply<BrowserView>> {
    return this.#guard("saving", async () => {
      const patch = parseBrowserSettingsPatch(input);
      if (patch === undefined)
        return { ok: false, status: 400, reason: "Invalid browser settings" };
      if (
        patch.backend !== undefined &&
        patch.backend !== BROWSER_OFF &&
        !this.#lane.backends.all.some(({ id }) => id === patch.backend)
      ) {
        return { ok: false, status: 400, reason: "That browser doesn't run on this MiPi." };
      }
      const settings = await this.#harness.commit(
        (tx) => writeBrowserSettings(tx, patch),
        BACKGROUND_CONTEXT,
      );
      if (patch.backend !== undefined) {
        await this.#stopAll((backend) => backend.id !== settings.backend);
      }
      return { ok: true, data: await this.#view(settings, await this.#reconcile(settings)) };
    });
  }

  /** Starts the chosen browser on the chosen screen, once the meter allows it, and returns its Live View link. */
  start(): Promise<BrowserReply<BrowserStarted>> {
    return this.#guard("starting", async () => {
      const settings = await this.#settings();
      const ready = await this.#lane.ready(settings, this.#now());
      if (!ready.ok) return { ok: false, status: 409, reason: ready.reason };
      const status = await ready.backend.lifecycle.start(settings.screen);
      if (status.kind !== "running" || !status.ready) {
        return {
          ok: false,
          status: 503,
          reason: "The browser didn't start; try again in a minute.",
        };
      }
      const view = await this.#view(settings, await this.#reconcile(settings));
      const entry = ready.backend.liveView?.entry(BROWSER_VIEW_PREFIX);
      return { ok: true, data: entry === undefined ? { view } : { view, liveViewUrl: entry } };
    });
  }

  /** Stops every browser running on this lane and bills it now. */
  stop(): Promise<BrowserReply<BrowserView>> {
    return this.#guard("stopping", async () => {
      const settings = await this.#settings();
      await this.#stopAll(() => true);
      return { ok: true, data: await this.#view(settings, await this.#reconcile(settings)) };
    });
  }

  /** The Live View link of the chosen browser while it runs. Never starts one. */
  liveView(): Promise<BrowserReply<{ readonly liveViewUrl: string }>> {
    return this.#guard("opening the Live View", async () => {
      const settings = await this.#settings();
      const backend = this.#lane.chosen(settings);
      if (backend?.liveView === undefined) {
        return { ok: false, status: 409, reason: "This browser has no Live View." };
      }
      const status: BrowserStatus = await backend.lifecycle.status();
      if (status.kind !== "running") {
        return { ok: false, status: 409, reason: "The browser isn't running. Start it first." };
      }
      return { ok: true, data: { liveViewUrl: backend.liveView.entry(BROWSER_VIEW_PREFIX) } };
    });
  }

  /**
   * The backend whose Live View the Worker may serve: the chosen one, while the browser is on. Its own server answers
   * `409` when it isn't running, so this asks it nothing.
   */
  async viewBackend(): Promise<string | undefined> {
    const backend = this.#lane.chosen(await this.#settings());
    return backend?.liveView === undefined ? undefined : backend.id;
  }

  async #stopAll(which: (backend: BrowserBackend) => boolean): Promise<void> {
    for (const backend of this.#lane.backends.all) {
      if (!which(backend)) continue;
      const status = await backend.lifecycle.status();
      if (status.kind === "running") await backend.lifecycle.stop();
    }
  }
}

/**
 * The meter's wake source: while a browser runs, the alarm looks when the meter passes 80% and 100%, to tell the owner
 * and to stop it. The wake lives only in memory, so an object that the meter's own alarm woke knows it only after the
 * first look (`firstLook`, started once the agent is open). The alarm waits for that look instead of finding no wake
 * and dropping the 80% notice or the stop at 100%.
 */
export class BrowserMeterSource implements WakeSource {
  readonly name = "Browser meter";
  readonly #lane: Pick<BrowserLane, "nextWakeAt">;
  readonly #control: Pick<BrowserControl, "wake">;
  readonly #report: (message: string, error: unknown) => void;
  readonly #now: () => number;
  #firstLook: Promise<void> | undefined;

  constructor(
    lane: Pick<BrowserLane, "nextWakeAt">,
    control: Pick<BrowserControl, "wake">,
    report: (message: string, error: unknown) => void,
    now: () => number = Date.now,
  ) {
    this.#lane = lane;
    this.#control = control;
    this.#report = report;
    this.#now = now;
  }

  /** Starts the first look; the caller keeps the returned promise alive (`waitUntil`). It never rejects. */
  firstLook(): Promise<void> {
    this.#firstLook ??= this.#control
      .wake()
      .catch((error: unknown) => this.#report("The browser meter's first look failed", error));
    return this.#firstLook;
  }

  wake(): SourceWake {
    const at = this.#lane.nextWakeAt;
    return at === undefined ? { active: false } : { at, active: false };
  }

  /** Only when due: the alarm runs every source, and a look asks the backends over RPC. */
  async run(): Promise<void> {
    await this.#firstLook;
    const at = this.#lane.nextWakeAt;
    if (at !== undefined && at <= this.#now()) await this.#control.wake();
  }
}
