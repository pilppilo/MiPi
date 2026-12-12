/**
 * `MipiSandbox`'s run record (MIPI-118 PR 3b): the idle alarm never drops a run whose container is still up, and a
 * touch from Live View input can't write a run back after a stop ended it. The container and storage are faked; the
 * test pool has no containers.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  IDLE_MS,
  MipiSandbox,
  STOP_RETRY_MS,
} from "../src/extensions/optional/cloudflare-sandbox/sandbox-do.ts";
import { BROWSER_VIEW_ONLY_HEADER } from "../src/agent/browser.ts";
import type { SandboxRun } from "../src/extensions/optional/cloudflare-sandbox/browser-rpc.ts";

class FakeStorage {
  readonly values = new Map<string, unknown>();
  alarm: number | null = null;

  /** A key whose next read returns what it held when asked, but only after a delay (to line a race up). */
  slowNext: string | undefined;

  async get<T>(key: string): Promise<T | undefined> {
    const value = structuredClone(this.values.get(key)) as T | undefined;
    if (key === this.slowNext) {
      this.slowNext = undefined;
      await new Promise((resolve) => setTimeout(resolve, 20));
    } else {
      await Promise.resolve();
    }
    return value;
  }
  async put(key: string, value: unknown): Promise<void> {
    await Promise.resolve();
    this.values.set(key, structuredClone(value));
  }
  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.values.delete(key);
  }
  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

class FakeContainer {
  running = true;
  /** What `destroy` does; by default it stops the container after a tick. */
  destroyWith: () => Promise<void> = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    this.running = false;
  };
  destroy(): Promise<void> {
    return this.destroyWith();
  }
  async setInactivityTimeout(): Promise<void> {}
  start(): void {
    this.running = true;
  }
  readonly images = { browser: "browser" };
  /** What reached websockify from the viewer, frame by frame. */
  readonly upstream: ArrayBuffer[] = [];
  /** noVNC's port: its WebSocket end records what the viewer sent. */
  getTcpPort(): { fetch: (url: string, init?: RequestInit) => Promise<Response> } {
    return {
      fetch: async (url) => {
        if (url.endsWith("/vnc.html")) return new Response("ready");
        const pair = new WebSocketPair();
        const end = pair[1];
        end.binaryType = "arraybuffer";
        end.accept();
        end.addEventListener("message", (event) => this.upstream.push(event.data as ArrayBuffer));
        return new Response(null, { status: 101, webSocket: pair[0] });
      },
    };
  }
}

type Faked = { box: MipiSandbox; storage: FakeStorage; container: FakeContainer };

/**
 * A sandbox over the fakes. The runtime only accepts a real state in the constructor, so it is built with one (an
 * agent's, which has no container) and then given the fake one.
 */
function withSandbox(name: string, test: (faked: Faked) => Promise<void>): Promise<void> {
  return runInDurableObject(env.AGENT.getByName(`sandbox-${name}`), async (_instance, state) => {
    const storage = new FakeStorage();
    const container = new FakeContainer();
    const box = new MipiSandbox(state, env);
    Object.defineProperty(box, "ctx", {
      value: { storage, container, waitUntil: () => {} },
    });
    await test({ box, storage, container });
  });
}

const RUN_KEY = "browser.run";
const ENDED_KEY = "browser.ended";

