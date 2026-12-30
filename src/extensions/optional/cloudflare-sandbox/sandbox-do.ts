import { agentObjectId } from "../../../lib/identity.ts";
/**
 * `MipiSandbox`: the cloud sandbox's container (MIPI-25), one Durable Object per sandbox. It runs the `browser` image
 * (plain headful Chromium behind noVNC), proxies the owner's Live View to it, and drives the browser for the agent over
 * the DevTools protocol (MIPI-118: `browserOpen` and the rest, called by the backend in `backend.ts`). `sandbox_exec`
 * and `sandbox_files` come later on the same class.
 *
 * It keeps the container's runs for the agent's meter (PR 3b): each start opens a run, and each browser call or the
 * owner's own input in the Live View (a key, the pointer, the clipboard; not the screen updates it receives) moves the
 * run's idle deadline 10 minutes on. At the deadline the alarm stops the container, Live View open or not, and the run
 * ends there; a container that stopped on its own ends its run at its last activity plus the idle tail, since it was
 * billed until then. The agent pulls the runs (`runs`), bills each ended one once and acknowledges it.
 *
 * It uses `this.ctx.container` directly (scheduling policy `durable_object`): no `@cloudflare/sandbox` and no
 * `nodejs_compat`. It never imports `@earendil-works/*` and holds no secret: the container gets no lane key, only its
 * screen size. A Vault sign-in (PR 3d, `browserFillLogin`) passes a login through, typed into the page and kept
 * nowhere: not in storage, a log or an error.
 */
import { parseVaultKey } from "../../../lib/vault-key.ts";
import { profilePath, restoreProfile, saveProfile } from "./profile.ts";
import { DurableObject } from "cloudflare:workers";
import type {
  BoundPageValue,
  BrowserCall,
  FillLoginRequest,
  FillLoginValue,
  PageValue,
  SandboxBrowser,
  SandboxRun,
  SandboxScreen,
  SandboxStatus,
  ScreenshotValue,
  SnapshotValue,
} from "./browser-rpc.ts";
import { BROWSER_VIEW_ONLY_HEADER } from "../../../agent/browser.ts";
import { CdpConnection, CdpError } from "./cdp.ts";
import { ViewerStream } from "./viewer-stream.ts";
import {
  actAndFollow,
  type AttachedPage,
  attachToPage,
  clickNode,
  currentPage,
  dismissDialogs,
  documentMark,
  navigate,
  type PageInfo,
  readTree,
  screenshot,
  typeInto,
} from "./page-actions.ts";
import { asksForCode, fillLogin, passwordStillMasked, type SensitiveFill } from "./sign-in.ts";

/** noVNC and its WebSocket, inside the container. */
const VIEW_PORT = 6080;
/** The DevTools protocol, relayed from Chromium's loopback port by socat (`start.sh`). */
const CDP_PORT = 9223;
/**
 * The address the DevTools requests use. Chromium answers only a loopback or IP `Host`, and a Workers fetch sends the
 * URL's host, so the URL names the relay's own loopback address.
 */
const CDP_ORIGIN = `http://127.0.0.1:${CDP_PORT}`;
const CDP_READY_TIMEOUT_MS = 30_000;
/** Where the refs of the latest snapshot are kept: `e12` → the node's `backendDOMNodeId`. */
const REFS_KEY = "browser.refs";
/** The tab MiPi works in: its DevTools target id. */
const TAB_KEY = "browser.tab";
/**
 * The password field a Vault sign-in just filled, and its document (`SensitiveFill`, PR 3d): never the password. While
 * that document is open, a snapshot hides typed values and a screenshot refuses once the password could show. Kept in
 * storage, not memory, so an object that restarted between calls still hides it; cleared with the refs and the tab.
 */
const SENSITIVE_KEY = "browser.sensitive";
/** How long the WebSocket upgrade to DevTools may take. */
const CDP_CONNECT_TIMEOUT_MS = 10_000;
/**
 * The longest wait for a tab a click opened to finish loading. Without `Runtime` MiPi can't ask whether it already
 * has (its load event may fire before MiPi attaches), so the wait is short and ends at the tab's load or stop event.
 */
const NEW_TAB_LOAD_MS = 2_000;
/**
 * The Origin the Live View's WebSocket carries to websockify, which accepts no other (`ExpectOrigin` in `start.sh`). A
 * page in the browser can't send it (`.invalid` never resolves), so a page can't reach the VNC desktop through
 * 127.0.0.2 or the container's own address.
 */
const VIEW_ORIGIN = "https://mipi-sandbox.invalid";
/**
 * The container stops after this long with no browser call and no input from the owner's Live View: the alarm stops
 * it, and Cloudflare's own inactivity timeout (set again after every restart) stops it too with no request at all.
 */
export const IDLE_MS = 10 * 60 * 1000;
/** The run going now (`CurrentRun`). */
const RUN_KEY = "browser.run";
/** Ended runs the agent hasn't acknowledged yet. */
const ENDED_KEY = "browser.ended";
/**
 * Whether the owner has the browser (Take over): set by `allowInput`, cleared by `viewOnly` and whenever the container
 * stops. A view carries input only while this is set and the Worker opened it for the owner in control, so a view that
 * opens while the owner hands back can't keep input (PR 3c review).
 */
