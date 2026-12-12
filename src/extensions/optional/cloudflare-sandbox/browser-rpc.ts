/**
 * What `MipiSandbox`'s methods take and return over Durable Object RPC (MIPI-118). A thrown error loses its class across
 * RPC, so a refusal comes back as a value: `{ ok: false, reason }`, in words the model and the owner may see.
 *
 * Shared by the sandbox (which never imports Pi Durable) and the backend in the agent, so it imports nothing.
 */
export type BrowserCall<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export interface PageValue {
  readonly url: string;
  readonly title: string;
  /** The action opened a new tab, and the browser now works in it. */
  readonly newTab?: boolean;
}

/** Where the tab is, and which browser run and tab it is: what an approval waiting on this page binds to. */
export interface BoundPageValue extends PageValue {
  /** The container run going now; a restarted browser has another. */
  readonly runId?: string;
  /** The tab MiPi works in (its DevTools target id). */
  readonly tabId?: string;
}

/**
 * A Vault login to type into the page open now (PR 3d). The password is used once and kept nowhere. The expected
 * values are what the owner approved: the call refuses before touching a field if the browser moved on since.
 */
export interface FillLoginRequest {
  /** The approved origin, exactly: `https://host[:port]`. */
  readonly origin: string;
  readonly username: string;
  readonly password: string;
  readonly expectedPathname?: string;
  readonly expectedRunId?: string;
  readonly expectedTabId?: string;
  /** A saved form login's field names: hints only, checked like any field. */
  readonly fields?: { readonly username?: string; readonly password?: string };
}

export interface FillLoginValue extends PageValue {
  readonly next?: "code";
  /** Both fields went in and the form was sent, or only the username (the site asked for something else next). */
  readonly stage: "filled" | "username-only";
}

export interface SnapshotValue extends PageValue {
  readonly text: string;
  readonly cut: boolean;
}

export interface ScreenshotValue {
  /** Where the tab was when the screenshot was taken, for the landed-address check. */
  readonly url: string;
  /** A base64 JPEG. */
  readonly data: string;
}

/** Desktop or phone: the virtual screen Chromium draws on, fixed for the container's life. */
export type SandboxScreen = "desktop" | "phone";

export type SandboxStatus =
  | { readonly kind: "unavailable" }
  | { readonly kind: "stopped" }
  | {
      readonly kind: "running";
      readonly screen: SandboxScreen | null;
      readonly ready: boolean;
      /** When this run started; absent for a container started before runs were recorded. */
      readonly startedAt?: number;
    };

/** One run of the container, for the agent's meter: `endedAt` is absent while it runs. */
export interface SandboxRun {
  readonly runId: string;
  readonly startedAt: number;
  readonly endedAt?: number;
}

/** The sandbox's methods, as the backend calls them on its stub. */
export interface SandboxBrowser {
  status(): Promise<SandboxStatus>;
  start(screen: SandboxScreen): Promise<SandboxStatus>;
  stop(): Promise<SandboxStatus>;
  clearProfile(): Promise<void>;
  /** The run going now, if any, and every ended run not yet acknowledged. */
  runs(): Promise<readonly SandboxRun[]>;
  acknowledge(runIds: readonly string[]): Promise<void>;
  /**
   * The browser's view, below its route's prefix. A WebSocket marked `X-Mipi-View-Only: 1` (the Worker sets it while
   * the owner only watches) carries no input to the browser.
   */
  fetch(request: Request): Promise<Response>;
  /** The owner took the browser over: views opened for them from now on carry input. */
  allowInput(): Promise<void>;
  /** The owner handed the browser back: no view carries input any more, open or opening. */
  viewOnly(): Promise<void>;
  /** Where the tab is now; refuses when the container isn't running, and never starts it. */
  browserPage(): Promise<BrowserCall<BoundPageValue>>;
  browserOpen(url: string, screen: SandboxScreen): Promise<BrowserCall<PageValue>>;
  browserSnapshot(maxChars: number): Promise<BrowserCall<SnapshotValue>>;
  browserClick(ref: string): Promise<BrowserCall<PageValue>>;
  browserType(ref: string, text: string, submit: boolean): Promise<BrowserCall<PageValue>>;
  browserScreenshot(maxBytes: number): Promise<BrowserCall<ScreenshotValue>>;
  /** Types a Vault login into the page open now and submits it; never starts a stopped container. */
  browserFillLogin(request: FillLoginRequest): Promise<BrowserCall<FillLoginValue>>;
  /** Leaves the page for `about:blank`: the backend's answer to a page that landed somewhere refused. */
  browserBlank(): Promise<BrowserCall<PageValue>>;
}
