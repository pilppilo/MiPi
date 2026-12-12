/**
 * The browser in the agent (MIPI-118 PR 3b, PR 3c): what the Worker's `/api/browser` routes ask the Durable Object for,
 * and the meter's wake. Settings → Browser reads and saves the setup (the backend or off, the cap, the screen) and this
 * month's hours. The Workbench's Browser starts and stops it, watches it, and lets the owner take it over and hand it
 * back (Done), which can answer the `browser_ask_owner` card that asked for them.
 *
 * Switching backends, or off, stops a browser still running, and its run is billed at once. Starting, watching and
 * taking over check the meter first. The viewer's link is returned only in the response that asks for it, view-only
 * unless the owner has taken over: never stored, logged or sent to a door.
 *
 * Core code: it names no door, extension or provider.
 */
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import type { Harness } from "./pi/durable.ts";
import type { BrowserBackend } from "./browser.ts";
import type { BrowserLane } from "./browser-lane.ts";
import type { BrowserMeter } from "./browser-meter.ts";
import {
  BROWSER_OFF,
  type BrowserReading,
  type BrowserSettings,
  browserCapReason,
  browserSettingsOf,
  BrowserSettingsDoc,
  noticeBrowserHours,
  parseBrowserSettingsPatch,
  writeBrowserSettings,
} from "./browser-settings.ts";
import type { BrowserTakeoverResult } from "./approvals.ts";
import type { Delivery } from "./delivery.ts";
import type { SourceWake, WakeSource } from "./wake-sources.ts";
import type {
  BrowserRelease,
  BrowserReply,
  BrowserStarted,
  BrowserStatusView,
  BrowserView,
} from "../lib/browser.ts";

/** Core's route for the browser's view (`src/worker/browser.ts`): a backend's viewer is served below it. */
export const BROWSER_VIEW_PREFIX = "/api/browser/view";

const UNANSWERED = "The browser didn't answer; try again in a minute.";
const CANT_OPEN = "This browser can't be opened here.";
const NOT_RUNNING = "The browser isn't running. Start it first.";
/** The longest note a Done or Cancel may carry to the card that asked (as an approval's note). */
const MAX_RELEASE_NOTE = 500;

/**
 * Answers a `browser_ask_owner` card from Done (approve) or Cancel (deny). The agent checks the card is a browser
 * take-over before it answers.
 */
export type AnswerBrowserRequest = (
  approvalId: string,
  decision: "approve" | "deny",
  note: string | undefined,
) => Promise<BrowserTakeoverResult>;

export interface BrowserControlOptions {
  readonly harness: Harness;
  readonly lane: BrowserLane;
  readonly meter: BrowserMeter;
  readonly delivery: Pick<Delivery, "tellOwner">;
  readonly report: (message: string, error: unknown) => void;
  readonly answer?: AnswerBrowserRequest;
  readonly now?: () => number;
}

/** A release's body, checked: only these fields, each of its type. Undefined when it is anything else. */
export function parseBrowserRelease(input: unknown): BrowserRelease | undefined {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((key) => !["approvalId", "decision", "note"].includes(key))) {
    return undefined;
  }
  const { approvalId, decision, note } = value;
  if (
    approvalId !== undefined &&
    (typeof approvalId !== "string" || !/^[0-9]{1,20}$/.test(approvalId))
  ) {
    return undefined;
  }
  if (decision !== undefined && decision !== "approve" && decision !== "deny") return undefined;
  if (note !== undefined && (typeof note !== "string" || note.length > MAX_RELEASE_NOTE)) {
    return undefined;
  }
  // A decision answers a card: one without a card to answer is a mistake.
  if (decision !== undefined && approvalId === undefined) return undefined;
  return {
    ...(approvalId === undefined ? {} : { approvalId }),
    ...(decision === undefined ? {} : { decision }),
    ...(note === undefined ? {} : { note }),
  };
}

export class BrowserControl {
  readonly #harness: Harness;
  readonly #lane: BrowserLane;
  readonly #meter: BrowserMeter;
  readonly #delivery: Pick<Delivery, "tellOwner">;
  readonly #report: (message: string, error: unknown) => void;
  readonly #answer: AnswerBrowserRequest | undefined;
  readonly #now: () => number;
  /**
   * The owner's changes, one at a time: start, stop, saving the settings, take over and hand back. The agent runs them
   * outside its own lock so a slow cold start doesn't hold up chat, so without this a stop or a switch to off that
   * landed while a take-over waited on the backend would be undone by it (a take-over on a stopped browser), or a
   * start would leave a browser running that Settings says is off. Reads (`view`, `liveView`) don't wait.
   */
  #changes: Promise<void> = Promise.resolve();

  constructor(options: BrowserControlOptions) {
    this.#harness = options.harness;
    this.#lane = options.lane;
    this.#meter = options.meter;
    this.#delivery = options.delivery;
    this.#report = options.report;
    this.#answer = options.answer;
    this.#now = options.now ?? Date.now;
  }

  async #settings(): Promise<BrowserSettings> {
    return browserSettingsOf(await this.#harness.snapshot(BrowserSettingsDoc, BACKGROUND_CONTEXT));
  }

