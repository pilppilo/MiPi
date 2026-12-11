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
   * noVNC in the container, WebSocket upgrade included. A stopped container answers 409 and is not started here.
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
    return container
      .getTcpPort(VIEW_PORT)
      .fetch(new Request(`http://container${url.pathname}${url.search}`, request));
  }

  async #viewReady(): Promise<boolean> {
    const container = this.ctx.container;
    if (container === undefined || !container.running) return false;
    try {
      const response = await container.getTcpPort(VIEW_PORT).fetch("http://container/vnc.html");
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }
}
