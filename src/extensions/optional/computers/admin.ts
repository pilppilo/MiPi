/**
 * Setup of the owner's computers (MIPI-153): the same calls behind Settings → Computers (`/api/computers/…`, the
 * owner's sign-in, `settings-routes.ts` in this folder) and the headless admin API with the deploy service token
 * (`/api/admin/gateways/computers/…`, `scripts/computers.ts`).
 *
 *   GET  /computers                       → { enabled, computers: [{ id, name, roots, paired, online, connectedAt,
 *                                             lastAutoPongAt, fallbackPings }] }: the last three while online
 *   POST /switch  { enabled }             → the list: turns computers on, or pauses them (off keeps the pairings)
 *   POST /pair    { name?, computer? }    → { code, expiresAt, gateway, piEnvVersion }: a one-time code for `pi-env install`
 *   POST /check   { computer }            → { hello, exec, milliseconds }: a session with `hello` and one `exec`
 *   POST /folders { computer, path? }     → { path, folders: [{ name, link? }], truncated }: folder names in one folder,
 *                                           the home folder by default (names only, `files.ts`), to pick roots from
 *
 * While computers are paused, `pair`, `check` and `folders` answer `409`; the list, roots, revoke and remove still work.
 *   POST /roots   { computer, roots }     → the record: the project folders MiPi may use there (from Milestone 3)
 *   POST /revoke  { computer }            → its tokens stop working at once; it must be paired again
 *   POST /remove  { computer }            → revoked and forgotten
 */
import type { GatewayAdminReply, GatewayAdminRequest } from "../../../agent/gateways.ts";
import {
  cleanName,
  ComputerOffline,
  COMPUTERS_OFF_MESSAGE,
  ComputersOff,
  type ComputersRuntime,
} from "./relay.ts";
import { SERVER_ID } from "./routes.ts";
import { browseFolders, hello, ReadRefused } from "./files.ts";
import { PiEnvError, SessionLost } from "./session.ts";
import { hashSecret, newPairingCode, normalizeCode, TOKEN_KEY_BINDING } from "./tokens.ts";

/** The pi-env version MiPi's relay is written against (ledger L25); `check` reports a machine on another one. */
export const PI_ENV_VERSION = "1.10.0";
/** The command `check` runs: through bash, or Git Bash on Windows, as every string command does. */
export const CHECK_COMMAND = "echo mipi-check";
const CHECK_TIMEOUT_MS = 15_000;
const MAX_ROOTS = 16;
const MAX_ROOT_CHARACTERS = 1024;
const MAX_CHECK_OUTPUT_CHARACTERS = 4096;

const reply = (status: number, body: unknown): GatewayAdminReply => ({ status, body });
const refuse = (status: number, error: string): GatewayAdminReply => reply(status, { error });

/** The admin body's field, as a string: the service token's JSON is a trust boundary too. */
const field = (body: unknown, name: string): unknown =>
  typeof body === "object" && body !== null && name in body
    ? (body as Record<string, unknown>)[name]
    : undefined;

