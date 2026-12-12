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
 * off, and a tool that needs one refuses with a clear message. Which one the tools use is the owner's choice in
 * Settings → Browser (`browser-settings.ts`), off until they pick one (PR 3b).
 *
 * Every backend reports its runs (`BrowserLifecycle.runs`): when its browser started and stopped, for the one
 * container-hours meter (`browser-meter.ts`). One that has a screen the owner can watch serves it (`BrowserLiveView`).
 *
 * Core code: it names no door, extension, provider or site.
 */
/**
 * Set by the Worker on every request to a backend's view while the owner only watches (PR 3c): the backend drops the
 * viewer's input then. The Worker strips any copy a request carried, so only it can set this.
 */
export const BROWSER_VIEW_ONLY_HEADER = "X-Mipi-View-Only";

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
  /**
   * Where the tab is now, without starting a stopped browser (it throws `BrowserError` then). Read by
   * `browser_ask_owner`, so the site the owner is asked about is the tab's real one, never the model's words.
   */
  page(): Promise<BrowserPage>;
  /**
   * Opens `url` (already checked by the caller) in the browser's tab, starting the browser on `screen` when it isn't
   * running.
   */
  open(url: string, screen: BrowserScreen): Promise<BrowserPage>;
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

/** The screen a browser draws on, fixed for one run: Settings → Browser chooses it for the next start. */
export type BrowserScreen = "desktop" | "phone";

export const BROWSER_SCREENS: readonly BrowserScreen[] = ["desktop", "phone"];

/** Where a backend's browser is. */
export type BrowserStatus =
  | { readonly kind: "unavailable" }
  | { readonly kind: "stopped" }
  | {
      readonly kind: "running";
      readonly screen: BrowserScreen | null;
      /** Whether its screen answers yet (a cold start takes up to a minute). */
      readonly ready: boolean;
      /** When this run started; absent from a run the backend didn't record (one started before PR 3b). */
      readonly startedAt?: number;
    };

/**
 * One run of a backend's browser, from start to stop, as the meter bills it. `endedAt` is absent while it runs. A
 * backend counts a run as ended at its last activity plus its idle timeout when it stopped on its own, since it was
 * billed until then.
 */
export interface BrowserRun {
  readonly runId: string;
  readonly startedAt: number;
  readonly endedAt?: number;
}

/** Starting, stopping and the runs of a backend's browser. */
export interface BrowserLifecycle {
  status(): Promise<BrowserStatus>;
  /** Starts the browser on `screen` (a running one keeps its screen) and waits until it is ready. */
  start(screen: BrowserScreen): Promise<BrowserStatus>;
  stop(): Promise<BrowserStatus>;
  /** The running run, if any, and every ended run not yet acknowledged, oldest first. */
  runs(): Promise<readonly BrowserRun[]>;
  /** Forgets ended runs the meter has billed. A run still going, or one unknown, is left alone. */
  acknowledge(runIds: readonly string[]): Promise<void>;
}

/**
 * The owner's view of a backend's screen, served under core's `/api/browser/view/` route. The Worker strips the
 * prefix, checks the owner and the request's origin, and passes the rest here; nothing of the owner's (cookies, the
 * Access token) reaches the backend.
 */
export interface BrowserLiveView {
  /**
   * The page to open below `prefix` (the route's path, such as `/api/browser/view`), with what its viewer needs. With
   * `viewOnly`, the viewer sends no input: the owner watches. The server drops input from a watching viewer too.
   */
  entry(prefix: string, options?: { readonly viewOnly?: boolean }): string;
  /**
   * The viewer's own way to open a phone's on-screen keyboard, if it has one. The Workbench offers its own Keyboard
   * button that clicks it (the viewer is served from MiPi's own origin), so the owner doesn't have to find it.
   */
  readonly keyboard?: BrowserViewerKeyboard;
  /** Serves one request below the prefix (`/vnc.html`, the WebSocket), the prefix already removed. */
  fetch(request: Request): Promise<Response>;
  /**
   * The owner handed the browser back: views already open stop carrying input. The view-only mark is read when a view
   * opens, so without this a view opened during a take-over would keep driving the browser after it ends.
   */
  viewOnly(): Promise<void>;
  /**
   * The owner took the browser over: views opened for them from now on carry input. The backend holds this itself,
   * so a view that opens while the owner hands back is decided by the backend's own state, not a mark read earlier.
   */
  allowInput(): Promise<void>;
}

/**
 * A viewer's keyboard control (`BrowserLiveView.keyboard`). Both are plain names: letters, digits, `_` and `-`.
 *
 * - `control`: the id of the element that opens the keyboard when clicked.
 * - `readyClass`: a class the viewer puts on its page's root element once the control works (its script has wired it
 *   up). The control can be in the page before that, when a click does nothing.
 */
export interface BrowserViewerKeyboard {
  readonly control: string;
  readonly readyClass: string;
}

/** A browser backend, running on this lane. */
export interface BrowserBackend {
  /** Stable id, for Settings → Browser: lowercase, digits and dashes. */
  readonly id: string;
  /** Shown to the owner. */
  readonly label: string;
  readonly driver: BrowserDriver;
  readonly lifecycle: BrowserLifecycle;
  /** Absent for a backend whose browser has no screen to watch. */
  readonly liveView?: BrowserLiveView;
  /** Sign-in and takeover (PR 3c); absent until the backend supports them. */
  readonly signIn?: BrowserSignIn;
}

/** What an optional extension registers: a backend made from the lane's bindings, or none when they're missing. */
export interface BrowserBackendRegistration {
  readonly id: string;
  create(readBinding: ReadBinding): BrowserBackend | undefined;
}

/** The backends running on this lane, in registration order. Settings → Browser chooses which one the tools use. */
export interface BrowserBackends {
  readonly all: readonly BrowserBackend[];
}

export const NO_BROWSERS: BrowserBackends = { all: [] };

/** Why no browser runs here, for the model and the owner. */
export const NO_BROWSER_REASON =
  "No browser is set up on this MiPi. The owner can turn one on where it is supported; until then, use web_fetch to read a page.";

/** Why the browser refuses while the owner has it off in Settings. */
export const BROWSER_OFF_REASON =
  "The browser is off. The owner can turn it on in Settings → Browser; until then, use web_fetch to read a page.";

/** A name in a viewer's page (`BrowserViewerKeyboard`): a plain id or class. */
const VIEWER_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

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
    const keyboard = backend.liveView?.keyboard;
    if (
      keyboard !== undefined &&
      !(VIEWER_NAME_PATTERN.test(keyboard.control) && VIEWER_NAME_PATTERN.test(keyboard.readyClass))
    ) {
      throw new Error(`Browser backend "${backend.id}" names an invalid keyboard control`);
    }
    all.push(backend);
  }
  return { all };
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