describe("the sandbox's run record (PR 3b)", () => {
  it("keeps the run and tries again in a minute when the idle stop fails", () =>
    withSandbox("stop-fails", async ({ box, storage, container }) => {
      const now = Date.now();
      await storage.put(RUN_KEY, {
        runId: "r",
        startedAt: now - IDLE_MS - 1000,
        idleUntil: now - 1,
      });
      container.destroyWith = async () => {
        throw new Error("container busy");
      };
      await box.alarm();
      expect(container.running).toBe(true);
      expect(storage.values.get(RUN_KEY)).toMatchObject({ runId: "r" });
      expect(storage.values.get(ENDED_KEY)).toBeUndefined();
      expect(storage.alarm).toBeGreaterThanOrEqual(now + STOP_RETRY_MS);

      // The retry stops it: the run ends at its idle deadline, as billed.
      container.destroyWith = async () => {
        container.running = false;
      };
      await box.alarm();
      expect(storage.values.get(RUN_KEY)).toBeUndefined();
      expect(storage.values.get(ENDED_KEY)).toEqual<SandboxRun[]>([
        { runId: "r", startedAt: now - IDLE_MS - 1000, endedAt: now - 1 },
      ]);
      expect(storage.alarm).toBeNull();
    }));

  it("doesn't let a touch write the run back while the alarm stops the container", () =>
    withSandbox("touch-race", async ({ box, storage, container }) => {
      const now = Date.now();
      await storage.put(RUN_KEY, {
        runId: "r",
        startedAt: now - IDLE_MS - 1000,
        idleUntil: now - 1,
      });
      const stopping = box.alarm();
      // A browser call (as Live View input does) touches the run while `destroy` is in flight. It can't reach DevTools
      // here, so it fails after the touch; what matters is what it left in storage.
      const call = box.browserSnapshot(1000);
      await Promise.all([stopping, call]);
      expect(container.running).toBe(false);
      expect(storage.values.get(RUN_KEY)).toBeUndefined();
      expect(storage.alarm).toBeNull();
      expect(storage.values.get(ENDED_KEY)).toEqual<SandboxRun[]>([
        { runId: "r", startedAt: now - IDLE_MS - 1000, endedAt: now - 1 },
      ]);
    }));

  it("doesn't lose a run that a stop ends while the agent acknowledges older ones", () =>
    withSandbox("acknowledge-race", async ({ box, storage, container }) => {
      const now = Date.now();
      await storage.put(ENDED_KEY, [
        { runId: "old", startedAt: now - 7_200_000, endedAt: now - 3_600_000 },
      ]);
      await storage.put(RUN_KEY, {
        runId: "new",
        startedAt: now - 60_000,
        idleUntil: now + IDLE_MS,
      });
      // The acknowledgment reads the ended runs, then the stop ends "new" before it writes them back.
      storage.slowNext = ENDED_KEY;
      await Promise.all([box.acknowledge(["old"]), box.stop()]);
      expect(container.running).toBe(false);
      expect(storage.values.get(ENDED_KEY)).toMatchObject([{ runId: "new" }]);
    }));

  /** noVNC's side of the handshake: RFB 3.8, security type None, ClientInit (shared). */
  const HANDSHAKE = [...new TextEncoder().encode("RFB 003.008\n"), 1, 1];

  /** Opens a viewer's WebSocket on the sandbox, watching or in control, and sends it the handshake, then `frames`. */
  async function viewer(box: MipiSandbox, viewOnly: boolean, frames: readonly number[][]) {
    const response = await box.fetch(
      new Request("https://sandbox/websockify", {
        headers: {
          Upgrade: "websocket",
          ...(viewOnly ? { [BROWSER_VIEW_ONLY_HEADER]: "1" } : {}),
        },
      }),
    );
    const socket = response.webSocket!;
    socket.accept();
    for (const frame of [HANDSHAKE, ...frames]) socket.send(new Uint8Array(frame).buffer);
    // Let the frames cross both ends.
    await new Promise((resolve) => setTimeout(resolve, 30));
    socket.close(1000, "done");
  }

  const KEY = [4, 1, 0, 0, 0, 0, 0, 0x61];
  const UPDATE_REQUEST = [3, 1, 0, 0, 0, 0, 5, 0, 3, 32];

  it("drops a watching viewer's input and doesn't keep the browser awake for it (PR 3c)", () =>
    withSandbox("view-only", async ({ box, storage, container }) => {
      const now = Date.now();
      await storage.put(RUN_KEY, { runId: "r", startedAt: now - 60_000, idleUntil: now + 60_000 });
      await viewer(box, true, [UPDATE_REQUEST, KEY]);
      // The screen update request goes through; the key never reaches the browser.
      expect(container.upstream.map((frame) => new Uint8Array(frame)[0])).toEqual([82, 3]);
      expect((storage.values.get(RUN_KEY) as { idleUntil: number }).idleUntil).toBe(now + 60_000);
    }));

  it("passes an owner's input on once they have taken over, and moves the idle deadline", () =>
    withSandbox("in-control", async ({ box, storage, container }) => {
      const now = Date.now();
      await storage.put(RUN_KEY, { runId: "r", startedAt: now - 60_000, idleUntil: now + 60_000 });
      await box.allowInput();
      await viewer(box, false, [UPDATE_REQUEST, KEY]);
      expect(container.upstream.map((frame) => new Uint8Array(frame)[0])).toEqual([82, 3, 4]);
      expect((storage.values.get(RUN_KEY) as { idleUntil: number }).idleUntil).toBeGreaterThan(
        now + IDLE_MS - 5_000,
      );
    }));

  /** Opens a view for the owner in control (no view-only mark), handshake sent; the caller drives it. */
  async function controlled(box: MipiSandbox) {
    const response = await box.fetch(
      new Request("https://sandbox/websockify", { headers: { Upgrade: "websocket" } }),
    );
    const socket = response.webSocket!;
    socket.accept();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event)),
    );
    socket.send(new Uint8Array(HANDSHAKE).buffer);
    return { socket, closed };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const types = (container: FakeContainer) =>
    container.upstream.map((frame) => new Uint8Array(frame)[0]);

  it("stops an open view's input once the owner hands the browser back (review)", () =>
    withSandbox("hand-back", async ({ box, storage, container }) => {
      const now = Date.now();
      await storage.put(RUN_KEY, { runId: "r", startedAt: now - 60_000, idleUntil: now + 60_000 });
      await box.allowInput();
      const { socket } = await controlled(box);
      socket.send(new Uint8Array(KEY).buffer);
      await settle();
      await box.viewOnly();
      // Handed back: the same socket's keys no longer reach the browser; its screen requests still do.
      socket.send(new Uint8Array(KEY).buffer);
      socket.send(new Uint8Array(UPDATE_REQUEST).buffer);
      await settle();
      socket.close(1000, "done");
      expect(types(container)).toEqual([82, 4, 3]);
    }));

  it("opens a view read-only when the owner no longer has the browser, whatever the Worker marked (review)", () =>
    withSandbox("opened-after-hand-back", async ({ box, storage, container }) => {
      const now = Date.now();
      await storage.put(RUN_KEY, { runId: "r", startedAt: now - 60_000, idleUntil: now + 60_000 });
      await box.allowInput();
      // The Worker saw a take-over and left off the view-only mark; the hand-back lands before the view opens.
      await box.viewOnly();
      const { socket } = await controlled(box);
      socket.send(new Uint8Array(KEY).buffer);
      await settle();
      socket.close(1000, "done");
      expect(types(container)).toEqual([82]);
    }));

  it("closes a watching view that sends what it can't read, and passes nothing of it on (review)", () =>
    withSandbox("unreadable", async ({ box, storage, container }) => {
      const now = Date.now();
      await storage.put(RUN_KEY, { runId: "r", startedAt: now - 60_000, idleUntil: now + 60_000 });
      const { socket, closed } = await controlled(box);
      socket.send(new Uint8Array([7, 0, 0, 0]).buffer);
      const event = await closed;
      expect(event.code).toBe(1008);
      expect(types(container)).toEqual([82]);
    }));
});

