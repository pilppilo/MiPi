/**
 * Settings → Browser (MIPI-118 PR 3b): which backend the browser tools use, the monthly container-hours cap, the screen
 * the next start draws on, and the month the owner was last told the meter passed 80%. Stored in the agent's session,
 * so every agent (and every test harness) has its own.
 *
 * The browser is off until the owner picks a backend: a lane that has one bound doesn't start paying for a container
 * on its own.
 *
 * Core code: it names no door, extension or provider.
 */
import { defineDoc, type Tx } from "./pi/durable.ts";
import { BROWSER_SCREENS, type BrowserScreen } from "./browser.ts";
import type { Delivery } from "./delivery.ts";
import { utcMonth } from "./browser-sessions.ts";

export const BROWSER_SETTINGS_KIND = "app.browser-settings";

/** No backend: the tools refuse, and nothing starts. */
export const BROWSER_OFF = "off";

/** 50 running hours a month: about $1.63 over Workers Paid at ~20% CPU on `standard-1` (cost review, 2026-12-11). */
export const DEFAULT_BROWSER_HOURS = 50;
/** Every hour of a 31-day month. */
export const MAX_BROWSER_HOURS = 744;
/** The share of the cap past which the owner is told, once a month. */
export const BROWSER_NOTICE_PERCENT = 80;

type StoredBrowserSettings = {
  /** `off`, or a backend's id. Absent: off. */
  backend?: string;
  hoursPerMonth?: number;
  screen?: BrowserScreen;
  /** The UTC month (`2026-12`) the owner was told the meter passed 80%. */
  noticeMonth?: string;
};

export const BrowserSettingsDoc = defineDoc<StoredBrowserSettings>({
  kind: BROWSER_SETTINGS_KIND,
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export interface BrowserSettings {
  readonly backend: string;
  readonly hoursPerMonth: number;
  readonly screen: BrowserScreen;
  readonly noticeMonth?: string;
}

const isHours = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_BROWSER_HOURS;

const isScreen = (value: unknown): value is BrowserScreen =>
  typeof value === "string" && (BROWSER_SCREENS as readonly string[]).includes(value);

/** The stored settings with their defaults. Stored data an older build may have written: anything odd reads as unset. */
export function browserSettingsOf(stored: StoredBrowserSettings | undefined): BrowserSettings {
  const backend = stored?.backend;
  const noticeMonth = stored?.noticeMonth;
  return {
    backend: typeof backend === "string" && backend !== "" ? backend : BROWSER_OFF,
    hoursPerMonth: isHours(stored?.hoursPerMonth) ? stored.hoursPerMonth : DEFAULT_BROWSER_HOURS,
    screen: isScreen(stored?.screen) ? stored.screen : "desktop",
    ...(typeof noticeMonth === "string" ? { noticeMonth } : {}),
  };
}

/** The settings, read in the caller's commit. */
export async function readBrowserSettings(tx: Tx): Promise<BrowserSettings> {
  return browserSettingsOf(await tx.doc(BrowserSettingsDoc));
}

/** What the owner may change from Settings → Browser. */
export interface BrowserSettingsPatch {
  readonly backend?: string;
  readonly hoursPerMonth?: number;
  readonly screen?: BrowserScreen;
}

/**
 * A patch from the web, checked at the trust boundary: a backend id (or `off`), whole hours from 1 to 744, a screen.
 * Undefined when anything is wrong or nothing is set.
 */
export function parseBrowserSettingsPatch(input: unknown): BrowserSettingsPatch | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const entries = Object.entries(input);
  if (entries.length === 0) return undefined;
  const patch: { backend?: string; hoursPerMonth?: number; screen?: BrowserScreen } = {};
  for (const [name, value] of entries) {
    switch (name) {
      case "backend":
        if (typeof value !== "string" || !/^(off|[a-z][a-z0-9-]{0,31})$/.test(value)) {
          return undefined;
        }
        patch.backend = value;
        break;
      case "hoursPerMonth":
        if (!isHours(value)) return undefined;
        patch.hoursPerMonth = value;
        break;
      case "screen":
        if (!isScreen(value)) return undefined;
        patch.screen = value;
        break;
      default:
        return undefined;
    }
  }
  return patch;
}

/** Writes a checked patch in the caller's commit; returns the settings after it. */
export async function writeBrowserSettings(
  tx: Tx,
  patch: BrowserSettingsPatch,
): Promise<BrowserSettings> {
  const doc = await tx.doc(BrowserSettingsDoc);
  if (patch.backend !== undefined) doc.backend = patch.backend;
  if (patch.hoursPerMonth !== undefined) doc.hoursPerMonth = patch.hoursPerMonth;
  if (patch.screen !== undefined) doc.screen = patch.screen;
  return browserSettingsOf(doc);
}

/** The meter as the owner and the tools see it, for the current UTC month. */
export interface BrowserReading {
  readonly month: string;
  readonly usedSeconds: number;
  readonly limitHours: number;
  /** Whole percent of the cap used, not capped at 100. */
  readonly percent: number;
  readonly overCap: boolean;
}

export function browserReading(
  usedSeconds: number,
  hoursPerMonth: number,
  now: number,
): BrowserReading {
  const limit = hoursPerMonth * 3600;
  return {
    month: utcMonth(now),
    usedSeconds,
    limitHours: hoursPerMonth,
    percent: Math.floor((usedSeconds / limit) * 100),
    overCap: usedSeconds >= limit,
  };
}

const hours = (seconds: number): string => (seconds / 3600).toFixed(1);

/** Why the tools refuse once the month's hours are used. */
export const browserCapReason = (reading: BrowserReading): string =>
  `The browser used this month's ${reading.limitHours} hours (UTC). The owner can raise the limit in Settings → Browser; it resets on the 1st.`;

/**
 * The owner's one notice a month that the meter passed 80%, in the caller's commit, wherever delivery says the owner
 * is (as the spend cap's notice). With nobody to tell, the month isn't marked, so a later look tells. Under 80% (a
 * new month, or the owner raised the cap) the mark is cleared, so passing 80% again tells again.
 */
export async function noticeBrowserHours(
  tx: Tx,
  delivery: Pick<Delivery, "tellOwner">,
  reading: BrowserReading,
  now: number,
): Promise<void> {
  const doc = await tx.doc(BrowserSettingsDoc);
  if (reading.percent < BROWSER_NOTICE_PERCENT) {
    if (doc.noticeMonth === reading.month) delete doc.noticeMonth;
    return;
  }
  if (doc.noticeMonth === reading.month) return;
  const told = await delivery.tellOwner(
    tx,
    {
      // Delivery enqueues an id once, so each crossing needs its own. A second crossing in a month follows a change of
      // the limit, and the hours used keep the id new even when the limit goes back to an earlier value.
      id: `browser-hours:${reading.month}:${reading.limitHours}:${Math.floor(reading.usedSeconds)}`,
      text: `The browser has used ${hours(reading.usedSeconds)} of its ${reading.limitHours} hours this month (UTC). At ${reading.limitHours} it stops until the 1st; the limit is in Settings → Browser.`,
    },
    now,
  );
  if (told) doc.noticeMonth = reading.month;
}