export async function handleAdmin(
  runtime: ComputersRuntime,
  request: GatewayAdminRequest,
): Promise<GatewayAdminReply> {
  const key = await runtime.key();
  if (key.kind === "invalid") return refuse(409, `${key.reason}: the relay is off`);
  if (key.kind === "off") {
    return refuse(
      409,
      `The relay is off: computers need ${TOKEN_KEY_BINDING} set on this lane (docs/computers.md)`,
    );
  }
  const route = `${request.method} ${request.subpath}`;
  if (route === "GET /computers") return list(runtime);
  if (request.method !== "POST") return refuse(404, "Not found");
  const computer = field(request.body, "computer");
  switch (request.subpath) {
    case "/switch": {
      const enabled = field(request.body, "enabled");
      if (typeof enabled !== "boolean") return refuse(400, "enabled must be true or false");
      runtime.setEnabled(enabled);
      return list(runtime);
    }
    case "/pair":
      if (!runtime.enabled()) return refuse(409, `${COMPUTERS_OFF_MESSAGE}: turn it on first`);
      return pair(runtime, request);
    case "/check":
    case "/folders":
    case "/roots":
    case "/revoke":
    case "/remove": {
      if (typeof computer !== "string" || !SERVER_ID.test(computer)) {
        return refuse(400, "computer must be a computer's id (GET /computers lists them)");
      }
      if (runtime.store.computer(computer) === undefined) return refuse(404, "No such computer");
      if (request.subpath === "/check") {
        if (!runtime.enabled()) return refuse(409, `${COMPUTERS_OFF_MESSAGE}: turn it on first`);
        return check(runtime, computer);
      }
      if (request.subpath === "/folders") {
        if (!runtime.enabled()) return refuse(409, `${COMPUTERS_OFF_MESSAGE}: turn it on first`);
        const path = field(request.body, "path");
        if (path !== undefined && typeof path !== "string")
          return refuse(400, "path must be a text");
        return folders(runtime, computer, path);
      }
      if (request.subpath === "/roots")
        return roots(runtime, computer, field(request.body, "roots"));
      if (request.subpath === "/revoke") {
        runtime.revoke(computer, "Revoked by the owner");
        return list(runtime);
      }
      runtime.revoke(computer, "Removed by the owner");
      runtime.store.removeComputer(computer);
      return list(runtime);
    }
  }
  return refuse(404, "Not found");
}

function list(runtime: ComputersRuntime): GatewayAdminReply {
  return reply(200, {
    enabled: runtime.enabled(),
    computers: runtime.store.computers().map((record) => {
      const online = runtime.online(record.id);
      return {
        id: record.id,
        name: record.name,
        roots: record.roots,
        paired: runtime.store.grant(record.id) !== undefined,
        online: online !== undefined,
        ...(online === undefined
          ? {}
          : {
              connectedAt: new Date(online.connectedAt).toISOString(),
              // The idle ping: Cloudflare's last auto-answer, and the pings that woke the agent instead.
              lastAutoPongAt:
                online.lastAutoPongAt === undefined
                  ? null
                  : new Date(online.lastAutoPongAt).toISOString(),
              fallbackPings: online.fallbackPings,
            }),
      };
    }),
  });
}

async function pair(
  runtime: ComputersRuntime,
  request: GatewayAdminRequest,
): Promise<GatewayAdminReply> {
  const rawName = field(request.body, "name");
  const computer = field(request.body, "computer");
  const name = rawName === undefined ? null : (cleanName(rawName) ?? null);
  if (rawName !== undefined && name === null) return refuse(400, "name must be a short text");
  if (computer !== undefined) {
    if (typeof computer !== "string" || !SERVER_ID.test(computer)) {
      return refuse(400, "computer must be a computer's id");
    }
    if (runtime.store.computer(computer) === undefined) return refuse(404, "No such computer");
  }
  const code = newPairingCode();
  const expiresAt = runtime.store.addCode(
    await hashSecret(normalizeCode(code)),
    name,
    typeof computer === "string" ? computer : null,
    Date.now(),
  );
  return reply(200, {
    code,
    expiresAt: new Date(expiresAt).toISOString(),
    gateway: request.origin,
    piEnvVersion: PI_ENV_VERSION,
  });
}

