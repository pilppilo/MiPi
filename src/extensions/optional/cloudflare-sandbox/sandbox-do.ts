/**
 * `MipiSandbox`: the cloud sandbox's container (MIPI-25), one Durable Object per sandbox. For Spike (a) it runs the
 * `browser` image (plain headful Chromium behind noVNC) and proxies the owner's Live View to it; the build adds
 * `sandbox_exec`, `sandbox_files` and the browser backend on top of the same class.
 *
 * It uses `this.ctx.container` directly (scheduling policy `durable_object`): no `@cloudflare/sandbox` and no
 * `nodejs_compat`. It never imports `@earendil-works/*` and holds no secret: the container gets no Vault value and no
 * lane key, only its screen size.
 */
import { DurableObject } from "cloudflare:workers";

/** noVNC and its WebSocket, inside the container. */
const VIEW_PORT = 6080;
/** The container sleeps after this long with no request (scale to zero). Set again after every restart. */
const IDLE_MS = 10 * 60 * 1000;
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

/** Desktop or phone: the virtual screen Chromium draws on, fixed for the container's life. */
export type SandboxScreen = "desktop" | "phone";

const SCREEN_SIZES: Record<SandboxScreen, string> = {
  desktop: "1280x800",
  phone: "412x915",
};

export type SandboxStatus =
  | { readonly kind: "unavailable" }
  | { readonly kind: "stopped" }
  | { readonly kind: "running"; readonly screen: SandboxScreen | null; readonly ready: boolean };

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

export class MipiSandbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The idle timeout doesn't survive a restart of this object; set it again while the container runs. A failure
    // here must not throw inside blockConcurrencyWhile (that resets the object), so it is caught and logged.
    const container = ctx.container;
    if (container?.running === true) {
      void ctx.blockConcurrencyWhile(async () => {
        try {
          await container.setInactivityTimeout(IDLE_MS);
        } catch (error) {
          console.error("sandbox.idle-timeout", String(error));
        }
      });
    }
  }

  async status(): Promise<SandboxStatus> {
    const container = this.ctx.container;
    if (container === undefined) return { kind: "unavailable" };
    if (!container.running) return { kind: "stopped" };
    const screen = (await this.ctx.storage.get<SandboxScreen>("screen")) ?? null;
    return { kind: "running", screen, ready: await this.#viewReady() };
  }

  /** Starts the container on `standard-1` (Chromium needs the 4 GiB) and waits until noVNC answers. */
  async start(screen: SandboxScreen): Promise<SandboxStatus> {
    const container = this.ctx.container;
    if (container === undefined) return { kind: "unavailable" };
    if (!container.running) {
      const image = container.images["browser"];
      if (image === undefined) throw new Error("The sandbox has no `browser` image configured.");
      container.start({
        image,
        instance: "standard-1",
        // Open browsing for the spike. The build keeps it off and allows hosts through outbound handlers (MIPI-78).
        enableInternet: true,
        env: { SCREEN: SCREEN_SIZES[screen] },
      });
      await this.ctx.storage.put("screen", screen);
    }
    await container.setInactivityTimeout(IDLE_MS);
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

  async stop(): Promise<SandboxStatus> {
    const container = this.ctx.container;
    if (container === undefined) return { kind: "unavailable" };
    if (container.running) await container.destroy();
    await this.ctx.storage.delete("screen");
    return { kind: "stopped" };
  }

  /**
   * The Live View: an owner's request (already authenticated by the Worker) with the route's prefix removed, passed to
   * noVNC in the container. A stopped container answers 409 and is not started here.
   *
   * Only the headers noVNC needs go in: never the owner's cookies, `Authorization`, the Access JWT or the public
   * host, since Chromium runs untrusted pages in the same container. A WebSocket is held here, one end to the viewer
   * and one to websockify, so an open Live View keeps the container awake.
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
    const upstreamResponse = await port.fetch(target, { headers });
    const upstream = upstreamResponse.webSocket;
    if (upstream === null) {
      await upstreamResponse.body?.cancel();
      return Response.json({ error: "The Live View did not open a WebSocket." }, { status: 502 });
    }
    const pair = new WebSocketPair();
    const viewer = pair[0];
    const server = pair[1];
    // VNC frames are binary: take them as ArrayBuffers (the runtime default is Blob at this compatibility date).
    upstream.binaryType = "arraybuffer";
    server.binaryType = "arraybuffer";
    upstream.accept();
    server.accept();
    const closeBoth = (code: number, reason: string): void =>
      closeSockets([server, upstream], code, reason);
    // A frame in flight when one side closes makes send() throw; close both instead of erroring the object.
    const relay = (to: WebSocket) => (event: MessageEvent) => {
      try {
        to.send(event.data);
      } catch {
        closeBoth(1011, "The other side closed");
      }
    };
    server.addEventListener("message", relay(upstream));
    upstream.addEventListener("message", relay(server));
    server.addEventListener("close", (event) => closeBoth(event.code, event.reason));
    upstream.addEventListener("close", (event) => closeBoth(event.code, event.reason));
    server.addEventListener("error", () => closeBoth(1011, "viewer error"));
    upstream.addEventListener("error", () => closeBoth(1011, "sandbox error"));
    // noVNC asks for the `binary` subprotocol; the 101 names the one websockify chose.
    const replyHeaders = new Headers();
    const protocol = upstreamResponse.headers.get("Sec-WebSocket-Protocol");
    if (protocol !== null) replyHeaders.set("Sec-WebSocket-Protocol", protocol);
    return new Response(null, { status: 101, webSocket: viewer, headers: replyHeaders });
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
