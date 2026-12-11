/**
 * The browser seam (MIPI-118): what core asks of a browser. Two parts:
 *
 * - **Browse and act** (`BrowserDriver`): open a public page, read it as an accessibility snapshot, click, type and take
 *   a screenshot. The `browser_*` tools use it; everything it returns is untrusted page content.
 * - **Sign in** (`BrowserSignIn`, PR 3c): the vault signs in to a site through the browser and the owner takes over
 *   when needed. The seam never sees a Vault ID or storage: the vault resolves the login, checks the host, and passes
 *   plain values, and the model never sees a page in sign-in mode.
 *
 * A backend is an optional extension's (`MipiExtension.browserBackends`): the cloud sandbox's container today, others
 * (Browser Run, a bridged browser on the owner's computer) later. A backend whose bindings are missing on a lane is
 * off, and a tool that needs one refuses with a clear message.
 *
 * Core code: it names no door, extension, provider or site.
 */
/** Reads one Worker binding of any type (a Durable Object namespace, a service) by name; undefined when unset. */
export type ReadBinding = (name: string) => unknown;

/**
 * A refusal or failure whose message is safe for the model and the owner: the backend's own plain words, never a page's
 * text, a cookie or an internal address. Any other error a driver throws is reported without its text.
 */
export class BrowserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserError";
  }
}

/** Where the browser is after an action. */
export interface BrowserPage {
  readonly url: string;
  readonly title: string;
  /** The action opened a new tab, and the browser now works in it. */
  readonly newTab?: boolean;
}

/** A page read as text: its accessibility tree, one node per line. */
export interface BrowserSnapshot extends BrowserPage {
  /**
   * Each node a click or typing can act on carries a ref such as `[e12]`, valid until the next snapshot. Page text,
   * so untrusted.
   */
  readonly text: string;
  /** Whether the tree was longer than the limit and was cut. */
  readonly cut: boolean;
}

/** A viewport screenshot. */
export interface BrowserScreenshot {
  /** Where the tab was when it was taken. */
  readonly url: string;
  readonly mimeType: "image/jpeg";
  /** Base64, at most the byte limit the caller gave once decoded. */
  readonly data: string;
}

/**
 * One browser for browsing and acting. Methods throw `BrowserError` with a plain reason (a ref that no longer exists, a
 * page that didn't load in time). Every method reports where the tab is, and the caller checks that address after
 * each call (an open, a click, or a page that redirected on its own), leaving with `blank` when it's refused.
 */
export interface BrowserDriver {
  /** Opens `url` (already checked by the caller) in the browser's tab, starting the browser when it isn't running. */
  open(url: string): Promise<BrowserPage>;
  /** Reads the current page, at most `maxChars` characters of tree. */
  snapshot(maxChars: number): Promise<BrowserSnapshot>;
  /** Clicks the node `ref` from the latest snapshot. */
  click(ref: string): Promise<BrowserPage>;
  /** Focuses the node `ref`, replaces its text with `text`, and presses Enter when `submit`. */
  type(ref: string, text: string, submit: boolean): Promise<BrowserPage>;
  /** The visible part of the page as a JPEG of at most `maxBytes` bytes. */
  screenshot(maxBytes: number): Promise<BrowserScreenshot>;
  /** Leaves the page for `about:blank`. */
  blank(): Promise<void>;
}

/** A browser backend, running on this lane. */
export interface BrowserBackend {
  /** Stable id, for Settings → Browser (PR 3b): lowercase, digits and dashes. */
  readonly id: string;
  /** Shown to the owner. */
  readonly label: string;
  readonly driver: BrowserDriver;
  /** Sign-in and takeover (PR 3c); absent until the backend supports them. */
  readonly signIn?: BrowserSignIn;
}

/** What an optional extension registers: a backend made from the lane's bindings, or none when they're missing. */
export interface BrowserBackendRegistration {
  readonly id: string;
  create(readBinding: ReadBinding): BrowserBackend | undefined;
}

/** The backends running on this lane, in registration order. */
export interface BrowserBackends {
  readonly all: readonly BrowserBackend[];
  /** The backend the tools use: the first one running until Settings → Browser chooses (PR 3b). */
  readonly current: BrowserBackend | undefined;
}