const INPUT_KEY = "browser.input";
/** How soon the alarm tries again when stopping the container at its idle deadline failed. */
export const STOP_RETRY_MS = 60_000;
/** Live View input moves the idle deadline at most this often. */
const VIEWER_TOUCH_MS = 60_000;
/** The run going now: when it started, and when it stops with no more activity. */
type CurrentRun = { readonly runId: string; readonly startedAt: number; idleUntil: number };

const READY_TIMEOUT_MS = 90_000;
const READY_POLL_MS = 1_000;
/** One readiness probe; a connect that stalls while the container boots must not eat the whole start window. */
const PROBE_TIMEOUT_MS = 1_000;

/** The only request headers that reach the container: what noVNC's files and its WebSocket need. */
const FORWARDED_HEADERS = [
  "Accept",
  "Accept-Encoding",
  "If-Modified-Since",
  "If-None-Match",
  "Sec-WebSocket-Protocol",
] as const;

const SCREEN_SIZES: Record<SandboxScreen, string> = {
  desktop: "1280x800",
  phone: "412x915",
};

/** The most bytes a WebSocket close reason may carry (RFC 6455: 125 for the frame, 2 of them for the code). */
const CLOSE_REASON_MAX_BYTES = 123;

/** `reason`, cut at a character boundary so its UTF-8 fits in a close frame. */
export function closeReason(reason: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(reason).length <= CLOSE_REASON_MAX_BYTES) return reason;
  let kept = "";
  let bytes = 0;
  for (const char of reason) {
    const size = encoder.encode(char).length;
    if (bytes + size > CLOSE_REASON_MAX_BYTES) break;
    kept += char;
    bytes += size;
  }
  return kept;
}

/**
 * Closes every socket, passing on the other side's code and reason where they can be sent. A code that can't be sent
 * (1005, 1006, 1015 and the like report a close; they aren't sent) or a refused close falls back to a plain 1000, so
 * one bad value never leaves the peer open.
 */
export function closeSockets(
  sockets: readonly Pick<WebSocket, "close">[],
  code: number,
  reason: string,
): void {
  const sent = code === 1005 || code === 1006 || code === 1015 ? 1000 : code;
  const said = closeReason(reason);
  for (const socket of sockets) {
    try {
      socket.close(sent, said);
    } catch {
      try {
        socket.close(1000);
      } catch {
        // Already closed.
      }
    }
  }
}

