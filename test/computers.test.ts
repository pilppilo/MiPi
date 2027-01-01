/**
 * The owner's computers' relay (MIPI-153 Milestone 2), end to end in workerd: the test plays `pi-env agent` (pairing,
 * the host socket, a channel and the daemon's side of a session) against the real Worker and agent.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/worker/index.ts";
import {
  encodeFrame,
  FRAME,
  type Frame,
  FrameDecoder,
  findSync,
} from "../src/extensions/optional/computers/frames.ts";
import { matchRoute } from "../src/extensions/optional/computers/routes.ts";
import { HOST_PING, HOST_PONG } from "../src/extensions/optional/computers/relay.ts";
import { DEVICE_GRANT } from "../src/extensions/optional/computers/device.ts";
import { rootProblem } from "../src/extensions/optional/computers/admin.ts";
import { PI_ENV_VERSION } from "../src/extensions/optional/computers/install.ts";
import {
  newRefreshToken,
  relayKeyProblem,
  signAccess,
  tokenKey,
  verifyAccess,
} from "../src/extensions/optional/computers/tokens.ts";
import {
  type ExportHeader,
  type ExportPage,
  type ExportRow,
  isUnexportedTable,
} from "../src/agent/maintenance.ts";
import {
  AUDIT_TABLE,
  CODES_TABLE,
  COMPUTERS_TABLE,
  ComputerStore,
  GRANTS_TABLE,
  SETTINGS_TABLE,
} from "../src/extensions/optional/computers/store.ts";
import { MIPI_VERSION } from "../src/version.ts";
import { withSpikeToken } from "./spike.ts";
import { createGateways, socketOwner } from "../src/agent/gateways.ts";

const ADMIN = "test-admin-token";
const base = "https://mipi.example";
let owners = 0;

const serverId = (): string => crypto.randomUUID();

/**
 * A fresh agent per test, as the diagnostics tests do. Computers are off on every new lane (MIPI-153 Milestone 3a), so
 * the first admin call turns them on, unless `{ on: false }`.
 */
