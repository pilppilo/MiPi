/**
 * The browser seam (MIPI-118): what core asks of a browser to sign in to a site. A browser is an optional extension
 * (Cloudflare Browser Run on Workers, a local Chrome when MiPi runs locally); with none turned on, a sign-in that needs
 * one refuses with `BROWSER_ROUTE` (`vault-login.ts`).
 *
 * The seam never sees a Vault ID or storage: the vault resolves the login, checks the host, and passes plain values.
 * It signs in only, then hands back cookies; everything after that stays plain HTTP through the vault, and the model
 * never sees a page in sign-in mode.
 *
 * Types only for now: no backend implements it yet (Slice 3), and the cookie jar the session hands back waits for the
 * spike (MIPI-118 revision 5).
 *
 * Core code: it names no door, extension, provider or site.
 */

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
export interface BrowserSession {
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

/** A browser backend, as an optional extension registers it. */
export interface BrowserBackend {
  /** Shown in Settings → Browser. */
  readonly label: string;
  /** Opens a browser at `page` under `guard`. */
  open(page: string, guard: BrowserGuard): Promise<BrowserSession>;
  /** Reconnects to a session that is still open (after the Durable Object woke), or undefined when it's gone. */
  reconnect(id: string): Promise<BrowserSession | undefined>;
}
