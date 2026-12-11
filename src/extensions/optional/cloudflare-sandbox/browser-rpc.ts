/**
 * What `MipiSandbox`'s browser methods return over Durable Object RPC (MIPI-118). A thrown error loses its class across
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

/** The sandbox's browser methods, as the backend calls them on its stub. */
export interface SandboxBrowser {
  browserOpen(url: string): Promise<BrowserCall<PageValue>>;
  browserSnapshot(maxChars: number): Promise<BrowserCall<SnapshotValue>>;
  browserClick(ref: string): Promise<BrowserCall<PageValue>>;
  browserType(ref: string, text: string, submit: boolean): Promise<BrowserCall<PageValue>>;
  browserScreenshot(maxBytes: number): Promise<BrowserCall<ScreenshotValue>>;
  /** Leaves the page for `about:blank`: the backend's answer to a page that landed somewhere refused. */
  browserBlank(): Promise<BrowserCall<PageValue>>;
}