  /** Bills the runs up to now and tells the owner past 80%, once a month. Clears a take-over once nothing runs. */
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
    const status = await this.#status(settings);
    const takeover = this.#meter.takeover();
    return {
      settings: {
        backend: settings.backend,
        hoursPerMonth: settings.hoursPerMonth,
        screen: settings.screen,
      },
      backends: this.#lane.backends.all.map(({ id, label, liveView, lifecycle }) => ({
        ...(lifecycle.clearProfile ? { canClearProfile: true as const } : {}),
        id,
        label,
        liveView: liveView !== undefined,
        ...(liveView?.keyboard === undefined
          ? {}
          : {
              keyboard: {
                control: liveView.keyboard.control,
                readyClass: liveView.keyboard.readyClass,
              },
            }),
      })),
      status,
      takeover:
        takeover === undefined ? { active: false } : { active: true, since: takeover.since },
      meter: reading,
    };
  }

  /** Runs `work` once the owner's earlier changes have settled (`#changes`). */
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#changes.then(work);
    this.#changes = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Runs `work`, turning a backend that fails to answer into a plain `503`. */
  async #guard<T>(what: string, work: () => Promise<BrowserReply<T>>): Promise<BrowserReply<T>> {
    try {
      return await work();
    } catch (error) {
      this.#report(`The browser: ${what} failed`, error);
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
   * every other browser still running, so it is billed now and stops costing, and ends a take-over.
   */
  update(input: unknown): Promise<BrowserReply<BrowserView>> {
    return this.#serial(() =>
      this.#guard("saving", async () => {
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
        const before = await this.#settings();
        const settings = await this.#harness.commit(
          (tx) => writeBrowserSettings(tx, patch),
          BACKGROUND_CONTEXT,
        );
        if (patch.backend !== undefined) {
          // The take-over ends with the switch even when a stop fails: Settings already says another browser or off.
          try {
            await this.#stopAll((backend) => backend.id !== settings.backend);
          } finally {
            if (patch.backend !== before.backend) await this.#lane.releaseTakeover();
          }
        }
        return { ok: true, data: await this.#view(settings, await this.#reconcile(settings)) };
      }),
    );
  }

  /**
   * The chosen browser's viewer link while it runs, view-only unless the owner has taken over. Undefined for a backend
   * with no screen.
   */
  #viewerUrl(backend: BrowserBackend): string | undefined {
    return backend.liveView?.entry(BROWSER_VIEW_PREFIX, {
      viewOnly: this.#meter.takeover() === undefined,
    });
  }

  /** Starts the chosen browser on the chosen screen, once the meter allows it, and returns its view-only link. */
  start(): Promise<BrowserReply<BrowserStarted>> {
    return this.#serial(() =>
      this.#guard("starting", async () => {
        const settings = await this.#settings();
        const ready = await this.#lane.ready(settings, this.#now());
        if (!ready.ok) return { ok: false, status: 409, reason: ready.reason };
        const status = await ready.backend.lifecycle.start(settings.screen);
        // Billed either way: a slow cold start that is still coming up already runs, and the meter's wake must know.
        const reading = await this.#reconcile(settings);
        if (status.kind !== "running" || !status.ready) {
          return {
            ok: false,
            status: 503,
            reason: "The browser didn't start; try again in a minute.",
          };
        }
        const view = await this.#view(settings, reading);
        // The look above may have stopped it (the month's hours ran out meanwhile): no link to a stopped browser.
        const entry = view.status.kind === "running" ? this.#viewerUrl(ready.backend) : undefined;
        return { ok: true, data: entry === undefined ? { view } : { view, liveViewUrl: entry } };
      }),
    );
  }

  /** Also available with the browser switched off. Never save the run being discarded. */
  clearProfile(): Promise<BrowserReply<BrowserView>> {
    return this.#serial(() =>
      this.#guard<BrowserView>("clearing browser data", async () => {
        const settings = await this.#settings();
        const targets = this.#lane.backends.all.filter((b) => b.lifecycle.clearProfile);
        if (!targets.length)
          return { ok: false, status: 409, reason: "No saved browser profile is available." };
        try {
          let failure: unknown;
          for (const backend of targets) {
            try {
              await backend.lifecycle.clearProfile?.();
            } catch (error) {
              this.#report("The browser: clearing " + backend.id + " failed", error);
              failure ??= error;
            }
          }
          if (failure !== undefined) throw failure;
        } finally {
          await this.#lane.releaseTakeover();
        }
        return { ok: true, data: await this.#view(settings, await this.#reconcile(settings)) };
      }),
    );
  }

  /** Stops every browser running on this lane, bills it now, and ends a take-over. */
  stop(): Promise<BrowserReply<BrowserView>> {
    return this.#serial(() =>
      this.#guard("stopping", async () => {
        const settings = await this.#settings();
        // The owner asked for Stop: the take-over ends even when a stop fails, and the failure is still reported.
        try {
          await this.#stopAll(() => true);
        } finally {
          await this.#lane.releaseTakeover();
        }
        return { ok: true, data: await this.#view(settings, await this.#reconcile(settings)) };
      }),
    );
  }

  /** The chosen browser, running and under the cap, or why the owner can't open it now. */
  async #running(
    settings: BrowserSettings,
  ): Promise<
    | { readonly ok: true; readonly backend: BrowserBackend; readonly reading: BrowserReading }
    | { readonly ok: false; readonly reason: string }
  > {
    const backend = this.#lane.chosen(settings);
    if (backend?.liveView === undefined) return { ok: false, reason: CANT_OPEN };
    const reading = await this.#reconcile(settings);
    if (reading.overCap) return { ok: false, reason: browserCapReason(reading) };
    const status = await backend.lifecycle.status();
    if (status.kind !== "running") return { ok: false, reason: NOT_RUNNING };
    return { ok: true, backend, reading };
  }

  /** The viewer link of the chosen browser while it runs and the month's hours allow it. Never starts one. */
  liveView(): Promise<BrowserReply<{ readonly liveViewUrl: string }>> {
    return this.#guard("opening the browser", async () => {
      const running = await this.#running(await this.#settings());
      if (!running.ok) return { ok: false, status: 409, reason: running.reason };
      const entry = this.#viewerUrl(running.backend);
      if (entry === undefined) return { ok: false, status: 409, reason: CANT_OPEN };
      return { ok: true, data: { liveViewUrl: entry } };
    });
  }

  /** The owner takes the browser: their input reaches it, and the agent's browser calls wait until Done. */
  takeOver(): Promise<BrowserReply<BrowserStarted>> {
    return this.#serial(() =>
      this.#guard("taking over", async () => {
        const settings = await this.#settings();
        const running = await this.#running(settings);
        if (!running.ok) return { ok: false, status: 409, reason: running.reason };
        // The backend learns first: a failure leaves the browser the agent's, and the owner sees why.
        await running.backend.liveView?.allowInput();
        this.#meter.takeOver(this.#now());
        const view = await this.#view(settings, running.reading);
        const entry = this.#viewerUrl(running.backend);
        return { ok: true, data: entry === undefined ? { view } : { view, liveViewUrl: entry } };
      }),
    );
  }

  /**
   * The owner hands the browser back (Done or Cancel). With `approvalId`, it first answers the `browser_ask_owner`
   * card that asked: Done approves, Cancel denies. The browser is handed back once the card is answered, and also when
   * it already ended (it timed out, it was answered elsewhere), and the answer then says so. When the card can't be
   * answered yet, the owner keeps the browser and can try again.
   */
  release(input: unknown): Promise<BrowserReply<BrowserStarted>> {
    return this.#serial(() =>
      this.#guard("handing back", async () => {
        const release = parseBrowserRelease(input);
        if (release === undefined) {
          return { ok: false, status: 400, reason: "Invalid hand-back" };
        }
        if (release.approvalId !== undefined) {
          const answered: BrowserTakeoverResult =
            this.#answer === undefined
              ? { kind: "refused", reason: "That request can't be answered here." }
              : await this.#answer(
                  release.approvalId,
                  release.decision ?? "approve",
                  release.note?.trim() || undefined,
                );
          switch (answered.kind) {
            case "answered":
              break;
            case "ended":
              await this.#lane.releaseTakeover();
              return { ok: false, status: 409, reason: answered.reason };
            case "refused":
              return { ok: false, status: 409, reason: answered.reason };
            default: {
              const _: never = answered;
              throw new Error("Unknown hand-back");
            }
          }
        }
        await this.#lane.releaseTakeover();
        const settings = await this.#settings();
        const view = await this.#view(settings, await this.#reconcile(settings));
        const backend = this.#lane.chosen(settings);
        const entry =
          view.status.kind === "running" && backend !== undefined
            ? this.#viewerUrl(backend)
            : undefined;
        return { ok: true, data: entry === undefined ? { view } : { view, liveViewUrl: entry } };
      }),
    );
  }

  /**
   * The backend whose view the Worker may serve, and whether the owner has it (input) or only watches: the chosen one,
   * while the browser is on. Its own server answers `409` when it isn't running, so this asks it nothing.
   */
  async viewBackend(): Promise<{ readonly id: string; readonly takenOver: boolean } | undefined> {
    const backend = this.#lane.chosen(await this.#settings());
    return backend?.liveView === undefined
      ? undefined
      : { id: backend.id, takenOver: this.#meter.takeover() !== undefined };
  }

  /** Stops each chosen backend that runs. One that fails is reported, and the others are still stopped. */
  async #stopAll(which: (backend: BrowserBackend) => boolean): Promise<void> {
    let failure: unknown;
    for (const backend of this.#lane.backends.all) {
      if (!which(backend)) continue;
      try {
        const status = await backend.lifecycle.status();
        if (status.kind === "running") await backend.lifecycle.stop();
      } catch (error) {
        this.#report(`The browser: stopping ${backend.id} failed`, error);
        failure ??= error;
      }
    }
    // Still a failure for the caller: the owner asked for a stop that didn't fully happen.
    if (failure !== undefined) throw failure;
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