function lane(overrides: Record<string, string> = {}, { on = true }: { on?: boolean } = {}) {
  const owner = `pc-owner-${++owners}-${Date.now()}`;
  const laneEnv = { ...env, MIPI_OWNER: owner, ...overrides } as Env;
  const call = (request: Request) => worker.fetch(request, laneEnv);
  let switched = !on;
  const admin = async (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, any> }> => {
    if (!switched) {
      switched = true;
      expect((await admin("POST", "/switch", { enabled: true })).status).toBe(200);
    }
    const response = await call(
      new Request(`${base}/api/admin/gateways/computers${path}`, {
        method,
        headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const token = (fields: Record<string, string>) =>
    call(
      new Request(`${base}/v1/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: "pi-env", ...fields }).toString(),
      }),
    );
  const upgrade = (path: string, access: string | undefined, protocol: string) =>
    call(
      new Request(`${base}${path}`, {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": protocol,
          ...(access === undefined ? {} : { Authorization: `Bearer ${access}` }),
        },
      }),
    );
  return { owner, laneEnv, call, admin, token, upgrade, stub: env.AGENT.getByName(owner) };
}

type Lane = ReturnType<typeof lane>;

/** Pairs a machine with a fresh code and returns its tokens. */
async function pair(l: Lane, id = serverId(), name = "Test PC") {
  const { body } = await l.admin("POST", "/pair", { name });
  const response = await l.token({
    grant_type: "urn:radius:params:oauth:grant-type:enrollment_code",
    code: body.code,
    server_id: id,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const grant = (await response.json()) as Record<string, any>;
  return {
    id,
    access: grant.access_token as string,
    refresh: grant.refresh_token as string,
    grant,
  };
}

/** Collects a socket's messages, and waits for one that matches. */
function inbox(socket: WebSocket) {
  const messages: (string | ArrayBuffer)[] = [];
  const waiters: (() => void)[] = [];
  let closed: { code: number; reason: string } | undefined;
  socket.addEventListener("message", (event) => {
    messages.push(event.data as string | ArrayBuffer);
    for (const wake of waiters.splice(0)) wake();
  });
  socket.addEventListener("close", (event) => {
    closed = { code: event.code, reason: event.reason };
    for (const wake of waiters.splice(0)) wake();
  });
  const next = async <T>(
    pick: (message: string | ArrayBuffer) => T | undefined,
    ms = 5000,
  ): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      for (const [index, message] of messages.entries()) {
        const found = pick(message);
        if (found !== undefined) {
          messages.splice(index, 1);
          return found;
        }
      }
      if (Date.now() > deadline) throw new Error("No such message");
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  };
  const close = async (ms = 5000) => {
    const deadline = Date.now() + ms;
    while (closed === undefined && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
    return closed;
  };
  return { messages, next, close };
}

/** Connects a paired machine's host socket. */
async function connectHost(l: Lane, machine: { id: string; access: string }, replace = true) {
  const response = await l.upgrade(
    `/v1/servers/${machine.id}/connect?${replace ? "replace=1&" : ""}name=test`,
    machine.access,
    "pi-server.host.v5",
  );
  expect(response.status).toBe(101);
  expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("pi-server.host.v5");
  const socket = response.webSocket!;
  socket.accept();
  return { socket, box: inbox(socket) };
}

/**
 * Plays the daemon on every channel the relay announces: answers the head, `hello`, and `exec` with output. Returns
 * what it saw.
 */
function fakeDaemon(
  l: Lane,
  machine: { id: string; access: string },
  host: ReturnType<typeof inbox>,
  socket: WebSocket,
) {
  const seen: { op: string; json: Record<string, unknown> }[] = [];
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const control = JSON.parse(event.data) as Record<string, any>;
    if (control.type !== "connection_open") return;
    expect(control.principal).toEqual({ kind: "user", id: "owner", organization_id: "mipi" });
    void (async () => {
      const response = await l.upgrade(
        `/v1/servers/${machine.id}/channels/${control.connection_id}`,
        machine.access,
        "pi-server.channel.v1",
      );
      expect(response.status).toBe(101);
      const channel = response.webSocket!;
      channel.accept();
      const decoder = new FrameDecoder();
      // The test's side of a socket gets binary messages as Blobs: read them in order.
      let reading = Promise.resolve();
      channel.addEventListener("message", (message) => {
        reading = reading.then(() => onMessage(message.data as string | Blob | ArrayBuffer));
      });
      const onMessage = async (data: string | Blob | ArrayBuffer) => {
        if (typeof data === "string") {
          const head = JSON.parse(data) as { type: string; token: string };
          expect(head.type).toBe("pi-env");
          // Junk first, as a login shell might print: the client skips to the sync line.
          channel.send(new TextEncoder().encode(`motd\nPI-ENV ${head.token}\n`));
          return;
        }
        const bytes = new Uint8Array(data instanceof Blob ? await data.arrayBuffer() : data);
        for (const frame of decoder.push(bytes)) {
          if (frame.type !== FRAME.request) continue;
          const op = frame.json.op as string;
          seen.push({ op, json: frame.json });
          if (op === "hello") {
            channel.send(
              encodeFrame(FRAME.result, frame.id, {
                protocol: 1,
                version: PI_ENV_VERSION,
                os: "linux",
                arch: "x86_64",
                home: "/home/test",
                features: ["listFiles", "forwards"],
              }),
            );
          } else if (op === "exec") {
            channel.send(
              encodeFrame(
                FRAME.event,
                frame.id,
                { kind: "output", stream: "stdout" },
                new TextEncoder().encode("mipi-check\n"),
              ),
            );
            channel.send(encodeFrame(FRAME.result, frame.id, { exitCode: 0 }));
          } else if (op === "realpath") {
            channel.send(encodeFrame(FRAME.result, frame.id, { path: frame.json.path }));
          } else if (op === "opendir") {
            channel.send(encodeFrame(FRAME.result, frame.id, { handle: 7 }));
          } else if (op === "readdir") {
            // Folders, a file (never named), a link (named, never entered) and a secret (hidden).
            const entry = (name: string, kind: string) => ({ name, info: { kind, size: 0 } });
            channel.send(
              encodeFrame(FRAME.result, frame.id, {
                entries: [
                  entry("src", "directory"),
                  entry(".ssh", "directory"),
                  entry("notes.txt", "file"),
                  entry("work", "symlink"),
                ],
                done: true,
              }),
            );
          } else if (op === "close") {
            channel.send(encodeFrame(FRAME.result, frame.id, {}));
          } else {
            channel.send(
              encodeFrame(FRAME.error, frame.id, { code: "EINVAL", message: "unknown" }),
            );
          }
        }
      };
    })();
  });
  void host;
  return seen;
}

describe("relay paths", () => {
  it("matches only the exact, lowercase relay and install paths", () => {
    const id = "0123abcd-4567-4890-abcd-ef0123456789";
    expect(matchRoute("/v1/oauth/token")).toEqual({ kind: "token" });
    expect(matchRoute("/v1/oauth/device")).toEqual({ kind: "device" });
    expect(matchRoute("/v1/oauth/revoke")).toEqual({ kind: "revoke" });
    expect(matchRoute("/v1/pair/install.sh")).toEqual({ kind: "install", os: "linux" });
    expect(matchRoute("/v1/pair/install.ps1")).toEqual({ kind: "install", os: "windows" });
    expect(matchRoute(`/v1/servers/${id}/connect`)).toEqual({ kind: "host", serverId: id });
    expect(matchRoute(`/v1/servers/${id}/channels/${id}`)).toEqual({
      kind: "channel",
      serverId: id,
      connectionId: id,
    });
    for (const path of [
      "/v1",
      "/v1/servers",
      "/v1/servers/",
      `/v1/SERVERS/${id}/connect`,
      `/V1/servers/${id}/connect`,
      `/v1/servers/${id.toUpperCase()}/connect`,
      `/v1/servers/${id}/connect/`,
      `/v1/servers/${id}%2Fconnect`,
      "/v1/servers/not-a-uuid/connect",
      // A v1 UUID: pi-env makes v4 server ids.
      "/v1/servers/0123abcd-4567-1890-abcd-ef0123456789/connect",
      "/v1/oauth/device/",
      "/v1/pair/install.sh/",
      "/v1/oauth/token/",
      "/v1/oauth/revoke/",
      "/v1/oauth/REVOKE",
    ]) {
      expect(matchRoute(path), path).toBeUndefined();
    }
  });

  it("answers 404 for every other /v1 path, in any case, before any sign-in", async () => {
    const l = lane();
    const id = serverId();
    for (const path of [
      "/v1/unknown",
      "/v1/servers",
      "/v1/servers/test",
      "/V1/servers/test",
      `/V1/servers/${id}/connect`,
      `/v1/SERVERS/${id}/connect`,
      `/v1/servers/${id}%2Fconnect`,
      `/v1/servers/..%2fapi%2Fhealth`,
      "/v1/pair/",
      "/v1/pair/INSTALL.PS1",
    ]) {
      const response = await l.call(
        new Request(`${base}${path}`, { headers: { Accept: "text/html" } }),
      );
      expect(response.status, path).toBe(404);
      expect(response.headers.get("Content-Type"), path).toContain("application/json");
    }
  });

  it("leaves a literal .. to URL parsing: out of /v1 it is an owner route, which refuses it", async () => {
    const l = lane();
    expect(new URL(`${base}/v1/servers/../api/unlock`).pathname).toBe("/v1/api/unlock");
    expect((await l.call(new Request(`${base}/v1/servers/../api/unlock`))).status).toBe(404);
    expect(new URL(`${base}/v1/servers/../../api/unlock`).pathname).toBe("/api/unlock");
    const response = await l.call(new Request(`${base}/v1/servers/../../api/unlock`));
    expect([401, 403]).toContain(response.status);
  });

  it("is off, 404 everywhere, without a vault key to derive its own from", async () => {
    const l = lane({ MIPI_VAULT_KEY: "off" });
    const response = await l.call(
      new Request(`${base}/v1/oauth/token`, { method: "POST", body: "client_id=pi-env" }),
    );
    expect(response.status).toBe(404);
  });

  it("refuses an upgrade without a valid token at the edge", async () => {
    const l = lane();
    const id = serverId();
    expect(
      (await l.upgrade(`/v1/servers/${id}/connect`, undefined, "pi-server.host.v5")).status,
    ).toBe(401);
    expect(
      (await l.upgrade(`/v1/servers/${id}/connect`, "mpa1.x.y", "pi-server.host.v5")).status,
    ).toBe(401);
    // Signed with a key derived from another vault key.
    const other = await tokenKey(() => "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=");
    if (other.kind !== "key") throw new Error("key");
    const forged = await signAccess(other.key, {
      serverId: id,
      grantId: "g",
      expiresAt: Date.now() / 1000 + 60,
    });
    expect((await l.upgrade(`/v1/servers/${id}/connect`, forged, "pi-server.host.v5")).status).toBe(
      401,
    );
    // No subprotocol.
    expect((await l.upgrade(`/v1/servers/${id}/connect`, forged, "other")).status).toBe(400);
  });
});

describe("tokens", () => {
  it("signs and verifies, and refuses an expired or altered token", async () => {
    const key = await tokenKey(() => env.MIPI_VAULT_KEY);
    if (key.kind !== "key") throw new Error("key");
    const id = serverId();
    const now = Date.now();
    const token = await signAccess(key.key, {
      serverId: id,
      grantId: "g1",
      expiresAt: now / 1000 + 60,
    });
    expect(await verifyAccess(key.key, token, now)).toMatchObject({ serverId: id, grantId: "g1" });
    expect(await verifyAccess(key.key, token, now + 61_000)).toBeUndefined();
    const [prefix, payload, signature] = token.split(".");
    const altered = `${prefix}.${payload}x.${signature}`;
    expect(await verifyAccess(key.key, altered, now)).toBeUndefined();
  });
});

describe("pairing", () => {
  it("pairs with a one-time code, refreshes with rotation, and refuses a used or wrong code", async () => {
    const l = lane();
    const { body: paired } = await l.admin("POST", "/pair", { name: "Laptop" });
    expect(paired.code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
    expect(paired.gateway).toBe(base);
    const id = serverId();
    const enroll = (code: string, server = id) =>
      l.token({
        grant_type: "urn:radius:params:oauth:grant-type:enrollment_code",
        code,
        server_id: server,
      });

    expect((await (await enroll("WRONG")).json()) as object).toMatchObject({
      error: "invalid_grant",
    });
    // Lower case and without dashes, as someone may type it, after the mark Windows PowerShell 5.1 can pipe first.
    const first = await enroll(`\uFEFF${paired.code.toLowerCase().replaceAll("-", "")}`);
    expect(first.status).toBe(200);
    const grant = (await first.json()) as Record<string, any>;
    expect(grant).toMatchObject({
      server_id: id,
      organization_id: "mipi",
      principal_id: "owner",
      token_type: "Bearer",
      expires_in: 3600,
    });
    expect((await (await enroll(paired.code)).json()) as object).toMatchObject({
      error: "invalid_grant",
    });

    const refresh = async (token: string) =>
      l.token({ grant_type: "refresh_token", refresh_token: token });
    const second = (await (await refresh(grant.refresh_token)).json()) as Record<string, any>;
    expect(second.access_token).toMatch(/^mpa1\./);
    expect(second.refresh_token).not.toBe(grant.refresh_token);
    // The token it replaced still works for a short grace, in case the answer was lost.
    expect((await refresh(grant.refresh_token)).status).toBe(200);
    expect((await (await refresh("mpr1_nothing")).json()) as object).toMatchObject({
      error: "invalid_grant",
    });

    const { body: list } = await l.admin("GET", "/computers");
    expect(list.computers).toEqual([
      expect.objectContaining({ id, name: "Laptop", roots: [], paired: true, online: false }),
    ]);
  });

  it("follows Radius' codes: an ordinary code is for new machines, a re-pair code for one", async () => {
    const l = lane();
    const machine = await pair(l);
    const { body: ordinary } = await l.admin("POST", "/pair", {});
    const claimed = await l.token({
      grant_type: "urn:radius:params:oauth:grant-type:enrollment_code",
      code: ordinary.code,
      server_id: machine.id,
    });
    expect((await claimed.json()) as object).toMatchObject({ error: "server_id_claimed" });

    const { body: again } = await l.admin("POST", "/pair", { computer: machine.id });
    const mismatch = await l.token({
      grant_type: "urn:radius:params:oauth:grant-type:enrollment_code",
      code: again.code,
      server_id: serverId(),
    });
    expect((await mismatch.json()) as object).toMatchObject({
      error: "server_id_mismatch",
      server_id: machine.id,
    });
    // The code stayed usable: the right machine re-pairs, and its earlier tokens stop working.
    const repaired = await l.token({
      grant_type: "urn:radius:params:oauth:grant-type:enrollment_code",
      code: again.code,
      server_id: machine.id,
      name: "DESKTOP-HOST",
    });
    expect(repaired.status).toBe(200);
    // It keeps the name it has in MiPi, whatever pi-env calls itself.
    expect((await l.admin("GET", "/computers")).body.computers).toEqual([
      expect.objectContaining({ id: machine.id, name: "Test PC", paired: true }),
    ]);
    expect(
      (await l.upgrade(`/v1/servers/${machine.id}/connect`, machine.access, "pi-server.host.v5"))
        .status,
    ).toBe(401);
    expect(
      (await l.token({ grant_type: "refresh_token", refresh_token: machine.refresh })).status,
    ).toBe(400);
  });

  it("keeps codes and grants out of exports, and computer records in", async () => {
    const l = lane();
    await pair(l);
    expect(isUnexportedTable(CODES_TABLE)).toBe(true);
    expect(isUnexportedTable(GRANTS_TABLE)).toBe(true);
    expect(isUnexportedTable(COMPUTERS_TABLE)).toBe(false);
    const stored = await runInDurableObject(l.stub, (_instance, state) =>
      state.storage.sql
        .exec<{ refresh_hash: string }>(`SELECT refresh_hash FROM ${GRANTS_TABLE}`)
        .toArray(),
    );
    // Only a SHA-256 hash is kept.
    expect(stored[0]!.refresh_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("host socket and sessions", () => {
  it("runs hello and one exec on a connected machine", async () => {
    const l = lane();
    const machine = await pair(l);
    const host = await connectHost(l, machine);
    const seen = fakeDaemon(l, machine, host.box, host.socket);
    const { body: list } = await l.admin("GET", "/computers");
    expect(list.computers[0]).toMatchObject({ online: true });

    const check = await l.admin("POST", "/check", { computer: machine.id });
    expect(check.status).toBe(200);
    expect(check.body).toMatchObject({
      hello: { version: PI_ENV_VERSION, expectedVersion: PI_ENV_VERSION, os: "linux", protocol: 1 },
      exec: { exitCode: 0, output: "mipi-check\n" },
    });
    expect(seen.map(({ op }) => op)).toEqual(["hello", "exec"]);
    expect(seen[1]!.json).toMatchObject({
      command: "echo mipi-check",
      cwd: "/home/test",
      inheritEnv: true,
    });
    host.socket.close(1000);
  });

  it("lists folder names for the owner, names only, and refuses while paused (Milestone 3b)", async () => {
    const l = lane();
    const machine = await pair(l);
    const host = await connectHost(l, machine);
    const seen = fakeDaemon(l, machine, host.box, host.socket);
    const folders = await l.admin("POST", "/folders", { computer: machine.id });
    expect(folders.status).toBe(200);
    expect(folders.body).toEqual({
      path: "/home/test",
      folders: [{ name: "src" }, { name: "work", link: true }],
      truncated: false,
    });
    expect(seen.map(({ op }) => op)).toEqual(["hello", "realpath", "opendir", "readdir", "close"]);
    // A relative path is refused before the computer is asked.
    expect((await l.admin("POST", "/folders", { computer: machine.id, path: "src" })).status).toBe(
      400,
    );
    expect((await l.admin("POST", "/switch", { enabled: false })).status).toBe(200);
    expect((await l.admin("POST", "/folders", { computer: machine.id })).status).toBe(409);
    host.socket.close(1000);
  });

  it("answers the agent's idle ping, and any other ping", async () => {
    const l = lane();
    const machine = await pair(l);
    const host = await connectHost(l, machine);
    const status = async () => (await l.admin("GET", "/computers")).body.computers[0];
    expect(await status()).toMatchObject({ online: true, lastAutoPongAt: null, fallbackPings: 0 });

    host.socket.send(HOST_PING);
    expect(await host.box.next((message) => (message === HOST_PONG ? message : undefined))).toBe(
      HOST_PONG,
    );
    // The exact ping is Cloudflare's to answer: it shows up as the last auto-answer, never as a fallback.
    const auto = await status();
    expect(auto.fallbackPings).toBe(0);
    expect(Date.parse(auto.lastAutoPongAt)).not.toBeNaN();

    host.socket.send('{"version":2,"type":"ping"}');
    expect(await host.box.next((message) => (message === HOST_PONG ? message : undefined))).toBe(
      HOST_PONG,
    );
    // Any other ping wakes the agent and is counted, so a pi-env that changes its ping shows in `list`.
    expect(await status()).toMatchObject({ fallbackPings: 1, lastAutoPongAt: auto.lastAutoPongAt });

    // A reconnect (`replace=1`) starts both afresh.
    const again = await connectHost(l, machine);
    expect(await status()).toMatchObject({ online: true, lastAutoPongAt: null, fallbackPings: 0 });
    again.socket.close(1000);
    host.socket.close(1000);
  });

  it("refuses a second host without replace, and replaces the first with it", async () => {
    const l = lane();
    const machine = await pair(l);
    const first = await connectHost(l, machine);
    const refused = await l.upgrade(
      `/v1/servers/${machine.id}/connect?name=x`,
      machine.access,
      "pi-server.host.v5",
    );
    expect(refused.status).toBe(409);
    const second = await connectHost(l, machine, true);
    expect(await first.box.close()).toMatchObject({ code: 1012, reason: "Server host replaced" });
    second.socket.close(1000);
  });

  it("refuses a channel MiPi never announced", async () => {
    const l = lane();
    const machine = await pair(l);
    const response = await l.upgrade(
      `/v1/servers/${machine.id}/channels/${crypto.randomUUID()}`,
      machine.access,
      "pi-server.channel.v1",
    );
    expect(response.status).toBe(404);
  });

  it("reports an offline machine clearly", async () => {
    const l = lane();
    const machine = await pair(l);
    const check = await l.admin("POST", "/check", { computer: machine.id });
    expect(check).toEqual({ status: 409, body: { error: "The computer is offline" } });
  });

  it("fails a session the machine refuses", async () => {
    const l = lane();
    const machine = await pair(l);
    const host = await connectHost(l, machine);
    host.socket.addEventListener("message", (event) => {
      const control = JSON.parse(event.data as string) as Record<string, any>;
      if (control.type === "connection_open") {
        host.socket.send(
          JSON.stringify({
            version: 2,
            type: "connection_close",
            connection_id: control.connection_id,
            code: 1011,
          }),
        );
      }
    });
    const check = await l.admin("POST", "/check", { computer: machine.id });
    expect(check).toEqual({
      status: 409,
      body: { error: "The computer refused the session (1011)" },
    });
    host.socket.close(1000);
  });

  it("revokes at once: the host socket closes and the tokens stop working", async () => {
    const l = lane();
    const machine = await pair(l);
    const host = await connectHost(l, machine);
    const { body } = await l.admin("POST", "/revoke", { computer: machine.id });
    expect(body.computers[0]).toMatchObject({ paired: false, online: false });
    expect(await host.box.close()).toMatchObject({ code: 1008 });
    expect(
      (
        await l.upgrade(
          `/v1/servers/${machine.id}/connect?replace=1`,
          machine.access,
          "pi-server.host.v5",
        )
      ).status,
    ).toBe(401);
    expect(
      (await (
        await l.token({ grant_type: "refresh_token", refresh_token: machine.refresh })
      ).json()) as object,
    ).toMatchObject({ error: "invalid_grant" });
  });

  describe("a machine signs itself out, as pi-env uninstall does (MIPI-185)", () => {
    const revoke = (l: Lane, fields: Record<string, string>, method = "POST") =>
      l.call(
        new Request(`${base}/v1/oauth/revoke`, {
          method,
          ...(method === "POST"
            ? {
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams(fields).toString(),
              }
            : {}),
        }),
      );
    /** The form pi-env 1.11.0 sends. */
    const form = (token: string) => ({
      token,
      client_id: "pi-env",
      token_type_hint: "refresh_token",
    });
    const paired = async (l: Lane, id: string) =>
      (await l.admin("GET", "/computers")).body.computers.find(
        (computer: { id: string }) => computer.id === id,
      );

    it("closes its socket, ends its tokens, and keeps its record and folders", async () => {
      const l = lane();
      const [machine, other] = [await pair(l), await pair(l, serverId(), "Other PC")];
      await l.admin("POST", "/roots", { computer: machine.id, roots: ["/srv/project"] });
      const host = await connectHost(l, machine);
      const response = await revoke(l, form(machine.refresh));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await host.box.close()).toMatchObject({ code: 1008 });
      expect(
        (await l.token({ grant_type: "refresh_token", refresh_token: machine.refresh })).status,
      ).toBe(400);
      expect(
        (await l.upgrade(`/v1/servers/${machine.id}/connect`, machine.access, "pi-server.host.v5"))
          .status,
      ).toBe(401);
      expect(await paired(l, machine.id)).toMatchObject({
        name: "Test PC",
        roots: ["/srv/project"],
        paired: false,
        online: false,
      });
      expect(await paired(l, other.id)).toMatchObject({ paired: true });
      // Again, as after an answer that was lost: still done.
      expect((await revoke(l, form(machine.refresh))).status).toBe(200);
    });

    it("works while Computers is paused, and leaves it paused", async () => {
      const l = lane();
      const machine = await pair(l);
      await l.admin("POST", "/switch", { enabled: false });
      expect((await revoke(l, form(machine.refresh))).status).toBe(200);
      expect((await l.admin("GET", "/computers")).body).toMatchObject({ enabled: false });
      expect(await paired(l, machine.id)).toMatchObject({ paired: false });
    });

    it("takes an expired token and the one before the last, which can't refresh any more", async () => {
      for (const which of ["expired", "previous"] as const) {
        const l = lane();
        const machine = await pair(l);
        if (which === "previous") {
          await l.token({ grant_type: "refresh_token", refresh_token: machine.refresh });
        }
        await runInDurableObject(l.stub, (_agent, state) => {
          state.storage.sql.exec(
            which === "expired"
              ? `UPDATE ${GRANTS_TABLE} SET refresh_expires_at = 1`
              : `UPDATE ${GRANTS_TABLE} SET previous_until = 1`,
          );
        });
        expect(
          (await l.token({ grant_type: "refresh_token", refresh_token: machine.refresh })).status,
          which,
        ).toBe(400);
        expect(await paired(l, machine.id), which).toMatchObject({ paired: true });
        expect((await revoke(l, form(machine.refresh))).status, which).toBe(200);
        expect(await paired(l, machine.id), which).toMatchObject({ paired: false });
      }
    });

    it("answers 200 for a token nobody has, and revokes and logs nothing", async () => {
      const l = lane();
      const machine = await pair(l);
      for (const token of [newRefreshToken(), machine.access, "mpr1_short", "junk"]) {
        expect((await revoke(l, form(token))).status, token).toBe(200);
      }
      expect(await paired(l, machine.id)).toMatchObject({ paired: true });
      const revocations = async () =>
        (await runInDurableObject(l.stub, (agent) => agent.diagEvents())).filter(
          ({ kind }) => kind === "pc.revoked",
        );
      expect(await revocations()).toEqual([]);
      // One is logged for a token that is a machine's, and none for the same token again.
      await revoke(l, form(machine.refresh));
      await revoke(l, form(machine.refresh));
      expect(await revocations()).toHaveLength(1);
    });

    it("answers anything but pi-env's request at the edge, without waking the agent", async () => {
      let woken = 0;
      const l = lane({}, { on: false });
      const laneEnv = {
        ...l.laneEnv,
        AGENT: new Proxy(env.AGENT, {
          get(target, name) {
            if (name === "getByName" || name === "get") woken += 1;
            const value = Reflect.get(target, name, target) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      } as Env;
      const ask = async (body: string, method = "POST") =>
        (
          await worker.fetch(
            new Request(`${base}/v1/oauth/revoke`, {
              method,
              ...(method === "POST"
                ? { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body }
                : {}),
            }),
            laneEnv,
          )
        ).status;
      const token = newRefreshToken();
      expect(await ask("", "GET")).toBe(405);
      expect(await ask(`token=${token}`)).toBe(400);
      expect(await ask(`token=${token}&client_id=other`)).toBe(400);
      expect(await ask("client_id=pi-env")).toBe(400);
      expect(await ask("client_id=pi-env&token=")).toBe(400);
      expect(await ask(`client_id=pi-env&token=${token}&token=${token}`)).toBe(400);
      expect(await ask(`client_id=pi-env&token=${"x".repeat(5000)}`)).toBe(413);
      expect(await ask("client_id=pi-env&token=junk")).toBe(200);
      expect(woken).toBe(0);
      expect(await ask(`client_id=pi-env&token=${token}`)).toBe(200);
      expect(woken).toBeGreaterThan(0);
    });
  });

  it("never sends the web door's events to a machine's socket", async () => {
    const l = lane();
    const machine = await pair(l);
    const host = await connectHost(l, machine);
    // A web socket opens and gets its session snapshot; the machine's host socket gets nothing.
    const web = await l.call(
      new Request(`${base}/api/sessions/${encodeURIComponent(l.owner)}`, {
        headers: { Upgrade: "websocket", Authorization: "Bearer test-spike-token", Origin: base },
      }),
    );
    expect(web.status).toBe(101);
    const socket = web.webSocket!;
    socket.accept();
    const page = inbox(socket);
    await page.next((message) => (typeof message === "string" ? message : undefined));
    socket.close(1000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(host.box.messages).toEqual([]);
    host.socket.close(1000);
  });
});

describe("admin", () => {
  it("lists which chats may change files and run commands, and ends that on End now, revoke and pause", async () => {
    const l = lane();
    const [one, two] = [await pair(l), await pair(l, serverId(), "Other PC")];
    const now = Date.now();
    // A chat the agent has, in which nothing was stopped or reset.
    const [chat] = await runInDurableObject(l.stub, (_instance, state) =>
      state.storage.sql
        .exec<{ id: number }>("SELECT id FROM conversations ORDER BY id LIMIT 1")
        .toArray()
        .map(({ id }) => id),
    );
    const give = () =>
      runInDurableObject(l.stub, (_instance, state) => {
        const store = new ComputerStore(state.storage.sql);
        const mark = { count: 0, entry: Number.MAX_SAFE_INTEGER - 1 };
        for (const { id } of [one, two]) {
          store.putSessionGrant(
            { conversationId: chat!, computer: id, expiresAt: now + 60_000, mark },
            now,
          );
        }
        // Of a chat a restored backup doesn't have: never listed.
        store.putSessionGrant(
          { conversationId: 999_999, computer: one.id, expiresAt: now + 60_000, mark },
          now,
        );
        expect(store.sessionGrant(chat!, one.id, now + 59_999)).toBeDefined();
        expect(store.sessionGrant(chat!, one.id, now + 60_000)).toBeUndefined();
      });
    const access = (body: Record<string, any>) =>
      Object.fromEntries(
        (body.computers as { id: string; access: unknown[] }[]).map(({ id, access }) => [
          id,
          access,
        ]),
      );
    const held = [{ conversationId: chat, expiresAt: new Date(now + 60_000).toISOString() }];
    // Of a chat stopped since: not listed either.
    await runInDurableObject(l.stub, (_instance, state) =>
      new ComputerStore(state.storage.sql).putSessionGrant(
        {
          conversationId: chat!,
          computer: one.id,
          expiresAt: now + 60_000,
          mark: { count: 1, entry: 0 },
        },
        now,
      ),
    );
    expect(access((await l.admin("GET", "/computers")).body)).toEqual({
      [one.id]: [],
      [two.id]: [],
    });
    await give();
    expect(access((await l.admin("GET", "/computers")).body)).toEqual({
      [one.id]: held,
      [two.id]: held,
    });
    expect(access((await l.admin("POST", "/end-access", { computer: one.id })).body)).toEqual({
      [one.id]: [],
      [two.id]: held,
    });
    expect(access((await l.admin("POST", "/revoke", { computer: two.id })).body)[two.id]).toEqual(
      [],
    );
    await give();
    const paused = await l.admin("POST", "/switch", { enabled: false });
    expect(access(paused.body)).toEqual({ [one.id]: [], [two.id]: [] });
    // Turning it back on brings none back.
    expect(access((await l.admin("POST", "/switch", { enabled: true })).body)[one.id]).toEqual([]);
  });

  it("sets roots, and refuses a drive, a home folder, a relative path or a sensitive path", async () => {
    const l = lane();
    const machine = await pair(l);
    const ok = await l.admin("POST", "/roots", {
      computer: machine.id,
      roots: ["/home/me/src/MiPi", "C:\\Users\\me\\src\\MiPi", "/home/me/src/MiPi"],
    });
    expect(ok.body.roots).toEqual(["/home/me/src/MiPi", "C:\\Users\\me\\src\\MiPi"]);
    for (const root of [
      "/",
      "C:\\",
      "/home/me",
      "/root",
      "C:\\Users\\me",
      "src/MiPi",
      "/home/me/../x",
      "/home/me/.ssh/project",
      "/home/me/.config/gcloud",
      "C:/Users/me/AppData/project",
      "C:/Users/me/project. ",
      "~",
    ]) {
      expect(rootProblem(root), root).toBeDefined();
      const refused = await l.admin("POST", "/roots", { computer: machine.id, roots: [root] });
      expect(refused.status, root).toBe(400);
    }
  });

  it("adds an approved folder to the ones there now, up to the most a PC may have", async () => {
    const l = lane();
    const machine = await pair(l);
    await l.admin("POST", "/roots", { computer: machine.id, roots: ["/srv/a"] });
    await runInDurableObject(l.stub, (_instance, state) => {
      const store = new ComputerStore(state.storage.sql);
      expect(store.addRoot(machine.id, "/srv/b", 2)).toBe("added");
      expect(store.addRoot(machine.id, "/srv/b", 2)).toBe("present");
      expect(store.addRoot(machine.id, "/srv/c", 2)).toBe("full");
      expect(store.addRoot(serverId(), "/srv/b", 2)).toBe("gone");
    });
    const { body } = await l.admin("GET", "/computers");
    expect(body.computers[0].roots).toEqual(["/srv/a", "/srv/b"]);
  });

  it("removes a machine, and refuses an unknown one", async () => {
    const l = lane();
    const machine = await pair(l);
    expect((await l.admin("POST", "/check", { computer: serverId() })).status).toBe(404);
    expect((await l.admin("POST", "/check", { computer: "nope" })).status).toBe(400);
    const removed = await l.admin("POST", "/remove", { computer: machine.id });
    expect(removed.body.computers).toEqual([]);
  });

  it("needs the admin token", async () => {
    const l = lane();
    const response = await l.call(new Request(`${base}/api/admin/gateways/computers/computers`));
    expect(response.status).toBe(401);
  });
});

describe("the master switch (Milestone 3a)", () => {
  it("is off on a new lane: pairing and checks wait, and the PCs are refused with 409, never 401", async () => {
    const l = lane({}, { on: false });
    expect((await l.admin("GET", "/computers")).body).toEqual({ enabled: false, computers: [] });
    expect(await l.admin("POST", "/pair", {})).toEqual({
      status: 409,
      body: { error: "Computers is turned off: turn it on first" },
    });
    // pi-env would report a 400 or 401 as a removed machine: a paused relay answers 409.
    const token = await l.token({ grant_type: "refresh_token", refresh_token: "mpr1_x" });
    expect(token.status).toBe(409);
    expect(await token.json()).toMatchObject({ error: "computers_paused" });
    expect((await l.admin("POST", "/switch", { enabled: "yes" })).status).toBe(400);
  });

  it("pauses at once and keeps the pairing, so the PC reconnects without a new code", async () => {
    const l = lane();
    const machine = await pair(l);
    const host = await connectHost(l, machine);
    const off = await l.admin("POST", "/switch", { enabled: false });
    expect(off.body).toMatchObject({
      enabled: false,
      computers: [{ paired: true, online: false }],
    });
    expect(await host.box.close()).toMatchObject({ code: 1001, reason: "Computers is turned off" });
    // Its token is still good at the edge; the agent answers 409 to the connect, the refresh and a check.
    expect(
      (
        await l.upgrade(
          `/v1/servers/${machine.id}/connect?replace=1`,
          machine.access,
          "pi-server.host.v5",
        )
      ).status,
    ).toBe(409);
    expect(
      (await l.token({ grant_type: "refresh_token", refresh_token: machine.refresh })).status,
    ).toBe(409);
    expect((await l.admin("POST", "/check", { computer: machine.id })).status).toBe(409);

    await l.admin("POST", "/switch", { enabled: true });
    const back = await connectHost(l, machine);
    expect((await l.admin("GET", "/computers")).body.computers[0]).toMatchObject({
      paired: true,
      online: true,
    });
    // Its refresh token still works too.
    expect(
      (await l.token({ grant_type: "refresh_token", refresh_token: machine.refresh })).status,
    ).toBe(200);
    back.socket.close(1000);
  });

  it("keeps the switch in an exported table", async () => {
    const l = lane();
    await l.admin("GET", "/computers");
    expect(isUnexportedTable(SETTINGS_TABLE)).toBe(false);
    const rows = await runInDurableObject(l.stub, (_instance, state) =>
      state.storage.sql
        .exec<{ name: string; value: string }>(`SELECT name, value FROM ${SETTINGS_TABLE}`)
        .toArray(),
    );
    expect(rows).toEqual([{ name: "enabled", value: "on" }]);
  });
});

describe("the activity list (Milestone 5)", () => {
  type Row = {
    id: number;
    at: string;
    computer: string | null;
    computerName: string | null;
    conversationId: number | null;
    kind: string;
    outcome: string;
    summary: string;
  };
  const audit = async (l: Lane, query = "") => {
    const { status, body } = await l.admin("GET", `/audit${query}`);
    expect(status).toBe(200);
    return body as unknown as { rows: Row[]; hasMore: boolean };
  };
  /** Oldest first: `kind outcome name: summary`. */
  const lines = async (l: Lane, query?: string) =>
    (await audit(l, query)).rows
      .map((row) => `${row.kind} ${row.outcome} ${row.computerName}: ${row.summary}`)
      .reverse();
  const enroll = async (l: Lane, id: string, body: Record<string, unknown>) => {
    const { body: made } = await l.admin("POST", "/pair", body);
    const response = await l.token({
      grant_type: "urn:radius:params:oauth:grant-type:enrollment_code",
      code: made.code,
      server_id: id,
    });
    expect(response.status).toBe(200);
    return {
      code: made.code as string,
      tokens: (await response.json()) as Record<string, string>,
    };
  };
  const uninstall = (l: Lane, token: string) =>
    l.call(
      new Request(`${base}/v1/oauth/revoke`, {
        method: "POST",
        body: new URLSearchParams({ token, client_id: "pi-env" }),
      }),
    );
  /** Lets the agent's first chat change files on a PC for a minute. */
  const give = (l: Lane, computer: string) =>
    runInDurableObject(l.stub, (_instance, state) => {
      const { sql } = state.storage;
      const { id } = sql
        .exec<{ id: number }>("SELECT id FROM conversations ORDER BY id LIMIT 1")
        .one();
      const now = Date.now();
      new ComputerStore(sql).putSessionGrant(
        {
          conversationId: id,
          computer,
          expiresAt: now + 60_000,
          mark: { count: 0, entry: Number.MAX_SAFE_INTEGER - 1 },
        },
        now,
      );
      return id;
    });

  it("has one row for each thing the owner or the PC did, and none for what changed nothing", async () => {
    const l = lane();
    const id = serverId();
    const first = await enroll(l, id, { name: "Desk PC" });
    // The switch as it is, the folders as they are, access nobody has.
    await l.admin("POST", "/switch", { enabled: true });
    await l.admin("POST", "/roots", { computer: id, roots: [] });
    await l.admin("POST", "/end-access", { computer: id });
    expect(await lines(l)).toEqual([
      "switch ok null: Turned Computers on",
      "pair ok Desk PC: Paired",
    ]);

    await l.admin("POST", "/roots", { computer: id, roots: ["/srv/a", "/srv/b"] });
    await l.admin("POST", "/roots", { computer: id, roots: ["/srv/b", "/srv/a"] });
    await l.admin("POST", "/roots", { computer: id, roots: ["/srv/b", "/srv/c"] });
    const chat = await give(l, id);
    await l.admin("POST", "/end-access", { computer: id });
    await l.admin("POST", "/end-access", { computer: id });
    expect((await audit(l)).rows[0]).toMatchObject({ kind: "end_access", conversationId: chat });
    await l.admin("POST", "/revoke", { computer: id });
    await l.admin("POST", "/revoke", { computer: id });
    const again = await enroll(l, id, { computer: id });
    // Paired again while it still had its grant: that ends the old one, and is one row too.
    const third = await enroll(l, id, { computer: id });
    expect((await lines(l)).slice(2)).toEqual([
      "roots ok Desk PC: Added /srv/a, /srv/b",
      "roots ok Desk PC: Added /srv/c. Removed /srv/a",
      "end_access ok Desk PC: Ended the time to change files and run commands",
      "revoke ok Desk PC: Revoked by the owner",
      "pair ok Desk PC: Paired again, with the folders it had",
      "pair ok Desk PC: Paired again, with the folders it had",
    ]);

    await l.admin("POST", "/switch", { enabled: false });
    expect((await uninstall(l, third.tokens.refresh_token!)).status).toBe(200);
    expect((await uninstall(l, third.tokens.refresh_token!)).status).toBe(200);
    await l.admin("POST", "/remove", { computer: id });
    // Read while Computers is off, and of a PC that is gone.
    expect((await lines(l, `?computer=${id}`)).slice(-2)).toEqual([
      "revoke ok Desk PC: Signed itself out: pi-env was uninstalled on it",
      "remove ok Desk PC: Removed by the owner, with its folders",
    ]);
    expect((await lines(l)).slice(-3)[0]).toBe(
      "switch ok null: Turned Computers off: every computer is paused",
    );

    // No code or token, in any form it is typed in.
    const table = await runInDurableObject(l.stub, (_instance, state) =>
      JSON.stringify(state.storage.sql.exec(`SELECT * FROM ${AUDIT_TABLE}`).toArray()),
    );
    for (const { code, tokens } of [first, again, third]) {
      for (const secret of [
        code,
        code.replaceAll("-", ""),
        tokens.access_token!,
        tokens.refresh_token!,
      ]) {
        expect(table).not.toContain(secret);
      }
    }
  });

  it("removes a paired PC with one row", async () => {
    const l = lane();
    const machine = await pair(l);
    await l.admin("POST", "/remove", { computer: machine.id });
    expect((await lines(l)).slice(2)).toEqual([
      "remove ok Test PC: Removed by the owner, with its folders",
    ]);
  });

  it("pages by limit and before, and refuses any other query", async () => {
    const l = lane();
    const machine = await pair(l);
    for (const root of ["/srv/a", "/srv/b", "/srv/c"]) {
      await l.admin("POST", "/roots", { computer: machine.id, roots: [root] });
    }
    const first = await audit(l, "?limit=2");
    expect(first.hasMore).toBe(true);
    const rest = await audit(l, `?limit=3&before=${first.rows[1]!.id}`);
    // Exactly the last page: no more after it.
    expect(rest.hasMore).toBe(false);
    expect([...first.rows, ...rest.rows]).toEqual((await audit(l)).rows);
    expect(first.rows[0]!.at).toBe(new Date(first.rows[0]!.at).toISOString());
    expect(await audit(l, `?computer=${serverId()}`)).toEqual({ rows: [], hasMore: false });
    for (const query of [
      "?limit=0",
      "?limit=101",
      "?limit=1.5",
      "?limit=",
      "?limit=2&limit=2",
      "?before=0",
      "?before=-1",
      "?before=99999999999999999999",
      "?before=x",
      "?computer=Desk",
      "?computer=",
      "?kind=tool",
    ]) {
      expect((await l.admin("GET", `/audit${query}`)).status, query).toBe(400);
    }
    // Settings' own route passes its query on the same way.
    const settings = (query: string) =>
      l.call(withSpikeToken(`${base}/api/computers/audit${query}`));
    expect(await (await settings("?limit=2")).json()).toEqual(first);
    expect((await settings("?limit=0")).status).toBe(400);
    expect((await l.call(new Request(`${base}/api/computers/audit`))).status).toBe(401);
  });

  it("comes back from a backup, and a row added after gets a higher id", async () => {
    const l = lane();
    const machine = await pair(l);
    await l.admin("POST", "/roots", { computer: machine.id, roots: ["/srv/a"] });
    const before = await audit(l);
    expect(isUnexportedTable(AUDIT_TABLE)).toBe(false);
    const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const response = await l.call(
        new Request(`${base}/api/admin${path}`, {
          method,
          headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      expect(response.status, path).toBe(200);
      return (await response.json()) as T;
    };
    const header = await call<ExportHeader>("POST", "/export/begin");
    const rows: ExportRow[] = [];
    let next: ExportPage["next"];
    do {
      const cursor =
        next === undefined ? "" : `?cursor=${encodeURIComponent(JSON.stringify(next))}`;
      const page = await call<ExportPage>("GET", `/export/page${cursor}`);
      rows.push(...page.rows);
      next = page.next;
    } while (next !== undefined);
    expect(await call("POST", "/export/end")).toMatchObject({ consistent: true });
    // Gone after the restore, and its id is free again: the rows there were are what counts.
    await l.admin("POST", "/roots", { computer: machine.id, roots: [] });

    await call("POST", "/restore/begin", { header, confirm: MIPI_VERSION });
    await call("POST", "/restore/rows", { rows });
    const counts: Record<string, number> = {};
    for (const { table } of rows) counts[table] = (counts[table] ?? 0) + 1;
    await call("POST", "/restore/end", { rows: counts });
    expect(await audit(l)).toEqual(before);
    // The pairing didn't come back: pairing it again is the next row.
    await enroll(l, machine.id, { computer: machine.id });
    const after = await audit(l);
    expect(after.rows.slice(1)).toEqual(before.rows);
    expect(after.rows[0]).toMatchObject({ kind: "pair", id: before.rows[0]!.id + 1 });
  });
});

describe("the signing key (Milestone 3a)", () => {
  it("is derived from the vault key: a PC with a token signed any other way refreshes, never re-pairs", async () => {
    const l = lane();
    const machine = await pair(l);
    // A token as Milestone 2 signed it, with the retired MIPI_PC_TOKEN_KEY used as the HMAC key itself.
    const old = await crypto.subtle.importKey(
      "raw",
      Uint8Array.from(atob("ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8="), (c) => c.charCodeAt(0)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const stale = await signAccess(old, {
      serverId: machine.id,
      grantId: "g",
      expiresAt: Date.now() / 1000 + 600,
    });
    expect(
      (await l.upgrade(`/v1/servers/${machine.id}/connect?replace=1`, stale, "pi-server.host.v5"))
        .status,
    ).toBe(401);
    // pi-env refreshes after a 401: the refresh token is a hash in the store, not a signature, so it still works.
    const refreshed = await l.token({
      grant_type: "refresh_token",
      refresh_token: machine.refresh,
    });
    expect(refreshed.status).toBe(200);
    const fresh = ((await refreshed.json()) as Record<string, string>).access_token!;
    const host = await connectHost(l, { id: machine.id, access: fresh });
    host.socket.close(1000);
  });
});

describe("Settings → Computers (/api/computers)", () => {
  const same = {
    Origin: base,
    "Sec-Fetch-Site": "same-origin",
    "Content-Type": "application/json",
  };

  const device = (l: Lane, id: string, fields: Record<string, string> = {}) =>
    l.call(
      new Request(`${base}/v1/oauth/device`, {
        method: "POST",
        body: new URLSearchParams({
          client_id: "pi-env",
          scope: "host offline_access",
          server_id: id,
          ...fields,
        }),
      }),
    );

  const decision = (l: Lane, step: "preview" | "approve", body: unknown) =>
    l.call(
      withSpikeToken(`${base}/api/computers/device/${step}`, {
        method: "POST",
        headers: same,
        body: JSON.stringify(body),
      }),
    );

  it("serves both pinned install scripts while Computers is off", async () => {
    const l = lane({}, { on: false });
    for (const ext of ["sh", "ps1"]) {
      const response = await l.call(new Request(`${base}/v1/pair/install.${ext}`));
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toContain("text/plain");
      const script = await response.text();
      expect(script).toContain(
        `https://registry.npmjs.org/@earendil-works/pi-env/-/pi-env-${PI_ENV_VERSION}.tgz`,
      );
      expect(script).toContain("gateway='https://mipi.example'".slice(ext === "ps1" ? 8 : 0));
      // A pairing code goes to pi-env on stdin, never as an argument.
      expect(script).toContain("--code-stdin");
      expect(script).not.toMatch(/--code\s/);
      expect(script).toMatch(/[0-9a-f]{128}/);
    }
  });

  it("has Windows start pi-env with no window, and leaves Linux alone (MIPI-163)", async () => {
    const l = lane();
    const script = async (ext: string) =>
      (await l.call(new Request(`${base}/v1/pair/install.${ext}`))).text();
    const windows = await script("ps1");
    expect(windows).toContain("Join-Path $env:SystemRoot 'System32\\wscript.exe'");
    expect(windows).toContain(`$arguments = '//B //Nologo "' + $launcher + '"'`);
    expect(windows).toContain("Set-ScheduledTask -TaskName $task -Action");
    // The task's name is the one pi-env recorded, never a fixed one.
    expect(windows).toContain("$service.name");
    expect(windows).not.toMatch(/-TaskName '?pi-env/);
    // ASCII writes no byte order mark, which wscript refuses.
    expect(windows).toContain("WriteAllText($launcher, $js, [Text.Encoding]::ASCII)");
    const launcher = /@'\n([^]*?)\n'@/.exec(windows)![1]!;
    expect(launcher).toContain("shell.Run(command, 0, true)");
    // A line that starts with '@ would end the here-string early.
    expect(launcher).not.toContain("'@");
    // oxlint-disable-next-line no-control-regex -- ASCII, control characters included.
    expect(launcher).toMatch(/^[\x00-\x7f]*$/);
    expect(await script("sh")).not.toMatch(/wscript|launch\.js/);
  });

  it("identifies an unconfigured relay when reviewing a device code", async () => {
    expect(relayKeyProblem(await tokenKey(() => "off"))).toContain("computers need MIPI_VAULT_KEY");
    const invalid = await tokenKey(() => "invalid");
    expect(invalid.kind).toBe("invalid");
    expect(relayKeyProblem(invalid)).toContain("MIPI_VAULT_KEY");
    expect(relayKeyProblem(await tokenKey(() => env.MIPI_VAULT_KEY))).toBeUndefined();
  });

  it("checks device requests, caps pending codes and drops them on pause or expiry", async () => {
    const l = lane({}, { on: false });
    const id = "0123abcd-4567-4890-abcd-ef0123456789";
    expect((await device(l, id.toUpperCase())).status).toBe(400);
    expect((await device(l, id, { client_id: "other" })).status).toBe(400);
    expect((await device(l, id, { scope: "host" })).status).toBe(400);
    expect((await device(l, id, { ignored: "a".repeat(4096) })).status).toBe(413);
    expect((await device(l, id)).status).toBe(409);
    await l.admin("POST", "/switch", { enabled: true });
    const fresh = await Promise.all(Array.from({ length: 6 }, () => device(l, id)));
    expect(fresh.map((response) => response.status).sort()).toEqual([200, 200, 200, 200, 200, 429]);
    const pair = await fresh
      .find((response) => response.ok)!
      .json<{ user_code: string; device_code: string }>();
    expect(isUnexportedTable("app_private_pc_devices")).toBe(true);
    await runInDurableObject(l.stub, (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ user_hash: string; device_hash: string }>(
          "SELECT user_hash, device_hash FROM app_private_pc_devices",
        )
        .toArray();
      expect(rows).toHaveLength(5);
      for (const row of rows) {
        expect(row.user_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(row.device_hash).toMatch(/^[0-9a-f]{64}$/);
      }
      state.storage.sql.exec("UPDATE app_private_pc_devices SET expires_at = 0");
    });
    expect((await decision(l, "preview", { code: pair.user_code })).status).toBe(404);
    expect((await device(l, id)).status).toBe(200);
    await l.admin("POST", "/switch", { enabled: false });
    expect(
      (await l.token({ grant_type: DEVICE_GRANT, device_code: pair.device_code })).status,
    ).toBe(409);
    await l.admin("POST", "/switch", { enabled: true });
    const count = await runInDurableObject(
      l.stub,
      (_instance, state) =>
        state.storage.sql.exec("SELECT * FROM app_private_pc_devices").toArray().length,
    );
    expect(count).toBe(0);
  });

  it("accepts poll jitter before and after approval and still backs off early polls", async () => {
    const l = lane();
    await runInDurableObject(l.stub, (_instance, state) => {
      const store = new ComputerStore(state.storage.sql);
      const computer = crypto.randomUUID();
      expect(store.addDevice("device-hash", "user-hash", computer, 1000)).toBe(true);
      expect(store.devicePoll("device-hash", 2000)).toEqual({ kind: "slow_down" });
      expect(store.devicePoll("device-hash", 11_500)).toEqual({ kind: "authorization_pending" });
      store.approveDevice("user-hash", "Desk PC");
      expect(store.devicePoll("device-hash", 21_000)).toEqual({
        kind: "approved",
        computer,
        name: "Desk PC",
      });
      store.putComputer(computer, "Desk PC", 21_000);
      expect(store.removeComputer(computer)).toBe(true);
      expect(store.devicePoll("device-hash", 22_000)).toEqual({ kind: "expired_token" });
    });
  });

  it("requires the owner to approve the named pairing and issues a grant only once", async () => {
    const l = lane();
    const old = await pair(l, serverId(), "Desk PC");
    await l.admin("POST", "/roots", { computer: old.id, roots: ["/srv/project"] });
    const newId = serverId();
    for (const [id, kind] of [
      [newId, "new"],
      [old.id, "repair"],
    ] as const) {
      const started = await device(l, id);
      expect(started.status).toBe(200);
      expect(started.headers.get("Cache-Control")).toBe("no-store");
      const request = await started.json<{
        user_code: string;
        device_code: string;
        verification_uri_complete: string;
      }>();
      expect(request).toMatchObject({
        expires_in: 300,
        interval: 5,
        verification_uri: `${base}/?settings=computers`,
      });
      expect(request.verification_uri_complete).toBe(
        `${base}/?settings=computers#user_code=${request.user_code}`,
      );
      const poll = () =>
        l.token({
          grant_type: DEVICE_GRANT,
          device_code: request.device_code,
          name: "Name sent by the PC",
        });
      const allowPoll = () =>
        runInDurableObject(l.stub, (_instance, state) => {
          state.storage.sql.exec("UPDATE app_private_pc_devices SET poll_at = 0");
        });
      expect(await (await poll()).json()).toMatchObject({ error: "slow_down" });
      await allowPoll();
      expect(await (await poll()).json()).toMatchObject({ error: "authorization_pending" });
      const body = { code: request.user_code, id, kind };
      const unsigned = await l.call(
        new Request(`${base}/api/computers/device/approve`, {
          method: "POST",
          headers: same,
          body: JSON.stringify(body),
        }),
      );
      expect(unsigned.status).toBe(401);
      const preview = await decision(l, "preview", body);
      expect(await preview.json()).toEqual({
        id,
        kind,
        ...(kind === "repair" ? { name: "Desk PC" } : {}),
      });
      expect((await decision(l, "approve", { ...body, id: serverId() })).status).toBe(409);
      expect((await decision(l, "approve", { ...body, name: "  New PC  " })).status).toBe(200);
      await allowPoll();
      const results = await Promise.all([poll(), poll()]);
      expect(results.map((response) => response.status).sort()).toEqual([200, 400]);
      expect(await results.find((response) => response.ok)!.json()).toMatchObject({
        server_id: id,
        token_type: "Bearer",
        organization_id: "mipi",
        principal_id: "owner",
      });
      expect(await (await poll()).json()).toMatchObject({ error: "expired_token" });
    }
    expect(
      (await l.token({ grant_type: "refresh_token", refresh_token: old.refresh })).status,
    ).toBe(400);
    expect((await l.admin("GET", "/computers")).body.computers).toContainEqual(
      expect.objectContaining({ id: old.id, name: "Desk PC", roots: ["/srv/project"] }),
    );
    expect((await l.admin("GET", "/computers")).body.computers).toContainEqual(
      expect.objectContaining({ id: newId, name: "New PC" }),
    );
  });

  it("is behind the owner's sign-in and the same-origin rule, and answers as the admin API does", async () => {
    const l = lane({}, { on: false });
    expect((await l.call(new Request(`${base}/api/computers/computers`))).status).toBe(401);
    const cross = await l.call(
      withSpikeToken(`${base}/api/computers/switch`, {
        method: "POST",
        headers: { ...same, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
        body: JSON.stringify({ enabled: true }),
      }),
    );
    expect(cross.status).toBe(403);
    const on = await l.call(
      withSpikeToken(`${base}/api/computers/switch`, {
        method: "POST",
        headers: same,
        body: JSON.stringify({ enabled: true }),
      }),
    );
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ enabled: true, computers: [] });
    const code = await l.call(
      withSpikeToken(`${base}/api/computers/pair`, {
        method: "POST",
        headers: same,
        body: JSON.stringify({ name: "Desk" }),
      }),
    );
    expect(code.status).toBe(200);
    expect(await code.json()).toMatchObject({ gateway: base, piEnvVersion: PI_ENV_VERSION });
    const bad = await l.call(
      withSpikeToken(`${base}/api/computers/pair`, { method: "POST", headers: same, body: "{" }),
    );
    expect(bad.status).toBe(400);
  });
});

describe("gateways connector", () => {
  const registration = {
    prefix: "/v1",
    edge: async () => ({ kind: "forward" as const }),
    open: () => {
      throw new Error("not opened");
    },
  };

  it("refuses a bad prefix, a clash, a private table without its prefix, and two auto-responses", () => {
    const owned = (owner: string, overrides: object = {}) => ({
      owner,
      registration: { ...registration, ...overrides },
    });
    expect(() => createGateways([owned("a", { prefix: "/api" })], new Set())).toThrow(
      /invalid gateway prefix/,
    );
    expect(() => createGateways([owned("a", { prefix: "/V1" })], new Set())).toThrow(
      /invalid gateway prefix/,
    );
    expect(() => createGateways([owned("a"), owned("b")], new Set())).toThrow(/which "a" has/);
    expect(() => createGateways([owned("a", { privateTables: ["app_codes"] })], new Set())).toThrow(
      /app_private_/,
    );
    const auto = { autoResponse: { request: "ping", response: "pong" } };
    expect(() =>
      createGateways([owned("a", auto), owned("b", { ...auto, prefix: "/v2" })], new Set()),
    ).toThrow(/auto-response/);
    const gateways = createGateways([owned("a", auto)], new Set(["a"]));
    expect(gateways.ownerOf("/v1/x")).toBe("a");
    expect(gateways.ownerOf("/v10/x")).toBeUndefined();
    expect(gateways.autoResponse).toEqual(auto.autoResponse);
    // An installed but inactive gateway still claims its paths, so the agent never takes one as a web session.
    const inactive = createGateways([owned("a")], new Set());
    expect(inactive.ownerOf("/v1/x")).toBeUndefined();
    expect(inactive.claims("/v1/x")).toBe(true);
    expect(inactive.claims("/api/sessions/x")).toBe(false);
  });

  it("tells a web socket from a gateway's by its first tag", () => {
    expect(socketOwner(["web"])).toEqual({ kind: "web" });
    expect(socketOwner(["gw:x", "pc-host"])).toEqual({
      kind: "gateway",
      owner: "x",
      tags: ["pc-host"],
    });
    expect(socketOwner([])).toEqual({ kind: "unknown" });
  });
});

describe("frames", () => {
  it("round-trips frames split anywhere, and finds the sync after junk", () => {
    const one = encodeFrame(FRAME.result, 7, { a: 1 }, new Uint8Array([0, 255, 10]));
    const two = encodeFrame(FRAME.ping, 0, {});
    const bytes = new Uint8Array([...one, ...two]);
    for (let split = 0; split <= bytes.length; split += 1) {
      const decoder = new FrameDecoder();
      const frames: Frame[] = [
        ...decoder.push(bytes.slice(0, split)),
        ...decoder.push(bytes.slice(split)),
      ];
      expect(frames.map(({ type, id }) => [type, id])).toEqual([
        [FRAME.result, 7],
        [FRAME.ping, 0],
      ]);
      expect([...frames[0]!.payload]).toEqual([0, 255, 10]);
      expect(frames[0]!.json).toEqual({ a: 1 });
    }
    const line = new TextEncoder().encode("hello\nPI-ENV abc\nrest");
    expect(findSync(line, "abc")).toBe("hello\nPI-ENV abc\n".length);
    expect(findSync(line, "abd")).toBe(-1);
  });

  it("refuses a frame whose length is out of range", () => {
    expect(() => new FrameDecoder().push(new Uint8Array([0, 0, 0, 1, 0]))).toThrow(/out of range/);
  });
});