export const NO_BROWSERS: BrowserBackends = { all: [], current: undefined };

/** Why no browser runs here, for the model and the owner. */
export const NO_BROWSER_REASON =
  "No browser is set up on this MiPi. The owner can turn one on where it is supported; until then, use web_fetch to read a page.";

/**
 * Builds the lane's backends from the extensions' registrations. A duplicate or malformed id is a wiring mistake and
 * throws, so the agent refuses to open rather than run half of it.
 */
export function createBrowserBackends(
  registrations: readonly {
    readonly owner: string;
    readonly registration: BrowserBackendRegistration;
  }[],
  readBinding: ReadBinding = () => undefined,
): BrowserBackends {
  const owners = new Map<string, string>();
  for (const { owner, registration } of registrations) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(registration.id)) {
      throw new Error(
        `"${owner}" registers a browser backend with an invalid id "${registration.id}"`,
      );
    }
    const other = owners.get(registration.id);
    if (other !== undefined) {
      throw new Error(
        `Browser backend "${registration.id}" is registered by both "${other}" and "${owner}"`,
      );
    }
    owners.set(registration.id, owner);
  }
  const all: BrowserBackend[] = [];
  for (const { owner, registration } of registrations) {
    const backend = registration.create(readBinding);
    if (backend === undefined) continue;
    if (backend.id !== registration.id) {
      throw new Error(
        `"${owner}" registers browser backend "${registration.id}" but creates "${backend.id}"`,
      );
    }
    all.push(backend);
  }
  return { all, current: all[0] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Sign in (PR 3c). Types only: no backend implements them yet.

/** Where a browser may go while signing in: the guardrail list fixed when the session starts. */
export interface BrowserGuard {
  /** The login's own host, always allowed. */
  readonly host: string;
  /**
   * Sign-in provider hosts the owner added or approved: exact hosts or `*.host`. `*.example.com` does not match
   * `example.com`, so both are listed when both are needed.
   */
  readonly providerHosts: readonly string[];
  /** Whether common CDNs may load during sign-in (Settings → Browser). */
  readonly commonCdns: boolean;
}

/** How the owner takes over: a link to open (Browser Run Live View), or a window already on their screen. */
export type BrowserTakeover =
  | {
      readonly kind: "url";
      /** Returned once, in the start response only: never stored, logged, put on the socket or sent to Telegram. */
      readonly url: string;
      /** When the link stops opening; a viewer already connected stays. */
      readonly expiresAt: number;
    }
  | { readonly kind: "window" };

/** One browser cookie as the browser reports it, before the vault decides which belong to the login's host. */
export interface BrowserCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly hostOnly: boolean;
  readonly path: string;
  /** Seconds since the epoch; absent for a session cookie. */
  readonly expires?: number;
  readonly secure: boolean;
}

/** An open browser for one sign-in. Every method may throw when the browser is gone; the caller then closes it. */
export interface BrowserSignInSession {
  /** The backend's id for the session: what `app_browser_sessions` keeps to reconnect or close it. */
  readonly id: string;
  /**
   * Types the login into the page when its current origin is exactly `origin`, finding the fields best-effort (the
   * configured names, then a password field and the visible text or email field before it), and checks the origin
   * again before the password on a two-step form. False when the fields weren't found: the owner takes over then.
   */
  fillCredentials(
    origin: string,
    username: string,
    password: string,
    fields?: { readonly username?: string; readonly password?: string },
  ): Promise<boolean>;
  /** Every cookie the browser holds; the vault keeps those for the login's host and scrubs all of them. */
  cookies(): Promise<readonly BrowserCookie[]>;
  /** The page's current address. */
  currentUrl(): Promise<string>;
  /** Hands the browser to the owner. */
  takeover(): Promise<BrowserTakeover>;
  /** Closes the browser. Safe to call twice. */
  close(): Promise<void>;
}

/** A backend's sign-in half. */
export interface BrowserSignIn {
  /** Opens a browser at `page` under `guard`. */
  open(page: string, guard: BrowserGuard): Promise<BrowserSignInSession>;
  /** Reconnects to a session that is still open (after the Durable Object woke), or undefined when it's gone. */
  reconnect(id: string): Promise<BrowserSignInSession | undefined>;
}