export class MipiSandbox extends DurableObject<Env> implements SandboxBrowser {
  /** The browser call running now; the next waits for it (`#withBrowser`). */
  #browserQueue: Promise<void> = Promise.resolve();
  /** When Live View input last moved the idle deadline. */
  #viewerTouchedAt = 0;
  /** The open views that carry input (opened during a take-over), each with what makes it view-only (`viewOnly`). */
  readonly #inputViews = new Set<() => void>();
  /** `INPUT_KEY` as last read or written; undefined until read. Written here first, so a view decides at once. */
  #inputAllowed: boolean | undefined;
  /**
   * The run record's writers, one at a time: a start, a stop, the idle alarm and a touch. A touch from Live View input
   * that raced the alarm's stop would otherwise write the run back after the stop ended it.
   */
  #lifecycle: Promise<void> = Promise.resolve();

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#lifecycle.then(work);
    this.#lifecycle = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The idle timeout doesn't survive a restart of this object; set it again while the container runs. A failure
    // here must not throw inside blockConcurrencyWhile (that resets the object), so it is caught and logged.
    const container = ctx.container;
    if (container?.running === true) {
      void ctx.blockConcurrencyWhile(async () => {
        try {
          await container.setInactivityTimeout(IDLE_MS + 120_000);
        } catch (error) {
          console.error("sandbox.idle-timeout", String(error));
        }
      });
    }
  }

  async status(): Promise<SandboxStatus> {
    const container = this.ctx.container;
    if (container === undefined) return { kind: "unavailable" };
    if (!container.running) {
      await this.#serial(() => this.#endRun(Date.now()));
      return { kind: "stopped" };
    }
    const screen = (await this.ctx.storage.get<SandboxScreen>("screen")) ?? null;
    const run = await this.ctx.storage.get<CurrentRun>(RUN_KEY);
    return {
      kind: "running",
      screen,
      ready: await this.#viewReady(),
      ...(run === undefined ? {} : { startedAt: run.startedAt }),
    };
  }

  /** The run going now, if any, and every ended run the agent hasn't acknowledged, oldest first. */
  async runs(): Promise<SandboxRun[]> {
    if (this.ctx.container?.running !== true) await this.#serial(() => this.#endRun(Date.now()));
    const ended = (await this.ctx.storage.get<SandboxRun[]>(ENDED_KEY)) ?? [];
    const run = await this.ctx.storage.get<CurrentRun>(RUN_KEY);
    return run === undefined ? ended : [...ended, { runId: run.runId, startedAt: run.startedAt }];
  }

  /**
   * Forgets ended runs the agent billed. One writer at a time (`#serial`): a run a stop ends meanwhile must not be
   * written over and lost before it is billed.
   */
  acknowledge(runIds: readonly string[]): Promise<void> {
    return this.#serial(async () => {
      const billed = new Set(runIds);
      const ended = (await this.ctx.storage.get<SandboxRun[]>(ENDED_KEY)) ?? [];
      const kept = ended.filter(({ runId }) => !billed.has(runId));
      if (kept.length !== ended.length) await this.ctx.storage.put(ENDED_KEY, kept);
    });
  }

  /**
   * The idle deadline: stops the container once nothing moved it, Live View open or not. A stop that fails leaves the
   * run recorded and tries again in a minute, so the container is never left running with nothing to stop it.
   */
  override alarm(): Promise<void> {
    return this.#serial(() => this.#idleStop());
  }

  async #idleStop(): Promise<void> {
    const run = await this.ctx.storage.get<CurrentRun>(RUN_KEY);
    if (run === undefined) return;
    const container = this.ctx.container;
    const now = Date.now();
    if (container?.running !== true) {
      await this.#endRun(now);
      return;
    }
    if (now < run.idleUntil) {
      await this.ctx.storage.setAlarm(run.idleUntil);
      return;
    }
    try {
      await this.#save(container);
      await container.destroy();
    } catch (error) {
      console.error("sandbox.idle-stop", String(error));
    }
    if (container.running) {
      await this.ctx.storage.setAlarm(now + STOP_RETRY_MS);
      return;
    }
    this.#viewerTouchedAt = 0;
    this.#inputAllowed = false;
    await this.#endRun(now);
    await this.ctx.storage.delete([
      "screen",
      REFS_KEY,
      TAB_KEY,
      INPUT_KEY,
      SENSITIVE_KEY,
      "profileRestored",
    ]);
  }

  async #initializeProfile(container: Container): Promise<void> {
    // websockify comes up while Chromium waits for the authenticated archive.
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (!(await this.#viewReady())) {
      if (!container.running || Date.now() >= deadline)
        throw new Error("Browser container did not become ready");
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
    }
    const run = async (action: "install" | "ready") => {
      const child = await container.exec(["/usr/local/bin/profile-sync.sh", action], {
        user: "browser",
        signal: AbortSignal.timeout(10000),
        stdout: "ignore",
        stderr: "ignore",
      });
      const code = await child.exitCode;
      if (code !== 0) throw new Error("Profile " + action + " exited with " + code);
    };
    let safe = true;
    let installed = false;
    try {
      const signal = AbortSignal.timeout(30000);
      // If the timeout wins, restoreProfile may still reject later; keep that from going unhandled.
      const restoring = restoreProfile(this.env, container, signal);
      void restoring.catch(() => {});
      if (
        await Promise.race([
          restoring,
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          ),
        ])
      ) {
        await run("install");
        installed = true;
      }
    } catch (error) {
      safe = false;
      console.warn("sandbox.profile.restore", String(error));
    }
    if (!installed) await run("ready");
    await this.ctx.storage.put("profileRestored", safe);
  }

  /** Starts the container on `standard-1` (Chromium needs the 4 GiB) and waits until noVNC answers. */
  async start(screen: SandboxScreen): Promise<SandboxStatus> {
    const container = this.ctx.container;
    if (container === undefined) return { kind: "unavailable" };
    await this.#serial(async () => {
      if (!container.running) {
        const image = container.images["browser"];
        if (image === undefined) throw new Error("The sandbox has no `browser` image configured.");
        // A run the container ended on its own (idle, a crash) ends before the next one opens.
        await this.#endRun(Date.now());
        const persist =
          !!this.env.BROWSER_PROFILES && parseVaultKey(this.env.MIPI_VAULT_KEY).kind === "key";
        await this.ctx.storage.put("profileRestored", false);
        if (!persist) console.warn("sandbox.profile.ephemeral");
        container.start({
          image,
          instance: "standard-1",
          // Open browsing for the spike. The build keeps it off and allows hosts through outbound handlers (MIPI-78).
          enableInternet: true,
          env: { SCREEN: SCREEN_SIZES[screen], ...(persist ? { WAIT_FOR_PROFILE: "1" } : {}) },
        });
        try {
          await this.ctx.storage.put("screen", screen);
          await this.#touchRun();
          if (persist) await this.#initializeProfile(container);
        } catch (error) {
          console.error("sandbox.profile.start", String(error));
          try {
            if (container.running) await container.destroy();
          } finally {
            if (container.running) await this.ctx.storage.setAlarm(Date.now() + STOP_RETRY_MS);
            else {
              this.#viewerTouchedAt = 0;
              this.#inputAllowed = false;
              await this.#endRun(Date.now());
              await this.ctx.storage.delete([
                "screen",
                REFS_KEY,
                TAB_KEY,
                INPUT_KEY,
                SENSITIVE_KEY,
                "profileRestored",
              ]);
            }
          }
          throw error;
        }
      } else await this.#touchRun();
    });
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await this.#viewReady()) return this.status();
      // The start script exited (no display, say): nothing will answer, so stop waiting and log how it ended.
      if (!container.running) {
        await this.#logExit();
        return this.status();
      }
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
    }
    return this.status();
  }

  // R2 may finish after exec timed out. A reset must delete after that write settles.
  #pendingSave: Promise<void> | undefined;

  async #save(container: Container) {
    try {
      if ((await this.ctx.storage.get<boolean>("profileRestored")) !== true) return;
      const signal = AbortSignal.timeout(30000);
      const saving = saveProfile(this.env, container, signal);
      this.#pendingSave = saving.catch(() => {});
      await Promise.race([
        saving,
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
      ]);
    } catch (error) {
      console.error("sandbox.profile.save", String(error));
    }
  }

  async clearProfile(): Promise<void> {
    await this.#stop(true);
  }

  stop(): Promise<SandboxStatus> {
    return this.#stop(false);
  }

  #stop(clear: boolean): Promise<SandboxStatus> {
    return this.#serial(async () => {
      const container = this.ctx.container;
      if (container === undefined) return { kind: "unavailable" };
      if (container.running) {
        if (!clear) await this.#save(container);
        await container.destroy();
      }
      this.#viewerTouchedAt = 0;
      this.#inputAllowed = false;
      await this.#endRun(Date.now());
      await this.ctx.storage.delete([
        "screen",
        REFS_KEY,
        TAB_KEY,
        INPUT_KEY,
        SENSITIVE_KEY,
        "profileRestored",
      ]);
      if (clear) {
        await this.#pendingSave;
        await this.env.BROWSER_PROFILES?.delete(await profilePath(agentObjectId(this.env)));
      }
      return { kind: "stopped" };
    });
  }

  /**
   * Moves the run's idle deadline 10 minutes on, opening a run when none is recorded (a start, or a container started
   * before runs were kept), and sets the alarm for it.
   */
  #touch(): Promise<void> {
    return this.#serial(() => this.#touchRun());
  }

  /** `#touch` inside a section that already holds the run record (`#serial`). */
  async #touchRun(): Promise<void> {
    // A touch that lands after a stop (Live View input in flight when the alarm stopped it) opens no run: it waited
    // for the stop (`#serial`), so it sees the container stopped here.
    const container = this.ctx.container;
    if (container?.running !== true) return;
    const now = Date.now();
    const run = (await this.ctx.storage.get<CurrentRun>(RUN_KEY)) ?? {
      runId: crypto.randomUUID(),
      startedAt: now,
      idleUntil: now,
    };
    run.idleUntil = now + IDLE_MS;
    await this.ctx.storage.put(RUN_KEY, run);
    await this.ctx.storage.setAlarm(run.idleUntil);
    // Cloudflare's own idle timer too, since an open Live View socket may not count as activity to it.
    await container.setInactivityTimeout(IDLE_MS + 120_000);
  }

  /**
   * Ends the run going now, if any: at `now`, or at its idle deadline if that came first (a container that stopped on
   * its own was billed until then, not until MiPi noticed). Kept for the agent until it acknowledges the run.
   */
  async #endRun(now: number): Promise<void> {
    const run = await this.ctx.storage.get<CurrentRun>(RUN_KEY);
    if (run === undefined) return;
    const ended = (await this.ctx.storage.get<SandboxRun[]>(ENDED_KEY)) ?? [];
    const endedAt = Math.max(run.startedAt, Math.min(now, run.idleUntil));
    await this.ctx.storage.put(ENDED_KEY, [
      ...ended,
      { runId: run.runId, startedAt: run.startedAt, endedAt },
    ]);
    await this.ctx.storage.delete(RUN_KEY);
    await this.ctx.storage.deleteAlarm();
  }

  async browserOpen(url: string, screen: SandboxScreen): Promise<BrowserCall<PageValue>> {
    return this.#withBrowser({ start: screen }, async (cdp, page) => {
      await this.ctx.storage.delete(REFS_KEY);
      const opened = await navigate(cdp, page.sessionId, url);
      // A `#hash` on the same page keeps its document, and a filled password with it: forgotten only with the document.
      await this.#sensitive(cdp, page);
      await this.#foreground(opened.title, "open");
      return opened;
    });
  }

  /**
   * Where the tab is now: the real address, for `browser_ask_owner`, with the run and the tab, which a sign-in's approval
   * binds to. Never starts a stopped container.
   */
  async browserPage(): Promise<BrowserCall<BoundPageValue>> {
    return this.#withBrowser("running", async (cdp, page) => {
      const run = await this.ctx.storage.get<CurrentRun>(RUN_KEY);
      const current = await currentPage(cdp, page.sessionId);
      await this.#foreground(current.title, "page");
      return {
        ...(await currentPage(cdp, page.sessionId)),
        ...(run === undefined ? {} : { runId: run.runId }),
        tabId: page.targetId,
      };
    });
  }

  async browserSnapshot(maxChars: number): Promise<BrowserCall<SnapshotValue>> {
    return this.#withBrowser("running", async (cdp, page) => {
      const sensitive = await this.#sensitive(cdp, page);
      const tree = await readTree(
        cdp,
        page.sessionId,
        maxChars,
        sensitive === undefined
          ? undefined
          : sensitive.usernameNodeId === undefined
            ? {}
            : { keep: sensitive.usernameNodeId },
      );
      await this.ctx.storage.put(REFS_KEY, tree.refs);
      return { ...(await currentPage(cdp, page.sessionId)), text: tree.text, cut: tree.cut };
    });
  }

  async browserClick(ref: string): Promise<BrowserCall<PageValue>> {
    return this.#withBrowser("running", async (cdp, page) => {
      const node = await this.#node(ref);
      return this.#act(cdp, page, () => clickNode(cdp, page.sessionId, node));
    });
  }

  async browserType(ref: string, text: string, submit: boolean): Promise<BrowserCall<PageValue>> {
    return this.#withBrowser("running", async (cdp, page) => {
      const node = await this.#node(ref);
      return this.#act(cdp, page, () => typeInto(cdp, page.sessionId, node, text, submit));
    });
  }

  async browserScreenshot(maxBytes: number): Promise<BrowserCall<ScreenshotValue>> {
    return this.#withBrowser("running", async (cdp, page) => {
      const sensitive = await this.#sensitive(cdp, page);
      if (sensitive !== undefined && !(await passwordStillMasked(cdp, page.sessionId, sensitive))) {
        throw new CdpError(
          "The page may show the password MiPi just typed, so no screenshot was taken. Take a snapshot instead, leave the page, or use browser_ask_owner.",
        );
      }
      const data = await screenshot(cdp, page.sessionId, maxBytes);
      // Read after the pixels: the address checked is the page the screenshot shows (or the one after it).
      return { url: (await currentPage(cdp, page.sessionId)).url, data };
    });
  }

  async browserBlank(): Promise<BrowserCall<PageValue>> {
    // A stopped browser shows nothing already: no need to start one to leave a page.
    if (this.ctx.container?.running !== true) {
      await this.ctx.storage.delete([REFS_KEY, TAB_KEY, SENSITIVE_KEY]);
      return { ok: true, value: { url: "about:blank", title: "" } };
    }
    return this.#withBrowser("running", async (cdp, page) => {
      await this.ctx.storage.delete([REFS_KEY, SENSITIVE_KEY]);
      return navigate(cdp, page.sessionId, "about:blank");
    });
  }

  /** A desktop consistency check only. The run, tab, path, origin and field guards still apply.
   * Untitled pages cannot be matched reliably without guessing Chromium's URL formatting.
   * Ordinary browsing continues, but Vault never fills an unidentified window.
   */
  async #foreground(title: string, operation: "open" | "page" | "action" | "login"): Promise<void> {
    const normalized = title.replace(/\s+/g, " ").trim();
    const container = this.ctx.container;
    let code: number;
    if (!normalized || title.length > 4096) {
      code = 15;
    } else if (container === undefined) {
      code = 16;
    } else {
      const signal = AbortSignal.timeout(5000);
      const check = async () => {
        const child = await container.exec(["/usr/local/bin/foreground.sh"], {
          user: "browser",
          stdin: "pipe",
          stdout: "ignore",
          stderr: "ignore",
          signal,
        });
        if (!child.stdin) return 16;
        const [, exit] = await Promise.all([
          new Response(normalized).body!.pipeTo(child.stdin, { signal }),
          child.exitCode,
        ]);
        return exit;
      };
      // Even exec itself or exitCode can stay pending after cancellation. Promise.race
      // observes late rejections too, so a stuck process cannot hold the browser queue.
      const deadline = new Promise<number>((resolve) =>
        signal.addEventListener("abort", () => resolve(17), { once: true }),
      );
      code = await Promise.race([deadline, check().catch(() => (signal.aborted ? 17 : 16))]);
    }
    if (code === 0) return;
    // 10 no window, 11 single mismatch, 12 ambiguous, 13 activation failed,
    // 14 multiple mismatches, 15 unusable title, 16 exec failed, 17 deadline.
    console.warn("sandbox.foreground", { operation, code });
    if (operation === "login") {
      throw new CdpError(
        "Couldn't confirm the sign-in window in Workbench. Nothing was typed. Check the visible tab and close any duplicate sign-in windows.",
      );
    }
  }

  /**
   * Signs in on the page open now with a login the Vault resolved (PR 3d, `sign-in.ts`). Refuses before touching a field
   * when the browser is no longer what the owner approved: another run (it restarted), another tab, or another page.
   * The password is passed on once and kept nowhere; only which field held it is kept (`SENSITIVE_KEY`).
   */
  async browserFillLogin(request: FillLoginRequest): Promise<BrowserCall<FillLoginValue>> {
    return this.#withBrowser("running", async (cdp, page) => {
      const run = await this.ctx.storage.get<CurrentRun>(RUN_KEY);
      if (request.expectedRunId !== undefined && run?.runId !== request.expectedRunId) {
        throw new CdpError(
          "The browser restarted since the owner approved this sign-in; nothing was typed.",
        );
      }
      if (request.expectedTabId !== undefined && page.targetId !== request.expectedTabId) {
        throw new CdpError(
          "The browser is on another tab than the one the owner approved; nothing was typed.",
        );
      }
      const current = await currentPage(cdp, page.sessionId);
      if (
        request.expectedPathname !== undefined &&
        URL.parse(current.url)?.pathname !== request.expectedPathname
      ) {
        throw new CdpError(
          "The page changed since the owner approved this sign-in; nothing was typed.",
        );
      }
      await this.#foreground(current.title, "login");
      const raised = await currentPage(cdp, page.sessionId);
      if (raised.url !== current.url || raised.title !== current.title) {
        throw new CdpError("The page changed while bringing it to the front; nothing was typed.");
      }
      let stage: FillLoginValue["stage"] = "username-only";
      const outcome = await actAndFollow(
        cdp,
        page,
        async () => {
          const filled = await fillLogin(
            cdp,
            page.sessionId,
            {
              origin: request.origin,
              username: request.username,
              password: request.password,
              ...(request.fields === undefined ? {} : { fields: request.fields }),
            },
            (fill) => this.ctx.storage.put(SENSITIVE_KEY, fill),
          );
          stage = filled.stage;
          return filled.page;
        },
        NEW_TAB_LOAD_MS,
      );
      if (outcome.tab !== undefined) await this.ctx.storage.put(TAB_KEY, outcome.tab.targetId);
      // The fill and the submit changed the page under any refs the model holds.
      await this.ctx.storage.delete(REFS_KEY);
      if (outcome.tab !== undefined) {
        await this.ctx.storage.delete(SENSITIVE_KEY);
      } else {
        await this.#sensitive(cdp, page);
      }
      // A navigation can race the hint. A successful submit still counts if inspection fails.
      const code = await asksForCode(cdp, (outcome.tab ?? page).sessionId).catch(() => false);
      return { ...outcome.page, stage, ...(code ? { next: "code" as const } : {}) };
    });
  }

  /**
   * The password field a sign-in filled, while its document is still the one the tab shows; cleared (and undefined)
   * once the tab loaded another document. An address a script rewrote (`pushState`, `replaceState`, a `#hash`) is the
   * same document, still holding the password: only the loader tells them apart. Without one, the address does.
   */
  async #sensitive(cdp: CdpConnection, page: AttachedPage): Promise<SensitiveFill | undefined> {
    const fill = await this.ctx.storage.get<SensitiveFill>(SENSITIVE_KEY);
    if (fill === undefined) return undefined;
    const mark = await documentMark(cdp, page.sessionId);
    const same = fill.loaderId !== "" ? mark.loaderId === fill.loaderId : mark.url === fill.url;
    if (same) return fill;
    await this.ctx.storage.delete(SENSITIVE_KEY);
    return undefined;
  }

  /** The node a ref from the latest snapshot points at. */
  async #node(ref: string): Promise<number> {
    const refs = await this.ctx.storage.get<Record<string, number>>(REFS_KEY);
    const node = refs?.[ref];
    if (typeof node !== "number") {
      throw new CdpError(`There is no element ${ref} on the latest snapshot; take a new snapshot.`);
    }
    return node;
  }

  /** Runs a click or a key, then records what it did to the tab (`actAndFollow`). */
  async #act(
    cdp: CdpConnection,
    page: AttachedPage,
    act: () => Promise<PageInfo>,
  ): Promise<PageValue> {
    const outcome = await actAndFollow(cdp, page, act, NEW_TAB_LOAD_MS);
    if (outcome.tab !== undefined) await this.ctx.storage.put(TAB_KEY, outcome.tab.targetId);
    if (outcome.refsStale) await this.ctx.storage.delete(REFS_KEY);
    // A filled password goes with its document, not with the address: another tab or another document forgets it.
    if (outcome.tab !== undefined) await this.ctx.storage.delete(SENSITIVE_KEY);
    else await this.#sensitive(cdp, page);
    await this.#foreground(outcome.page.title, "action");
    return outcome.page;
  }

  /**
   * One browser call at a time: two calls in one model turn would otherwise share the tab, or the second would connect
   * while the first is still starting the container. Each call waits for the one before it, whatever its outcome.
   */
  #withBrowser<T>(
    when: { readonly start: SandboxScreen } | "running",
    act: (cdp: CdpConnection, page: AttachedPage) => Promise<T>,
  ): Promise<BrowserCall<T>> {
    const run = this.#browserQueue.then(() => this.#browserCall(when, act));
    this.#browserQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Connects to the browser's DevTools endpoint, attaches to MiPi's tab, runs `act` and closes the connection. Only an
   * open (`start`) starts a stopped browser: reading, clicking or typing in one shows nothing, so it refuses instead of
   * paying for a start. A `CdpError` comes back as the refusal's reason; anything else is logged and named only as a
   * failure, so no internal detail reaches the model.
   */
  async #browserCall<T>(
    when: { readonly start: SandboxScreen } | "running",
    act: (cdp: CdpConnection, page: AttachedPage) => Promise<T>,
  ): Promise<BrowserCall<T>> {
    const container = this.ctx.container;
    if (container === undefined) {
      return { ok: false, reason: "The cloud browser isn't set up on this MiPi." };
    }
    let cdp: CdpConnection | undefined;
    try {
      if (!container.running) {
        // A fresh browser: the refs, the tab and any filled field of the one before are gone with it.
        await this.ctx.storage.delete([REFS_KEY, TAB_KEY, SENSITIVE_KEY]);
        if (when === "running") {
          return { ok: false, reason: "No page is open in the browser; use browser_open first." };
        }
        const status = await this.start(when.start);
        if (status.kind !== "running" || !status.ready) {
          return { ok: false, reason: "The cloud browser didn't start; try again in a minute." };
        }
      } else {
        await this.#touch();
      }
      cdp = await this.#connect();
      // Before attaching, so a dialog already open on the tab is answered too.
      dismissDialogs(cdp);
      const saved = await this.ctx.storage.get<string>(TAB_KEY);
      const page = await attachToPage(cdp, saved);
      if (page.targetId !== saved) {
        // Another tab than last time (the old one was closed, or Chromium restarted): its refs aren't this tab's.
        await this.ctx.storage.delete([REFS_KEY, SENSITIVE_KEY]);
        await this.ctx.storage.put(TAB_KEY, page.targetId);
      }
      return { ok: true, value: await act(cdp, page) };
    } catch (error) {
      if (error instanceof CdpError) return { ok: false, reason: error.message };
      console.error("sandbox.browser", String(error));
      return { ok: false, reason: "The cloud browser failed; try again." };
    } finally {
      cdp?.close();
    }
  }

  /** Opens a DevTools connection to the browser, waiting for Chromium's endpoint after a start. */
  async #connect(): Promise<CdpConnection> {
    const port = this.ctx.container!.getTcpPort(CDP_PORT);
    const deadline = Date.now() + CDP_READY_TIMEOUT_MS;
    let path: string | undefined;
    while (path === undefined) {
      try {
        const response = await port.fetch(`${CDP_ORIGIN}/json/version`, {
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        // Chromium's answer is a trust boundary: only the WebSocket path is read, and only if it's the browser's.
        const body: unknown = response.ok ? await response.json() : undefined;
        if (!response.ok) await response.body?.cancel();
        const address =
          typeof body === "object" && body !== null
            ? (body as Record<string, unknown>)["webSocketDebuggerUrl"]
            : undefined;
        if (typeof address === "string") {
          const parsed = URL.parse(address);
          if (parsed?.pathname.startsWith("/devtools/browser/") === true) path = parsed.pathname;
        }
      } catch {
        // Not up yet.
      }
      if (path === undefined) {
        // Stopped meanwhile (stop(), a crash): nothing will answer, so don't poll out the deadline.
        if (this.ctx.container?.running !== true) {
          throw new CdpError("The cloud browser stopped; open the page again.");
        }
        if (Date.now() >= deadline)
          throw new CdpError("The cloud browser didn't get ready in time.");
        await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
      }
    }
    // No Origin header: Chromium refuses a DevTools WebSocket that carries one (no --remote-allow-origins).
    const response = await port.fetch(`${CDP_ORIGIN}${path}`, {
      headers: { Upgrade: "websocket" },
      signal: AbortSignal.timeout(CDP_CONNECT_TIMEOUT_MS),
    });
    const socket = response.webSocket;
    if (socket === null) {
      await response.body?.cancel();
      throw new CdpError("The cloud browser refused the DevTools connection.");
    }
    socket.accept();
    return new CdpConnection(socket);
  }

  /**
   * The Live View: an owner's request (already authenticated by the Worker) with the route's prefix removed, passed to
   * noVNC in the container. A stopped container answers 409 and is not started here.
   *
   * Only the headers noVNC needs go in: never the owner's cookies, `Authorization`, the Access JWT or the public
   * host, since Chromium runs untrusted pages in the same container. A WebSocket is held here, one end to the viewer
   * and one to websockify. Opening it and the owner's own input through it (not the screen updates) move the run's
   * idle deadline, at most once a minute, so a forgotten tab doesn't keep the container running.
   */
  override async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container;
    if (container === undefined || !container.running) {
      return Response.json(
        { error: "The sandbox is not running. Start it first." },
        { status: 409 },
      );
    }
    const url = new URL(request.url);
    const target = `http://container${url.pathname}${url.search}`;
    const port = container.getTcpPort(VIEW_PORT);
    const headers = new Headers();
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return port.fetch(target, { method: request.method, headers });
    }

    headers.set("Upgrade", "websocket");
    headers.set("Origin", VIEW_ORIGIN);
    // Read before the last await below, so whether this view carries input is decided after it with nothing between.
    await this.#loadInputAllowed();
    const upstreamResponse = await port.fetch(target, { headers });
    const upstream = upstreamResponse.webSocket;
    if (upstream === null) {
      await upstreamResponse.body?.cancel();
      return Response.json(
        { error: "The browser view did not open a WebSocket." },
        { status: 502 },
      );
    }
    const pair = new WebSocketPair();
    const viewer = pair[0];
    const server = pair[1];
    // VNC frames are binary: take them as ArrayBuffers (the runtime default is Blob at this compatibility date).
    upstream.binaryType = "arraybuffer";
    server.binaryType = "arraybuffer";
    upstream.accept();
    server.accept();
    // Watching: the owner's keys, pointer, clipboard and screen size never reach the browser, and don't keep it awake.
    // A view carries input only if the Worker opened it for the owner in control and the owner still has the browser
    // now; one opened during a take-over turns view-only when the owner hands back (`viewOnly`). Decided here, with
    // no await since the take-over was last read, so a hand-back can't land between the check and the registration.
    let viewOnly = request.headers.get(BROWSER_VIEW_ONLY_HEADER) === "1" || !this.#inputAllowed;
    const stream = new ViewerStream();
    let downgrade = (): void => {};
    const closeBoth = (code: number, reason: string): void => {
      this.#inputViews.delete(downgrade);
      closeSockets([server, upstream], code, reason);
    };
    downgrade = (): void => {
      viewOnly = true;
      // A stream that couldn't be read went on raw while the owner had it: it can't be filtered from here on.
      if (stream.unreadable) closeBoth(1000, "The browser was handed back");
    };
    if (!viewOnly) this.#inputViews.add(downgrade);
    // A frame in flight when one side closes makes send() throw; close both instead of erroring the object.
    const send = (to: WebSocket, data: ArrayBuffer | ArrayBufferView | string): void => {
      try {
        to.send(data);
      } catch {
        closeBoth(1011, "The other side closed");
      }
    };
    server.addEventListener("message", (event) => {
      const read = stream.take(event.data as ArrayBuffer | string, !viewOnly);
      switch (read.kind) {
        case "read":
          if (read.forward.length > 0) send(upstream, read.forward);
          if (read.input && !viewOnly) this.#viewerTouch();
          return;
        // Never guessed at: a watching view that sends what can't be read is closed. The owner's passes on whole,
        // with what the stream held from earlier frames, so the server stays in step.
        case "unreadable":
          if (viewOnly) {
            closeBoth(1008, "The browser view sent something it can't read");
            return;
          }
          for (const part of read.unsent) send(upstream, part);
          this.#viewerTouch();
          return;
        default: {
          const _: never = read;
          return _;
        }
      }
    });
    upstream.addEventListener("message", (event) =>
      send(server, event.data as ArrayBuffer | string),
    );
    server.addEventListener("close", (event) => closeBoth(event.code, event.reason));
    upstream.addEventListener("close", (event) => closeBoth(event.code, event.reason));
    server.addEventListener("error", () => closeBoth(1011, "viewer error"));
    upstream.addEventListener("error", () => closeBoth(1011, "sandbox error"));
    if (!viewOnly) this.#viewerTouch();
    // noVNC asks for the `binary` subprotocol; the 101 names the one websockify chose.
    const replyHeaders = new Headers();
    const protocol = upstreamResponse.headers.get("Sec-WebSocket-Protocol");
    if (protocol !== null) replyHeaders.set("Sec-WebSocket-Protocol", protocol);
    return new Response(null, { status: 101, webSocket: viewer, headers: replyHeaders });
  }

  /** The owner took the browser over: views opened from now on, for the owner in control, carry input. */
  async allowInput(): Promise<void> {
    this.#inputAllowed = true;
    await this.ctx.storage.put(INPUT_KEY, true);
  }

  /** The owner handed the browser back: no view carries input any more, open or opening. */
  async viewOnly(): Promise<void> {
    // In memory first: a view opening now decides from this, before the storage write settles.
    this.#inputAllowed = false;
    const open = [...this.#inputViews];
    this.#inputViews.clear();
    for (const downgrade of open) downgrade();
    await this.ctx.storage.delete(INPUT_KEY);
  }

  async #loadInputAllowed(): Promise<void> {
    this.#inputAllowed ??= (await this.ctx.storage.get<boolean>(INPUT_KEY)) === true;
  }

  /** The owner used the Live View: the idle deadline moves on, at most once a minute. */
  #viewerTouch(): void {
    const now = Date.now();
    if (now - this.#viewerTouchedAt < VIEWER_TOUCH_MS) return;
    this.#viewerTouchedAt = now;
    this.ctx.waitUntil(
      this.#touch().catch((error: unknown) => console.error("sandbox.viewer-touch", String(error))),
    );
  }

  /** Logs how the container stopped. `monitor()` settles at once for a container that has already stopped. */
  async #logExit(): Promise<void> {
    const timedOut = Symbol("timed out");
    const timer = new Promise<typeof timedOut>((resolve) => {
      setTimeout(() => resolve(timedOut), PROBE_TIMEOUT_MS);
    });
    try {
      const outcome = await Promise.race([this.ctx.container?.monitor(), timer]);
      if (outcome !== timedOut) {
        console.error("sandbox.exit", "The container stopped during start (exit code 0).");
      }
    } catch (error) {
      const exitCode = (error as { exitCode?: unknown } | null)?.exitCode;
      const detail = exitCode === undefined ? String(error) : `exit code ${String(exitCode)}`;
      console.error("sandbox.exit", `The container stopped during start (${detail}).`);
    }
  }

  async #viewReady(): Promise<boolean> {
    const container = this.ctx.container;
    if (container === undefined || !container.running) return false;
    try {
      const response = await container
        .getTcpPort(VIEW_PORT)
        .fetch("http://container/vnc.html", { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }
}
