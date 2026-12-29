// CI protocol smoke test (MIPI-153 Milestone 5a):
// Downloads and SHA-512-verifies the pinned `@earendil-works/pi-env` tarball from npm, runs the real `pi-env` binary in
// foreground against an isolated `--state` directory (never `pi-env install` or `systemctl --user`), and connects it to
// a local zero-dependency HTTP + RFC 6455 WebSocket relay importing MiPi's real relay constants, `PiEnvSession`,
// `browseFolders` and `PiEnvExecutionEnv`.
//
// Verifies every L25 protocol contract end to end:
//   1. `POST /v1/oauth/token` enrollment-code exchange and `pi-server.host.v5` host WebSocket connect.
//   2. Exact idle-ping bytes (`HOST_PING` = `{"type":"ping","version":2}`) before any server frames are sent.
//   3. Env channel open (`connection_open` -> `pi-server.channel.v1` -> text head -> `PI-ENV <token>\n`).
//   4. `hello` (`version === PI_ENV_VERSION`, `protocol === 1`).
//   5. `browseFolders` (`realpath`, `opendir`, `readdir`, `close`, symlink flagged `{ link: true }`, `.ssh` hidden).
//   6. `PiEnvExecutionEnv` file ops (`writeFile`, `fileInfo`/`lstat`, `openBinaryReader`/`noFollow`/`fstat`/`pread`/
//      `scanLines`, `readTextFile`) plus escaping symlink and `.env` refusals.
//   7. `exec` (`echo mipi-check` + streamed output).
//   8. `FRAME.cancel` terminating a running `sleep` process while the channel WebSocket stays open.
//   9. A `timeout` that says the shell had already exited (`ExecutionError.exited`, from pi-env 1.12.0).
//  10. `pi-env uninstall` revoking its grant at `REVOKE_PATH` with the form `revokedToken` accepts, then removing itself.
//
// On Windows (MIPI-186) it runs 1-4, an `exec` through Git Bash, 9, 10, and a cancel that must end what Git Bash started:
// before pi-env 1.11.0 a `sleep` kept running. The file rules are covered on Linux.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { PI_ENV_INSTALL_PATH, readPiEnvPin } from "../scripts/pi-upgrade.ts";
import { BACKGROUND_CONTEXT } from "../src/agent/pi/context.ts";
import { PiEnvExecutionEnv } from "../src/extensions/optional/computers/env.ts";
import { browseFolders, hello } from "../src/extensions/optional/computers/files.ts";
import {
  CHANNEL_PROTOCOL,
  HOST_PING,
  HOST_PONG,
  HOST_PROTOCOL,
  OWNER_PRINCIPAL,
} from "../src/extensions/optional/computers/relay.ts";
import { revokedToken } from "../src/extensions/optional/computers/device.ts";
import { REVOKE_PATH, SERVER_ID } from "../src/extensions/optional/computers/routes.ts";
import { PiEnvError, PiEnvSession } from "../src/extensions/optional/computers/session.ts";

const windows = process.platform === "win32";
if (!windows && process.platform !== "linux") {
  throw new Error(
    `pi-env-protocol-smoke.mjs runs on Linux and Windows; current platform is ${process.platform}.`,
  );
}
const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : undefined;
if (arch === undefined) {
  throw new Error(`Unsupported architecture for pi-env: ${process.arch}.`);
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const IDLE_PING_TIMEOUT_MS = 35_000;
const CANCEL_POLL_TIMEOUT_MS = 10_000;
const ENROLL_CODE = "ABCD-EFGH-JKMN-PQRS-TVWX";

/** Minimal RFC 6455 server-side frame encoder (unmasked). */
function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (bytes.length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = bytes.length;
  } else if (bytes.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(bytes.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(bytes.length), 2);
  }
  return Buffer.concat([header, bytes]);
}