async function check(runtime: ComputersRuntime, computer: string): Promise<GatewayAdminReply> {
  const started = Date.now();
  try {
    return reply(
      200,
      await runtime.withSession(computer, async (session) => {
        const { json: hello } = await session.request(
          "hello",
          { protocol: 1 },
          { timeoutMs: CHECK_TIMEOUT_MS },
        );
        const home = typeof hello.home === "string" ? hello.home : undefined;
        let exec: Record<string, unknown>;
        if (home === undefined) {
          exec = { error: "unknown", message: "The computer named no home folder to run in" };
        } else {
          let output = "";
          try {
            const { json } = await session.request(
              "exec",
              {
                command: CHECK_COMMAND,
                cwd: home,
                env: {},
                inheritEnv: true,
                timeoutMs: CHECK_TIMEOUT_MS,
              },
              {
                timeoutMs: CHECK_TIMEOUT_MS + 5_000,
                onEvent: ({ json: event, payload }) => {
                  if (event.kind === "output" && output.length < MAX_CHECK_OUTPUT_CHARACTERS) {
                    output += new TextDecoder().decode(payload);
                  }
                },
              },
            );
            exec = {
              exitCode: json.exitCode,
              output: output.slice(0, MAX_CHECK_OUTPUT_CHARACTERS),
            };
          } catch (error) {
            if (!(error instanceof PiEnvError)) throw error;
            exec = { error: error.code, message: error.message };
          }
        }
        return {
          hello: {
            version: hello.version,
            expectedVersion: PI_ENV_VERSION,
            protocol: hello.protocol,
            os: hello.os,
            arch: hello.arch,
            home: hello.home,
            features: hello.features,
          },
          exec,
          milliseconds: Date.now() - started,
        };
      }),
    );
  } catch (error) {
    if (
      error instanceof ComputerOffline ||
      error instanceof ComputersOff ||
      error instanceof SessionLost
    ) {
      return refuse(409, error.message);
    }
    if (error instanceof PiEnvError)
      return refuse(502, `The computer refused hello: ${error.code}`);
    throw error;
  }
}

async function folders(
  runtime: ComputersRuntime,
  computer: string,
  path: string | undefined,
): Promise<GatewayAdminReply> {
  try {
    return reply(
      200,
      await runtime.withSession(computer, async (session) =>
        browseFolders(session, await hello(session), path),
      ),
    );
  } catch (error) {
    if (error instanceof ReadRefused) return refuse(400, error.message);
    if (
      error instanceof ComputerOffline ||
      error instanceof ComputersOff ||
      error instanceof SessionLost
    ) {
      return refuse(409, error.message);
    }
    if (error instanceof PiEnvError) {
      return refuse(
        error.code === "ENOENT" || error.code === "ENOTDIR" ? 404 : 502,
        `The computer refused it: ${error.code}`,
      );
    }
    throw error;
  }
}

/**
 * An allowed root: an absolute folder, POSIX (`/home/me/src/MiPi`) or Windows (`C:\Users\me\src\MiPi`), never a
 * drive's or the file system's root, a home folder or a path with `..`. Milestone 3 resolves each on the machine
 * (symlinks, junctions) and refuses one that is the machine's home there too.
 */
export function rootProblem(root: string): string | undefined {
  if (root.length === 0 || root.length > MAX_ROOT_CHARACTERS) return "is empty or too long";
  // oxlint-disable-next-line no-control-regex -- refusing control characters is the point.
  if (/[\u0000-\u001f\u007f]/.test(root)) return "has control characters";
  const windows = /^[A-Za-z]:[\\/]/.test(root);
  if (!windows && !root.startsWith("/")) return "is not an absolute path";
  const parts = root
    .slice(windows ? 3 : 1)
    .split(/[\\/]+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) return "is a whole drive or file system";
  if (parts.some((part) => part === ".." || part === ".")) return "has . or .. in it";
  const [first] = parts.map((part) => part.toLowerCase());
  const home =
    (parts.length === 1 && (first === "root" || first === "home" || first === "users")) ||
    (parts.length === 2 && (first === "home" || first === "users"));
  if (home) return "is a home folder (or the folder of every home)";
  return undefined;
}

function roots(runtime: ComputersRuntime, computer: string, value: unknown): GatewayAdminReply {
  if (!Array.isArray(value) || value.length > MAX_ROOTS) {
    return refuse(400, `roots must be a list of at most ${MAX_ROOTS} folders`);
  }
  const list: string[] = [];
  for (const root of value) {
    if (typeof root !== "string") return refuse(400, "Each root must be a text");
    const problem = rootProblem(root);
    if (problem !== undefined) return refuse(400, `The root ${JSON.stringify(root)} ${problem}`);
    if (!list.includes(root)) list.push(root);
  }
  runtime.store.setRoots(computer, list);
  return reply(200, runtime.store.computer(computer));
}