describe("encrypted browser profiles", () => {
  for (const mode of [
    "manual",
    "idle",
    "corrupt",
    "clear",
    "failed save",
    "not launched",
    "unbound",
    "unset",
    "off",
    "invalid",
    "install failure",
    "ready failure",
    "cold",
  ]) {
    it(mode, () =>
      withSandbox("profile-" + mode.replace(" ", "-"), async ({ box, container, storage }) => {
        container.running = false;
        const events: string[] = [];
        const errors = vi.spyOn(console, "error");
        onTestFinished(() => errors.mockRestore());
        let saved: ArrayBuffer | undefined;
        let restored = "";
        const bucket = {
          async get() {
            return saved ? { body: new Response(saved).body } : null;
          },
          async put(_path: string, body: ReadableStream) {
            const bytes = await new Response(body).arrayBuffer();
            if (mode === "failed save") throw new Error("offline");
            saved = bytes;
            events.push("saved");
          },
          async delete() {
            saved = undefined;
            events.push("deleted");
          },
        };
        Object.defineProperty(box, "env", {
          value: {
            MIPI_OWNER: "owner",
            MIPI_VAULT_KEY:
              mode === "unset"
                ? undefined
                : mode === "off" || mode === "invalid"
                  ? mode
                  : btoa("k".repeat(32)),
            BROWSER_PROFILES: mode === "unbound" ? undefined : bucket,
          },
        });
        let probes = 0;
        const original = container.getTcpPort.bind(container);
        if (mode === "cold")
          container.getTcpPort = () => ({
            fetch: async (url) =>
              ++probes === 1 ? new Response(null, { status: 503 }) : original().fetch(url),
          });
        Object.assign(container, {
          async exec([, action]: string[]) {
            events.push(action);
            if (mode === "cold" && probes < 2) throw new Error("not ready");
            if (mode === "ready failure" && action === "ready") throw new Error("exec unavailable");
            return {
              exitCode: Promise.resolve(mode === "install failure" && action === "install" ? 1 : 0),
              stdout: new Response("profile").body,
              stdin: new WritableStream({
                write(bytes) {
                  restored += new TextDecoder().decode(bytes);
                },
              }),
              async output() {
                // A stop before Chromium launched: prepare finds no pid and exits 3 (profile-sync.sh).
                if (mode === "not launched" && action === "prepare")
                  return { exitCode: 3, stdout: new ArrayBuffer(0) };
                return { exitCode: 0, stdout: new TextEncoder().encode("7").buffer };
              },
            };
          },
        });
        container.destroyWith = async () => {
          events.push("destroy");
          container.running = false;
        };
        if (mode === "ready failure") {
          await expect(box.start("desktop")).rejects.toThrow("exec unavailable");
          expect(container.running).toBe(false);
          expect(storage.alarm).toBeNull();
          for (const key of [RUN_KEY, "screen", "profileRestored"])
            expect(await storage.get(key)).toBeUndefined();
          return;
        }
        await box.start("desktop");
        if (["unbound", "unset", "invalid", "off"].includes(mode)) {
          await box.clearProfile();
          expect(events).toEqual(mode === "unbound" ? ["destroy"] : ["destroy", "deleted"]);
          return;
        }
        if (mode === "idle") {
          await storage.put(RUN_KEY, { runId: "idle", startedAt: 0, idleUntil: 1 });
          await box.alarm();
        } else await box.stop();
        expect(container.running).toBe(false);
        expect(await storage.get(RUN_KEY)).toBeUndefined();
        expect(await storage.get("profileRestored")).toBeUndefined();
        if (mode === "failed save") {
          expect(saved).toBeUndefined();
          expect(events).toContain("prepare");
          return;
        }
        if (mode === "not launched") {
          // Nothing new to save: no archive is read, nothing is written, and it isn't logged as a failure.
          expect(events).toEqual(["ready", "prepare", "destroy"]);
          expect(saved).toBeUndefined();
          expect(errors.mock.calls.map(([tag]) => tag)).not.toContain("sandbox.profile.save");
          return;
        }
        expect(events.slice(-2)).toEqual(["saved", "destroy"]);
        expect(new TextDecoder().decode(saved)).not.toContain("profile");
        events.length = 0;
        if (mode === "corrupt") saved = new ArrayBuffer(2);
        await box.start("desktop");
        if (mode === "corrupt") {
          await box.stop();
          expect(events).not.toContain("prepare");
          expect(saved?.byteLength).toBe(2);
          return;
        }
        if (mode === "install failure") {
          expect(events).toEqual(["restore", "install", "ready"]);
          const backup = saved;
          await box.stop();
          expect(saved).toBe(backup);
          expect(events).not.toContain("prepare");
          return;
        }
        expect(restored).toBe("profile");
        expect(events).toEqual(["restore", "install"]);
        if (mode === "clear") {
          await box.clearProfile();
          expect(events.slice(2)).toEqual(["destroy", "deleted"]);
          expect(saved).toBeUndefined();
        } else await box.stop();
      }),
    );
  }
});
