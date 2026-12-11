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
  /** This UTC month's container hours. */
  readonly meter: {
    readonly month: string;
    readonly usedSeconds: number;
    readonly limitHours: number;
    readonly percent: number;
    readonly overCap: boolean;
  };
}

/** A start's answer: the Live View link is in this response only, never stored or sent anywhere else. */
export interface BrowserStarted {
  readonly view: BrowserView;
  readonly liveViewUrl?: string;
}

export type BrowserReply<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: 400 | 409 | 503; readonly reason: string };