/** Minimal RFC 6455 server connection wrapper over an upgraded Node `net.Socket`. */
function wrapWebSocket(socket, head = Buffer.alloc(0)) {
  let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;
  let fragOpcode = 0;
  let fragChunks = [];
  const messageListeners = [];
  const closeListeners = [];

  const emitMessage = (data) => {
    for (const listener of messageListeners) listener(data);
  };
  const emitClose = (code, reason) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener(code, reason);
  };
  const sendFrame = (opcode, payload) => {
    if (closed || socket.destroyed) return;
    socket.write(encodeWsFrame(opcode, payload));
  };
  const drain = () => {
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < offset + 2) return;
        length = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (buffer.length < offset + 8) return;
        const big = buffer.readBigUInt64BE(offset);
        assert.ok(big <= BigInt(Number.MAX_SAFE_INTEGER), "WebSocket frame too large");
        length = Number(big);
        offset += 8;
      }
      const maskBytes = masked ? 4 : 0;
      if (buffer.length < offset + maskBytes + length) return;
      const payload = Buffer.from(buffer.subarray(offset + maskBytes, offset + maskBytes + length));
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      }
      buffer = buffer.subarray(offset + maskBytes + length);

      if (opcode === 0x9) {
        sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        sendFrame(0x8, payload.subarray(0, 2));
        socket.end();
        emitClose(code, reason);
        return;
      }

      const dataOpcode = opcode === 0x0 ? fragOpcode : opcode;
      if (!fin) {
        fragOpcode = dataOpcode;
        fragChunks.push(payload);
        continue;
      }
      const full = fragChunks.length > 0 ? Buffer.concat([...fragChunks, payload]) : payload;
      fragChunks = [];
      fragOpcode = 0;
      if (dataOpcode === 0x1) {
        emitMessage(full.toString("utf8"));
      } else if (dataOpcode === 0x2) {
        const copy = new Uint8Array(full.length);
        copy.set(full);
        emitMessage(copy.buffer);
      }
    }
  };

  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drain();
  });
  socket.on("close", () => emitClose(1006, ""));
  socket.on("error", () => emitClose(1006, "socket error"));
  if (buffer.length > 0) queueMicrotask(drain);

  return {
    send(data) {
      if (typeof data === "string") sendFrame(0x1, Buffer.from(data, "utf8"));
      else sendFrame(0x2, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    },
    close(code = 1000, reason = "") {
      if (closed || socket.destroyed) return;
      const reasonBytes = Buffer.from(reason.slice(0, 120), "utf8");
      const payload = Buffer.alloc(2 + reasonBytes.length);
      payload.writeUInt16BE(code, 0);
      reasonBytes.copy(payload, 2);
      sendFrame(0x8, payload);
      socket.end();
      emitClose(code, reason);
    },
    onMessage(listener) {
      messageListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timed out after ${ms} ms waiting for ${label}`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error && error.code === "ESRCH") return false;
    throw error;
  }
  if (windows) return true;
  // Treat a Linux zombie (`State: Z`) as dead so a cancelled child waiting to be reaped doesn't flake.
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    const state = stat.slice(closeParen + 2, closeParen + 3);
    if (state === "Z") return false;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
  }
  return true;
}

function runCommand(program, args, { env, input, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      env,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      timeout: timeoutMs,
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
    if (input !== undefined) {
      child.stdin.end(input);
    }
  });
}

const { version, integrity } = readPiEnvPin(readFileSync(PI_ENV_INSTALL_PATH, "utf8"));
// Windows keeps its temporary folder in `AppData`, where MiPi's denylist refuses to work: there, one in the home folder.
const workDir = mkdtempSync(join(windows ? homedir() : tmpdir(), "mipi-pi-env-smoke-"));
let agentChild;
let agentLogs = "";
let shuttingDown = false;
let server;

try {
  // 1. Download and SHA-512-verify the pinned npm archive.
  const archiveUrl = `https://registry.npmjs.org/@earendil-works/pi-env/-/pi-env-${version}.tgz`;
  console.log(`Downloading ${archiveUrl}`);
  const response = await fetch(archiveUrl);
  assert.equal(response.status, 200, `Failed to download ${archiveUrl}: HTTP ${response.status}`);
  const archiveBytes = Buffer.from(await response.arrayBuffer());
  const actualIntegrity = createHash("sha512").update(archiveBytes).digest("base64");
  assert.equal(actualIntegrity, integrity, "Downloaded pi-env tarball failed SHA-512 verification");

  const tgzPath = join(workDir, "pi-env.tgz");
  writeFileSync(tgzPath, archiveBytes);
  const entry = `package/bin/pi-env-${windows ? "windows" : "linux"}-${arch}/pi-env${windows ? ".exe" : ""}`;
  // Windows' own tar: Git's, which may come first, takes `C:` for a host.
  const tar = windows ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-xzf", tgzPath, "-C", workDir, entry]);
  const binary = join(workDir, entry);
  chmodSync(binary, 0o755);

  // 2. Prepare isolated state dir and filesystem fixtures.
  const stateDir = join(workDir, "state");
  const homeDir = join(workDir, "home");
  const rootDir = join(homeDir, "project");
  const outsideDir = join(homeDir, "outside");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(join(homeDir, ".ssh"), { recursive: true });
  writeFileSync(join(outsideDir, "secret.txt"), "outside-secret\n");
  writeFileSync(join(rootDir, ".env"), "SECRET=1\n");
  if (!windows) {
    symlinkSync(outsideDir, join(rootDir, "escape-link"));
    symlinkSync(outsideDir, join(homeDir, "home-link"));
  }

  const isolatedEnv = {
    // Windows programs need more than PATH (SystemRoot, TEMP), and pi-env finds Git Bash through ProgramFiles.
    ...(windows ? { ...process.env, USERPROFILE: homeDir } : {}),
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: homeDir,
    XDG_DATA_HOME: join(workDir, "xdg-data"),
    XDG_STATE_HOME: join(workDir, "xdg-state"),
    XDG_CONFIG_HOME: join(workDir, "xdg-config"),
  };

  // 3. Start local HTTP + RFC 6455 WebSocket relay stand-in.
  const accessToken = randomBytes(24).toString("base64url");
  const refreshToken = randomBytes(24).toString("base64url");
  let serverId;
  const hostConnected = deferred();
  const idlePingReceived = deferred();
  hostConnected.promise.catch(() => {});
  idlePingReceived.promise.catch(() => {});
  const waitingChannels = new Map();
  const revoked = [];
  let hostSocket;

  server = createServer(async (request, res) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    const json = (status, value) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));

    if (request.method === "POST" && request.url === "/v1/oauth/token") {
      const form = new URLSearchParams(body);
      assert.equal(form.get("client_id"), "pi-env");
      const grantType = form.get("grant_type");
      if (grantType === "urn:radius:params:oauth:grant-type:enrollment_code") {
        assert.equal(form.get("code"), ENROLL_CODE);
        const requestedId = form.get("server_id") ?? "";
        assert.match(requestedId, SERVER_ID);
        serverId = requestedId;
      } else if (grantType !== "refresh_token") {
        json(400, { error: "unsupported_grant_type" });
        return;
      }
      json(200, {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: 3600,
        server_id: serverId,
        organization_id: OWNER_PRINCIPAL.organization_id,
        principal_id: OWNER_PRINCIPAL.id,
      });
      return;
    }
    if (request.method === "POST" && request.url === REVOKE_PATH) {
      const token = revokedToken(new URLSearchParams(body));
      revoked.push(token);
      json(token === undefined ? 400 : 200, {});
      return;
    }
    json(404, { error: "Not found" });
  });

  server.on("upgrade", (request, socket, head) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const protocol = request.headers["sec-websocket-protocol"];
    const key = request.headers["sec-websocket-key"];
    const auth = request.headers.authorization;
    const reject = (status) => {
      socket.write(`HTTP/1.1 ${status} Error\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (typeof key !== "string" || auth !== `Bearer ${accessToken}`) {
      reject(401);
      return;
    }
    const accept = (chosen) => {
      const digest = createHash("sha1")
        .update(key + WS_GUID)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${digest}`,
          `Sec-WebSocket-Protocol: ${chosen}`,
          "",
          "",
        ].join("\r\n"),
      );
      return wrapWebSocket(socket, head);
    };

    if (serverId !== undefined && pathname === `/v1/servers/${serverId}/connect`) {
      if (protocol !== HOST_PROTOCOL) {
        reject(400);
        return;
      }
      hostSocket = accept(HOST_PROTOCOL);
      hostSocket.onMessage((data) => {
        if (typeof data !== "string") return;
        idlePingReceived.resolve(data);
        if (data === HOST_PING) hostSocket.send(HOST_PONG);
      });
      hostConnected.resolve(hostSocket);
      return;
    }

    const prefix = serverId === undefined ? undefined : `/v1/servers/${serverId}/channels/`;
    if (prefix !== undefined && pathname.startsWith(prefix)) {
      const connectionId = pathname.slice(prefix.length);
      const waiter = waitingChannels.get(connectionId);
      if (waiter === undefined || protocol !== CHANNEL_PROTOCOL) {
        reject(404);
        return;
      }
      waitingChannels.delete(connectionId);
      waiter.resolve(accept(CHANNEL_PROTOCOL));
      return;
    }
    reject(404);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  // 4. Enroll against the local relay using the isolated state dir (no systemd service).
  const enrolled = await runCommand(
    binary,
    ["enroll", "--gateway", origin, "--code-stdin", "--state", stateDir],
    { env: isolatedEnv, input: ENROLL_CODE },
  );
  assert.equal(enrolled.code, 0, `pi-env enroll failed:\n${enrolled.output}`);
  assert.ok(serverId !== undefined, "enroll did not exchange enrollment_code for tokens");

  // 5. Run the real daemon in foreground.
  agentChild = spawn(binary, ["agent", "--state", stateDir], {
    env: isolatedEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  agentChild.stdout.on("data", (chunk) => (agentLogs += chunk));
  agentChild.stderr.on("data", (chunk) => (agentLogs += chunk));
  const failWaiters = (reason) => {
    if (shuttingDown) return;
    const error = new Error(reason);
    hostConnected.reject(error);
    idlePingReceived.reject(error);
    for (const waiter of waitingChannels.values()) waiter.reject(error);
    waitingChannels.clear();
  };
  agentChild.once("exit", (code, signal) =>
    failWaiters(`pi-env agent exited early (code=${code}, signal=${signal})`),
  );
  agentChild.once("error", (error) =>
    failWaiters(`pi-env agent failed to start: ${error.message}`),
  );

  await withTimeout(hostConnected.promise, 15_000, "host WebSocket connection");

  // 6. Idle-ping check BEFORE sending `connection_open` (zero server frames sent in between).
  console.log("Waiting for idle ping from real pi-env daemon...");
  const pingText = await withTimeout(
    idlePingReceived.promise,
    IDLE_PING_TIMEOUT_MS,
    "exact HOST_PING idle ping",
  );
  assert.equal(
    pingText,
    HOST_PING,
    `pi-env idle ping drifted from HOST_PING: got ${JSON.stringify(pingText)}`,
  );
  console.log("Idle ping matches HOST_PING byte for byte.");

  // Helper mirroring ComputersRuntime.withSession over the local relay.
  async function withSession(work) {
    const connectionId = randomUUID();
    const channelReady = deferred();
    waitingChannels.set(connectionId, channelReady);
    hostSocket.send(
      JSON.stringify({
        version: 2,
        type: "connection_open",
        connection_id: connectionId,
        kind: "ws",
        principal: OWNER_PRINCIPAL,
      }),
    );
    const channel = await withTimeout(channelReady.promise, 15_000, "channel WebSocket");
    const session = new PiEnvSession({
      send: (data) => channel.send(data),
      close: (code, reason) => channel.close(code, reason),
    });
    channel.onMessage((data) => session.receive(data));
    channel.onClose((code, reason) => session.ended(code, reason));
    try {
      await session.start();
      return await work(session, channel);
    } finally {
      session.close();
      channel.close(1000, "Done");
    }
  }

  /**
   * A shell that exits and leaves a child writing: the command runs into its time limit, and pi-env says how and when the
   * shell ended (MIPI-251). Once the shell has exited, pi-env answers after 100 ms of silence, so (MIPI-252):
   *   - the child starts no process between ticks: starting a `sleep` for each can take longer than that on Windows;
   *   - the shell exits only once the child has written, since starting the child can take longer too.
   * The child ends by itself after 30 seconds should nothing stop it.
   */
  async function checkExitedBeforeTimeout(pcEnv) {
    // Leaves a slow runner time to start Node before the limit.
    const seconds = 5;
    writeFileSync(
      join(rootDir, "ticker.cjs"),
      `const tick = (written) => process.stdout.write("tick\\n", written);
setInterval(tick, 20);
setTimeout(() => process.exit(), 30_000);
tick(() => require("node:fs").writeFileSync("ticking", ""));
`,
    );
    let output = "";
    const result = await withTimeout(
      pcEnv.exec(
        '"$SMOKE_NODE" ticker.cjs & while [ ! -f ticking ]; do kill -0 $! || exit 99; sleep 0.05; done; exit 3',
        {
          timeout: seconds,
          env: { SMOKE_NODE: process.execPath },
          onOutput: (text) => {
            output += text;
          },
        },
        BACKGROUND_CONTEXT,
      ),
      30_000,
      "the timed out exec result",
    );
    assert.equal(
      result.ok,
      false,
      `expected a timeout, got ${JSON.stringify(result)} after ${JSON.stringify(output)}`,
    );
    assert.equal(result.error.code, "timeout");
    const { exited } = result.error;
    assert.ok(exited !== undefined, "the timeout doesn't say that the shell had exited");
    assert.equal(exited.exitCode, 3);
    assert.ok(
      exited.afterMs >= 0 && exited.afterMs < seconds * 1000,
      `the shell exited after ${exited.afterMs} ms, not before the time limit`,
    );
    console.log(`timeout after the shell exited (${exited.afterMs} ms): passed.`);
  }

  /** Windows: a command run through Git Bash, cancelled, must take the `sleep` it started with it (MIPI-153). */
  async function checkGitBashCancel(pcEnv) {
    const abort = new AbortController();
    const started = deferred();
    let output = "";
    // Git Bash says which Windows process its `sleep` is: Windows doesn't show an MSYS program's arguments.
    const running = pcEnv.exec(
      "sleep 600 & cat /proc/$!/winpid; wait",
      {
        onOutput: (text) => {
          output += text;
          const match = /^(\d+)\r?\n/.exec(output);
          if (match !== null) started.resolve(Number(match[1]));
        },
      },
      { ...BACKGROUND_CONTEXT, abortSignal: abort.signal },
    );
    // A command that ends by itself never started its `sleep`: say why instead of timing out.
    void running.then((result) =>
      started.reject(
        new Error(
          `The command ended: ${result.ok ? `exit ${result.value.exitCode}` : result.error.message} ${output}`,
        ),
      ),
    );
    const pid = await withTimeout(started.promise, 30_000, "sleep's Windows process id");
    assert.equal(isProcessAlive(pid), true, "sleep should be running before the cancel");
    abort.abort();
    const cancelled = await withTimeout(running, 10_000, "cancelled exec result");
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, "aborted");
    const deadline = Date.now() + CANCEL_POLL_TIMEOUT_MS;
    while (isProcessAlive(pid) && Date.now() < deadline) await sleep(100);
    assert.equal(isProcessAlive(pid), false, "sleep kept running after FRAME.cancel");
    console.log("hello, exec through Git Bash and FRAME.cancel with its children: passed.");
  }

  // 7. Run protocol 1 ops, browseFolders, PiEnvExecutionEnv file ops/refusals, exec, and FRAME.cancel.
  await withSession(async (session) => {
    const helloReply = await session.request("hello", { protocol: 1 }, { timeoutMs: 15_000 });
    assert.equal(helloReply.json.version, version, "hello.version must match PI_ENV_VERSION");
    assert.equal(helloReply.json.protocol, 1, "hello.protocol must be 1");
    assert.equal(helloReply.json.home, homeDir, "hello.home must match isolated HOME");
    const pcEnv = new PiEnvExecutionEnv({
      computer: { id: serverId, name: "Smoke PC" },
      root: rootDir,
      connect: async () => session,
    });
    if (windows) {
      await checkGitBashCancel(pcEnv);
      await checkExitedBeforeTimeout(pcEnv);
      const node = '"$SMOKE_NODE" ticker.cjs & while [ ! -f ticking ]; do kill -0 $! || exit 99; sleep 0.05; done; exit 3';
      const variants = {
        old: "(i=0; while [ $i -lt 1500 ]; do echo tick; sleep 0.02; i=$((i+1)); done) & exit 3",
        draft: "(exec 9< <(sleep 40); end=$((SECONDS+30)); while [ $SECONDS -lt $end ]; do echo tick; read -t 0.02 -u 9; done) & exit 3",
        node,
      };
      for (let i = 0; i < 20; i += 1) {
        for (const [name, command] of Object.entries(variants)) {
          rmSync(join(rootDir, "ticking"), { force: true });
          let last;
          let gap = 0;
          let ticks = 0;
          const began = performance.now();
          let first;
          const r = await pcEnv.exec(command, { timeout: 5, env: { SMOKE_NODE: process.execPath }, onOutput: (t) => {
            const now = performance.now();
            first ??= now - began;
            if (last !== undefined) gap = Math.max(gap, now - last);
            last = now;
            ticks += t.split("tick").length - 1;
          } }, BACKGROUND_CONTEXT);
          const good = !r.ok && r.error.code === "timeout" && r.error.exited?.exitCode === 3;
          console.log(`BENCH ${name} ${good ? "good" : "BAD"} first=${first?.toFixed(0)} gap=${gap.toFixed(0)} ticks=${ticks} exited=${r.ok ? "-" : r.error.exited?.afterMs} took=${(performance.now() - began).toFixed(0)} ${good ? "" : JSON.stringify(r)}`);
        }
      }
      return;
    }

    const pcInfo = await hello(session);
    const listed = await browseFolders(session, pcInfo, undefined);
    assert.equal(listed.path, homeDir);
    assert.ok(
      listed.folders.some((entry) => entry.name === "project" && entry.link === undefined),
      `Expected project folder in ${JSON.stringify(listed.folders)}`,
    );
    assert.ok(
      listed.folders.some((entry) => entry.name === "home-link" && entry.link === true),
      `Expected home-link flagged as link in ${JSON.stringify(listed.folders)}`,
    );
    assert.ok(
      !listed.folders.some((entry) => entry.name === ".ssh"),
      "Expected .ssh to be hidden by browseFolders",
    );

    const ctx = BACKGROUND_CONTEXT;

    const wrote = await pcEnv.writeFile("sub/hello.txt", "line1\nline2\nline3\n", ctx);
    assert.equal(wrote.ok, true, `writeFile failed: ${wrote.ok ? "" : wrote.error.message}`);

    const info = await pcEnv.fileInfo("sub/hello.txt", ctx);
    assert.equal(info.ok, true, `fileInfo failed: ${info.ok ? "" : info.error.message}`);
    assert.equal(info.value.kind, "file");

    const readerResult = await pcEnv.openBinaryReader("sub/hello.txt", undefined, ctx);
    assert.equal(
      readerResult.ok,
      true,
      `openBinaryReader failed: ${readerResult.ok ? "" : readerResult.error.message}`,
    );
    const reader = readerResult.value;
    try {
      const fstat = await reader.info(ctx);
      assert.equal(fstat.ok, true);
      const chunk = await reader.read(0, 18, ctx);
      assert.equal(chunk.ok, true);
      assert.equal(new TextDecoder().decode(chunk.value), "line1\nline2\nline3\n");
      const scan = await reader.scanLines({ startLine: 1, endLine: 2 }, ctx);
      assert.equal(scan.ok, true);
      assert.equal(scan.value.newlines, 3);
    } finally {
      await reader.close();
    }

    const readText = await pcEnv.readTextFile("sub/hello.txt", ctx);
    assert.equal(readText.ok, true);
    assert.equal(readText.value, "line1\nline2\nline3\n");

    // In-root symlink: exercises `lstat`/`resolvePlain` and raw daemon `open` with `noFollow: true`.
    const inRootLink = join(rootDir, "in-root-link.txt");
    symlinkSync(join(rootDir, "sub/hello.txt"), inRootLink);
    const linkInfo = await pcEnv.fileInfo("in-root-link.txt", ctx);
    assert.equal(linkInfo.ok, false);
    assert.equal(linkInfo.error.code, "permission_denied");
    const linkWrite = await pcEnv.writeFile("in-root-link.txt", "no\n", ctx);
    assert.equal(linkWrite.ok, false);
    assert.equal(linkWrite.error.code, "permission_denied");
    await assert.rejects(
      () => session.request("open", { path: inRootLink, noFollow: true }, { timeoutMs: 15_000 }),
      (error) =>
        error instanceof PiEnvError && (error.code === "SYMLINK" || error.code === "ELOOP"),
    );

    const escapeRead = await pcEnv.readTextFile("escape-link/secret.txt", ctx);
    assert.equal(escapeRead.ok, false);
    assert.equal(escapeRead.error.code, "permission_denied");

    const escapeWrite = await pcEnv.writeFile("escape-link/pwn.txt", "no\n", ctx);
    assert.equal(escapeWrite.ok, false);
    assert.equal(escapeWrite.error.code, "permission_denied");
    assert.equal(existsSync(join(outsideDir, "pwn.txt")), false);

    const envRead = await pcEnv.readTextFile(".env", ctx);
    assert.equal(envRead.ok, false);
    assert.equal(envRead.error.code, "permission_denied");

    const envWrite = await pcEnv.writeFile(".env", "SECRET=2\n", ctx);
    assert.equal(envWrite.ok, false);
    assert.equal(envWrite.error.code, "permission_denied");
    assert.equal(readFileSync(join(rootDir, ".env"), "utf8"), "SECRET=1\n");

    let echoOutput = "";
    const echoed = await pcEnv.exec(
      "echo mipi-check",
      {
        onOutput: (text) => {
          echoOutput += text;
        },
      },
      ctx,
    );
    assert.equal(echoed.ok, true, `exec failed: ${echoed.ok ? "" : echoed.error.message}`);
    assert.equal(echoed.value.exitCode, 0);
    assert.match(echoOutput, /mipi-check/);

    // 8. Prove FRAME.cancel itself kills `sleep 60` while keeping the channel WebSocket open.
    const abort = new AbortController();
    const pidReady = deferred();
    let sleepOutput = "";
    const sleepPromise = pcEnv.exec(
      "echo $$; exec sleep 60",
      {
        onOutput: (text) => {
          sleepOutput += text;
          const match = /^(\d+)\s/m.exec(sleepOutput);
          if (match !== null) pidReady.resolve(Number(match[1]));
        },
      },
      { ...ctx, abortSignal: abort.signal },
    );

    const sleepPid = await withTimeout(pidReady.promise, 10_000, "sleep process PID");
    assert.ok(Number.isSafeInteger(sleepPid) && sleepPid > 0, `Invalid PID: ${sleepPid}`);
    assert.equal(isProcessAlive(sleepPid), true, "sleep process should be running before cancel");

    abort.abort();
    const cancelled = await withTimeout(sleepPromise, 10_000, "cancelled exec result");
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, "aborted");

    // Keep the session and channel WebSocket open until ESRCH proves FRAME.cancel killed the child.
    const deadline = Date.now() + CANCEL_POLL_TIMEOUT_MS;
    while (isProcessAlive(sleepPid) && Date.now() < deadline) {
      await sleep(100);
    }
    assert.equal(
      isProcessAlive(sleepPid),
      false,
      `sleep PID ${sleepPid} was still alive ${CANCEL_POLL_TIMEOUT_MS} ms after FRAME.cancel`,
    );
    console.log("hello, browseFolders, file ops/refusals, exec and FRAME.cancel: passed.");

    // 9. A timeout after the shell itself had exited.
    await checkExitedBeforeTimeout(pcEnv);
  });

  // 10. Uninstall: the agent is stopped first, as its service would be, so that its exit isn't taken for a failure.
  shuttingDown = true;
  agentChild.kill();
  await withTimeout(
    new Promise((resolve) => {
      if (agentChild.exitCode !== null || agentChild.signalCode !== null) resolve();
      else agentChild.once("exit", resolve);
    }),
    10_000,
    "the agent's exit",
  );
  const uninstalled = await runCommand(binary, ["uninstall", "--state", stateDir], {
    env: isolatedEnv,
  });
  assert.equal(uninstalled.code, 0, `pi-env uninstall failed:\n${uninstalled.output}`);
  assert.deepEqual(revoked, [refreshToken], "uninstall must revoke its refresh token, once");
  assert.equal(existsSync(join(stateDir, "agent.json")), false);
  console.log("uninstall revoked its grant and removed its state: passed.");

  if (agentLogs.length > 0 && process.env.DEBUG_PI_ENV_SMOKE) {
    console.log(agentLogs);
  }
} catch (error) {
  if (agentLogs.trim().length > 0) {
    console.error(`pi-env agent output:\n${agentLogs}`);
  }
  throw error;
} finally {
  shuttingDown = true;
  if (agentChild !== undefined && agentChild.exitCode === null && agentChild.signalCode === null) {
    agentChild.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => agentChild.once("exit", resolve)),
      sleep(3_000, undefined, { ref: false }),
    ]);
    if (agentChild.exitCode === null) agentChild.kill("SIGKILL");
  }
  if (server !== undefined) {
    server.close();
    server.closeAllConnections();
  }
  rmSync(workDir, { recursive: true, force: true, maxRetries: 10 });
}
