/**
 * Settings → Browser as `/api/browser` sends it (MIPI-118 PR 3b): shared by the agent, the Worker and the web app, so
 * it imports nothing.
 */

export type BrowserScreenView = "desktop" | "phone";

/** Where the chosen browser is: `off` while none is chosen, `unavailable` when the chosen one doesn't run here. */
export type BrowserStatusView =
  | { readonly kind: "off" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "stopped" }
  | {
      readonly kind: "running";
      readonly screen: BrowserScreenView | null;
      readonly ready: boolean;
      readonly startedAt?: number;
    };

export interface BrowserView {
  readonly settings: {
    /** `off`, or a backend's id. */
    readonly backend: string;
    readonly hoursPerMonth: number;
    readonly screen: BrowserScreenView;
  };
  /** The backends that run on this lane: none on a lane without one. */
  readonly backends: readonly {
    readonly id: string;
    readonly label: string;
    readonly liveView: boolean;
  }[];
  readonly status: BrowserStatusView;
  /** Whether the owner has the browser now (Take over, PR 3c): the agent's browser calls wait until Done. */
  readonly takeover: { readonly active: boolean; readonly since?: number };
  /** This UTC month's container hours. */
  readonly meter: {
    readonly month: string;
    readonly usedSeconds: number;
    readonly limitHours: number;
    readonly percent: number;
    readonly overCap: boolean;
  };
}

/**
 * A start's, take-over's or hand-back's answer. The viewer's link is in this response only, never stored or sent
 * anywhere else: view-only while the owner watches, with input once they take over.
 */
export interface BrowserStarted {
  readonly view: BrowserView;
  readonly liveViewUrl?: string;
}

/**
 * What a browser approval card asks (PR 3c), on `ApprovalSummary.browserRequest`:
 *
 * - `takeover`: `browser_ask_owner` needs the owner in the browser on `site` (the tab's real host). Approve is Done.
 * - `enable`: a browser tool needs the browser turned on; approving chooses `backendId` in Settings → Browser.
 */
export type BrowserRequest =
  | { readonly kind: "takeover"; readonly site: string; readonly reason: string }
  | {
      readonly kind: "enable";
      readonly backendId: string;
      readonly backendLabel: string;
      readonly hoursPerMonth: number;
    };

/** `POST /api/browser/release`: hand the browser back, and answer the `browser_ask_owner` card that asked, if any. */
export interface BrowserRelease {
  readonly approvalId?: string;
  readonly decision?: "approve" | "deny";
  readonly note?: string;
}

export type BrowserReply<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: 400 | 409 | 503; readonly reason: string };
