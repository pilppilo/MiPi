/**
 * MiPi as the relay `pi-env agent` dials out to (MIPI-153). Radius, Pi's hosted relay, sits between a Pi client and
 * a machine; here MiPi is both: it answers the agent's token endpoint and host socket, and when it wants a session it
 * announces a channel on the host socket, takes the channel socket the agent opens back, and runs the session itself.
 *
 * - `POST /v1/oauth/device`: start an owner-approved device pairing.
 * - `POST /v1/oauth/token`: exchange an approved device code, recovery code or refresh token for tokens.
 * - `POST /v1/oauth/revoke`: `pi-env uninstall` (from 1.11.0) signs its machine out, also while computers are paused.
 * - `GET /v1/servers/<serverId>/connect` (`pi-server.host.v5`): the machine's one host socket, kept open while it is
 *   on. Its idle `ping` is answered by the runtime's auto-response, so an idle machine never wakes the agent.
 * - `GET /v1/servers/<serverId>/channels/<connectionId>` (`pi-server.channel.v1`): a channel MiPi announced, one per
 *   session; the session ends with it.
 *
 * Every socket and session lives in this Durable Object's memory while a call runs: an eviction or deploy ends them,
 * and the call fails clearly instead of running again.
 *
 * pi-ledger L25: Radius' host protocol v5 and its OAuth answers, as pi-env 1.11.0 speaks them
 * (`packages/env/daemon/src/agent/relay.rs`, `oauth.rs`, `channel.rs`).
 */
import type {
  GatewayAdminReply,
  GatewayAdminRequest,
  GatewayContext,
  GatewayRuntime,
} from "../../../agent/gateways.ts";
import { haltedSince } from "../../../agent/halts.ts";
import { BACKGROUND_CONTEXT } from "../../../agent/pi/context.ts";
import type { ConversationId } from "../../../agent/pi/durable.ts";
import { matchRoute, SERVER_ID } from "./routes.ts";
import {
  DEVICE_GRANT,
  DEVICE_INTERVAL_SECONDS,
  DEVICE_TTL_SECONDS,
  oauthForm,
  requestedComputer,
  revokedToken,
} from "./device.ts";
import type { AuditEvent, AuditLog, AuditOutcome } from "./audit.ts";
import { PiEnvSession } from "./session.ts";
import { ComputerStore, type SessionGrant } from "./store.ts";
import {
  ACCESS_TTL_SECONDS,
  bearer,
  hashSecret,
  newGrantId,
  newDeviceCode,
  newRefreshToken,
  newUserCode,
  normalizeCode,
  signAccess,
  type TokenKey,
  tokenKey,
  verifyAccess,
} from "./tokens.ts";
import { handleAdmin } from "./admin.ts";

export const HOST_PROTOCOL = "pi-server.host.v5";
export const CHANNEL_PROTOCOL = "pi-server.channel.v1";
/** The host protocol's version field. */
const RELAY_VERSION = 2;
/**
 * The agent's idle ping and the relay's answer, byte for byte: pi-env's serde_json writes keys sorted, so the ping is
 * always this text. The runtime answers it without waking the agent (`setWebSocketAutoResponse`).
 */
export const HOST_PING = '{"type":"ping","version":2}';
export const HOST_PONG = '{"version":2,"type":"pong"}';
/** Who MiPi says the owner is: the agent opens env channels only for this principal. */
export const OWNER_PRINCIPAL = { kind: "user", id: "owner", organization_id: "mipi" } as const;
/** How long a machine may take to open a channel MiPi announced. */
export const CHANNEL_OPEN_TIMEOUT_MS = 15_000;
const MAX_NAME_CHARACTERS = 64;

/** The diagnostic log's source for this extension's events. */
const SOURCE = "ext:computers";
const HOST_TAG = "pc-host";
const CHANNEL_TAG = "pc-channel";
const serverTag = (serverId: string): string => `pc:${serverId}`;
const channelTag = (connectionId: string): string => `ch:${connectionId}`;

/** The machine isn't connected: asleep, off, offline, or not paired. */
export class ComputerOffline extends Error {}

/** What a call on a PC says while the owner has computers paused (the master switch is off). */
export const COMPUTERS_OFF_MESSAGE = "Computers is turned off";

/** The master switch is off: computers are paused, and nothing reaches a PC. */
export class ComputersOff extends Error {
  constructor() {
    super(COMPUTERS_OFF_MESSAGE);
  }
}

export const json = (body: unknown, status: number, extra?: HeadersInit): Response => {
  const headers = new Headers(extra);
  headers.set("Cache-Control", "no-store");
  return Response.json(body, { status, headers });
};
const notFound = (): Response => json({ error: "Not found" }, 404);
/** pi-env reads `error` and `error_description`, as from Radius. */
const oauthError = (error: string, description: string, extra: Record<string, unknown> = {}) =>
  json({ error, error_description: description, ...extra }, 400);
/** What the relay answers a token it refuses: pi-env refreshes, then reports the machine revoked. */
const invalidToken = (): Response => json({ error: { code: "invalid_token" } }, 401);
/**
 * What the relay answers while computers are paused: `409`, never `400` or `401`, which pi-env would take for a removed
 * machine (it reports `revoked`). It retries a refused connect with its backoff, up to every 30 seconds, and each try
 * wakes the agent to answer this: the switch lives in the agent's storage, which the Worker's edge can't read.
 */
const paused = (): Response =>
  json(
    { error: "computers_paused", error_description: "Computers is turned off in MiPi's Settings." },
    409,
  );

/** A machine's name as typed: no control characters, at most 64 characters. */
export function cleanName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // oxlint-disable-next-line no-control-regex -- removing control characters is the point.
  const name = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return name.length === 0 ? undefined : name.slice(0, MAX_NAME_CHARACTERS);
}

/** What a host socket keeps across hibernation: when it connected, and how many pings MiPi answered in code. */
interface HostAttachment {
  readonly connectedAt: number;
  readonly fallbackPings: number;
}

/** A host socket's attachment as stored (an older build stored only `connectedAt`). */
function hostAttachment(socket: WebSocket): HostAttachment {
  const stored: unknown = socket.deserializeAttachment();
  // Stored data read back.
  const record =
    typeof stored === "object" && stored !== null ? (stored as Record<string, unknown>) : {};
  const number = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return { connectedAt: number(record.connectedAt), fallbackPings: number(record.fallbackPings) };
}

/** Whether a machine is connected, since when, and how its idle pings were answered. */
export interface HostStatus {
  readonly connectedAt: number;
  /** When Cloudflare's auto-response last answered its idle ping; undefined if it hasn't on this connection. */
  readonly lastAutoPongAt: number | undefined;
  /** Pings MiPi had to answer in code on this connection (each woke the agent): 0 while the auto-response matches. */
  readonly fallbackPings: number;
}

interface WaitingChannel {
  readonly serverId: string;
  readonly resolve: (socket: WebSocket) => void;
  readonly reject: (error: Error) => void;
}

export class ComputersRuntime implements GatewayRuntime, AuditLog {
  readonly store: ComputerStore;
  readonly #context: GatewayContext;
  #key: Promise<TokenKey> | undefined;
  readonly #waiting = new Map<string, WaitingChannel>();
  readonly #sessions = new Map<string, PiEnvSession>();

  constructor(context: GatewayContext) {
    this.#context = context;
    this.store = new ComputerStore(context.sql);
  }

  /** The lane's key, read once per open. */
  key(): Promise<TokenKey> {
    this.#key ??= tokenKey(this.#context.readEnv);
    return this.#key;
  }

  async fetch(request: Request): Promise<Response> {
    const route = matchRoute(new URL(request.url).pathname);
    if (route === undefined) return notFound();
    const key = await this.key();
    if (key.kind !== "key") return notFound();
    // Before the switch is asked: an uninstall while computers are paused must still sign the machine out.
    if (route.kind === "revoke") {
      return request.method === "POST"
        ? this.#revoke(request)
        : json({ error: "Method not allowed" }, 405, { Allow: "POST" });
    }
    if (!this.store.enabled()) return paused();
    switch (route.kind) {
      case "install":
        return notFound();
      case "device":
        return request.method === "POST"
          ? this.#device(request)
          : json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      case "token":
        return request.method === "POST"
          ? this.#token(request, key.key)
          : json({ error: "Method not allowed" }, 405, { Allow: "POST" });
      case "host":
      case "channel": {
        const refusal = upgradeRefusal(
          request,
          route.kind === "host" ? HOST_PROTOCOL : CHANNEL_PROTOCOL,
        );
        if (refusal !== undefined) return refusal;
        if (!(await this.#authorized(request, key.key, route.serverId))) return invalidToken();
        return route.kind === "host"
          ? this.#host(request, route.serverId)
          : this.#channel(route.serverId, route.connectionId);
      }
      default: {
        const _: never = route;
        return notFound();
      }
    }
  }

  async message(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const [kind, , channel] = this.#context.tags(socket);
    if (kind === HOST_TAG) {
      this.#hostMessage(socket, message);
      return;
    }
    if (kind === CHANNEL_TAG && channel !== undefined) {
      const session = this.#sessions.get(channel.slice("ch:".length));
      if (session === undefined) {
        // A channel whose session this instance never had (it restarted): nothing can use it.
        socket.close(1011, "No session");
        return;
      }
      session.receive(message);
    }
  }

  async closed(socket: WebSocket, code: number, reason: string): Promise<void> {
    const [kind, server, channel] = this.#context.tags(socket);
    if (kind === HOST_TAG && server !== undefined) {
      const serverId = server.slice("pc:".length);
      // A channel announced on this host can't come now.
      for (const [id, waiting] of this.#waiting) {
        if (waiting.serverId !== serverId) continue;
        this.#waiting.delete(id);
        waiting.reject(new ComputerOffline("The computer disconnected"));
      }
      this.#context.diag.emit({
        level: "info",
        source: SOURCE,
        kind: "pc.host_closed",
        outcome: "ok",
        summary: `A computer disconnected (${code})`,
        detail: { computer: serverId, code, reason: reason.slice(0, 120) },
      });
      return;
    }
    if (kind === CHANNEL_TAG && channel !== undefined) {
      this.#sessions.get(channel.slice("ch:".length))?.ended(code, reason);
    }
  }

  admin(request: GatewayAdminRequest): Promise<GatewayAdminReply> {
    return handleAdmin(this, request);
  }

  close(): void {
    this.#closeAll(new ComputerOffline("MiPi is closing"), 1012, "Restarting");
  }

  /** Ends every call in flight with `error` and closes every socket of the gateway with `code`. */
  #closeAll(error: Error, code: number, reason: string): void {
    for (const [id, waiting] of this.#waiting) {
      this.#waiting.delete(id);
      waiting.reject(error);
    }
    for (const session of this.#sessions.values()) session.close(error.message);
    this.#sessions.clear();
    for (const socket of this.#context.sockets()) {
      try {
        socket.close(code, reason);
      } catch {
        // Already closed.
      }
    }
  }

  record(event: AuditEvent): number {
    return this.store.addAudit(event, Date.now());
  }

  settle(id: number, outcome: AuditOutcome): void {
    this.store.settleAudit(id, outcome);
  }

  /** Whether computers are on: the master switch. */
  enabled(): boolean {
    return this.store.enabled();
  }

  /**
   * Turns computers on or pauses them. Pausing closes every socket at once (the PCs retry, and are refused with `409`
   * until computers are on again) and ends calls in flight; the pairings stay, so turning them back on lets each PC
   * reconnect with its own tokens.
   */
  setEnabled(on: boolean): void {
    const was = this.store.enabled();
    this.store.setEnabled(on);
    if (was === on) return;
    if (!on) {
      this.store.clearDevices();
      this.#closeAll(new ComputersOff(), 1001, COMPUTERS_OFF_MESSAGE);
    }
    this.record({
      kind: "switch",
      outcome: "ok",
      summary: on ? "Turned Computers on" : "Turned Computers off: every computer is paused",
    });
    this.#context.diag.emit({
      level: "info",
      source: SOURCE,
      kind: on ? "pc.enabled" : "pc.paused",
      outcome: "ok",
      summary: on ? "Computers were turned on" : "Computers were turned off (paused)",
    });
  }

  /** Whether a machine's host socket is open now, since when, and how its idle pings were answered. */
  online(serverId: string): HostStatus | undefined {
    const host = this.#hostSocket(serverId);
    if (host === undefined) return undefined;
    const { connectedAt, fallbackPings } = hostAttachment(host);
    return { connectedAt, lastAutoPongAt: this.#context.autoResponseAt(host), fallbackPings };
  }

  /** The chats that may change files and run commands on a machine now, and until when. */
  sessionGrants(now: number): Promise<readonly SessionGrant[]> {
    return this.#live(this.store.sessionGrants(now));
  }

  /** Ends every chat's time on a machine at once, and records each that still had any. */
  async endAccess(serverId: string): Promise<void> {
    const held = this.store
      .sessionGrants(Date.now())
      .filter(({ computer }) => computer === serverId);
    const name = this.store.computer(serverId)?.name;
    this.store.endSessionGrants(serverId);
    for (const { conversationId } of await this.#live(held)) {
      this.record({
        kind: "end_access",
        outcome: "ok",
        computer: { id: serverId, name },
        conversationId,
        summary: "Ended the time to change files and run commands",
      });
    }
  }

  /** Those of `held` whose chat is still here and wasn't stopped, archived or reset since. */
  async #live(held: readonly SessionGrant[]): Promise<readonly SessionGrant[]> {
    const { harness } = this.#context;
    const live: SessionGrant[] = [];
    for (const grant of held) {
      const id = grant.conversationId as ConversationId;
      // A backup restored here may not have the chat.
      if ((await harness.conversation(id, BACKGROUND_CONTEXT)) === undefined) continue;
      const halted = await harness.commit(
        (tx) => haltedSince(tx, id, grant.mark),
        BACKGROUND_CONTEXT,
      );
      if (!halted) live.push(grant);
    }
    return live;
  }

  /**
   * Ends a machine's grant and its sockets: it can't connect again until it is paired again. Whether it had one. The
   * callers add to the activity list, since a remove and a pairing again revoke too.
   */
  revoke(serverId: string, reason: string): boolean {
    this.store.clearDevices(serverId);
    const had = this.store.revoke(serverId);
    for (const socket of this.#context.sockets(serverTag(serverId))) {
      try {
        socket.close(1008, reason);
      } catch {
        // Already closed.
      }
    }
    this.#context.diag.emit({
      level: "info",
      source: SOURCE,
      kind: "pc.revoked",
      outcome: "ok",
      summary: `A computer's access was revoked: ${reason}`,
      detail: { computer: serverId },
    });
    return had;
  }

  /**
   * Opens a session on a machine for `work`, and ends it after: the agent kills whatever the session started. Fails
   * with `ComputersOff` while computers are paused and `ComputerOffline` when the machine isn't connected.
   */
  async withSession<T>(serverId: string, work: (session: PiEnvSession) => Promise<T>): Promise<T> {
    if (!this.store.enabled()) throw new ComputersOff();
    const host = this.#hostSocket(serverId);
    if (host === undefined) throw new ComputerOffline("The computer is offline");
    const connectionId = crypto.randomUUID();
    const opened = new Promise<WebSocket>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#waiting.delete(connectionId)) {
          reject(new ComputerOffline("The computer did not open the session's channel in time"));
        }
      }, CHANNEL_OPEN_TIMEOUT_MS);
      this.#waiting.set(connectionId, {
        serverId,
        resolve: (socket) => {
          clearTimeout(timer);
          resolve(socket);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    host.send(
      JSON.stringify({
        version: RELAY_VERSION,
        type: "connection_open",
        connection_id: connectionId,
        kind: "ws",
        principal: OWNER_PRINCIPAL,
      }),
    );
    const socket = await opened;
    const session = new PiEnvSession({
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
    });
    this.#sessions.set(connectionId, session);
    try {
      await session.start();
      return await work(session);
    } finally {
      session.close();
      this.#sessions.delete(connectionId);
      try {
        socket.close(1000, "Done");
      } catch {
        // Already closed.
      }
    }
  }

  #hostSocket(serverId: string): WebSocket | undefined {
    return this.#context
      .sockets(serverTag(serverId))
      .find((socket) => this.#context.tags(socket)[0] === HOST_TAG);
  }

  /** The request's access token is the lane's, unexpired, for this machine, and of its current grant. */
  async #authorized(request: Request, key: CryptoKey, serverId: string): Promise<boolean> {
    const token = bearer(request);
    if (token === undefined) return false;
    const claims = await verifyAccess(key, token);
    if (claims === undefined || claims.serverId !== serverId) return false;
    return this.store.grant(serverId)?.grantId === claims.grantId;
  }

  #host(request: Request, serverId: string): Response {
    const existing = this.#hostSocket(serverId);
    if (existing !== undefined) {
      // pi-env reconnects with `replace=1` (it may be the same machine back from sleep) and without it after another
      // instance replaced it, so the two don't take turns.
      if (new URL(request.url).searchParams.get("replace") !== "1") {
        return json({ error: "Host already connected" }, 409);
      }
      for (const socket of this.#context.sockets(serverTag(serverId))) {
        if (this.#context.tags(socket)[0] !== HOST_TAG) continue;
        try {
          socket.close(1012, "Server host replaced");
        } catch {
          // Already closed.
        }
      }
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.#context.accept(server, [HOST_TAG, serverTag(serverId)]);
    server.serializeAttachment({
      connectedAt: Date.now(),
      fallbackPings: 0,
    } satisfies HostAttachment);
    this.#context.diag.emit({
      level: "info",
      source: SOURCE,
      kind: "pc.host_connected",
      outcome: "ok",
      summary: "A computer connected",
      detail: { computer: serverId, replaced: existing !== undefined },
    });
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": HOST_PROTOCOL },
    });
  }

  #channel(serverId: string, connectionId: string): Response {
    const waiting = this.#waiting.get(connectionId);
    // Only a channel MiPi announced to this machine, once.
    if (waiting === undefined || waiting.serverId !== serverId) return notFound();
    this.#waiting.delete(connectionId);
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.#context.accept(server, [CHANNEL_TAG, serverTag(serverId), channelTag(connectionId)]);
    waiting.resolve(server);
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": CHANNEL_PROTOCOL },
    });
  }

  #hostMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    // Binary frames carry HTTP channel bodies, which MiPi never opens.
    if (typeof message !== "string") return;
    let control: unknown;
    try {
      control = JSON.parse(message);
    } catch {
      return;
    }
    // The machine's JSON: a trust boundary.
    if (typeof control !== "object" || control === null) return;
    const { type, connection_id: id, code } = control as Record<string, unknown>;
    if (type === "ping") {
      // The auto-response answers the exact text; this is a ping written any other way, and it woke the agent. Counted
      // on the socket, so `list` shows when pi-env's ping stops matching (MIPI-153 setup feedback #5).
      const attachment = hostAttachment(socket);
      socket.serializeAttachment({
        ...attachment,
        fallbackPings: attachment.fallbackPings + 1,
      } satisfies HostAttachment);
      socket.send(HOST_PONG);
      return;
    }
    if (type === "connection_close" && typeof id === "string") {
      const reason = `The computer refused the session (${typeof code === "number" ? code : "no code"})`;
      const waiting = this.#waiting.get(id);
      if (waiting !== undefined) {
        this.#waiting.delete(id);
        waiting.reject(new ComputerOffline(reason));
      }
      this.#sessions
        .get(id)
        ?.ended(typeof code === "number" ? code : 1000, "closed by the computer");
    }
  }

  async #token(request: Request, key: CryptoKey): Promise<Response> {
    const form = await oauthForm(request);
    if (form === undefined) return json({ error: "invalid_request" }, 413);
    if (form.get("client_id") !== "pi-env") return oauthError("invalid_client", "Unknown client.");
    const now = Date.now();
    switch (form.get("grant_type")) {
      case DEVICE_GRANT:
        return this.#deviceToken(form, key);
      case "urn:radius:params:oauth:grant-type:enrollment_code":
        return this.#enroll(form, key, now);
      case "refresh_token":
        return this.#refresh(form, key, now);
      default:
        return oauthError("unsupported_grant_type", "Pair with a code from MiPi.");
    }
  }

  async #device(request: Request): Promise<Response> {
    const form = await oauthForm(request);
    if (form === undefined) return json({ error: "invalid_request" }, 413);
    const serverId = requestedComputer(form);
    if (serverId === undefined) return oauthError("invalid_request", "Invalid device request.");
    const deviceCode = newDeviceCode();
    const userCode = newUserCode();
    const [deviceHash, userHash] = await Promise.all([
      hashSecret(deviceCode),
      hashSecret(normalizeCode(userCode)),
    ]);
    if (!this.enabled()) return paused();
    if (!this.store.addDevice(deviceHash, userHash, serverId, Date.now())) {
      return json(
        {
          error: "temporarily_unavailable",
          error_description: "Too many pairing requests. Try again in five minutes.",
        },
        429,
      );
    }
    const verification = new URL("/?settings=computers", request.url);
    const verificationUri = verification.href;
    verification.hash = new URLSearchParams({ user_code: userCode }).toString();
    return json(
      {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: verificationUri,
        verification_uri_complete: verification.href,
        expires_in: DEVICE_TTL_SECONDS,
        interval: DEVICE_INTERVAL_SECONDS,
      },
      200,
    );
  }

  async #deviceToken(form: URLSearchParams, key: CryptoKey): Promise<Response> {
    const code = form.get("device_code") ?? "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) {
      return oauthError("invalid_request", "Invalid device code.");
    }
    const hash = await hashSecret(code);
    const now = Date.now();
    if (!this.enabled()) return paused();
    const state = this.store.devicePoll(hash, now);
    switch (state.kind) {
      case "expired_token":
        return oauthError(state.kind, "The device code is no longer available.");
      case "authorization_pending":
        return oauthError(state.kind, "Approve the request in Settings → Computers.");
      case "slow_down":
        return oauthError(state.kind, "Wait longer before polling again.");
      case "approved": {
        const serverId = state.computer;
        const grantId = newGrantId();
        const refreshToken = newRefreshToken();
        const [refreshHash, accessToken] = await Promise.all([
          hashSecret(refreshToken),
          signAccess(key, {
            serverId,
            grantId,
            expiresAt: Math.floor(now / 1000) + ACCESS_TTL_SECONDS,
          }),
        ]);
        if (!this.enabled()) return paused();
        if (!this.store.takeDevice(hash, Date.now())) {
          return oauthError("expired_token", "The device code is no longer available.");
        }
        const existing = this.store.computer(serverId);
        const name = existing?.name ?? state.name ?? "Computer";
        this.#recordPairing(serverId, name, existing !== undefined, now);
        this.store.putGrant(serverId, grantId, refreshHash, now);
        return json(enrollmentReply(serverId, tokenReply(accessToken, refreshToken)), 200);
      }
      default: {
        const _: never = state;
        return _;
      }
    }
  }

  async #enroll(form: URLSearchParams, key: CryptoKey, now: number): Promise<Response> {
    const serverId = form.get("server_id") ?? "";
    if (!SERVER_ID.test(serverId)) return oauthError("invalid_request", "Bad server_id.");
    const hash = await hashSecret(normalizeCode(form.get("code") ?? ""));
    const code = this.store.code(hash, now);
    if (code === undefined) return oauthError("invalid_grant", "The code is wrong or has expired.");
    // As Radius does: a re-pair code is for one machine; an ordinary code only makes new ones. The code stays usable.
    if (code.computer !== null && code.computer !== serverId) {
      return oauthError("server_id_mismatch", "The code is for another machine.", {
        server_id: code.computer,
      });
    }
    if (code.computer === null && this.store.computer(serverId) !== undefined) {
      return oauthError("server_id_claimed", "This machine is paired already.");
    }
    this.store.takeCode(hash);
    const existing = this.store.computer(serverId);
    // A PC MiPi knows keeps the name it has here: pi-env sends its own, which may be older or the host's.
    const name = code.name ?? existing?.name ?? cleanName(form.get("name")) ?? "Computer";
    this.#recordPairing(serverId, name, existing !== undefined, now);
    const reply = await this.#issue(serverId, key, now);
    return json(enrollmentReply(serverId, reply), 200);
  }

  #recordPairing(serverId: string, name: string, again: boolean, now: number): void {
    this.store.putComputer(serverId, name, now);
    // A re-pair replaces the grant and invalidates outstanding requests for this ID.
    if (again) this.revoke(serverId, "Paired again");
    else this.store.clearDevices(serverId);
    this.record({
      kind: "pair",
      outcome: "ok",
      computer: { id: serverId, name },
      summary: again ? "Paired again, with the folders it had" : "Paired",
    });
    this.#context.diag.emit({
      level: "info",
      source: SOURCE,
      kind: "pc.paired",
      outcome: "ok",
      summary: `Paired a computer: ${name}`,
      detail: { computer: serverId, again },
    });
  }

  async #refresh(form: URLSearchParams, key: CryptoKey, now: number): Promise<Response> {
    const used = await hashSecret(form.get("refresh_token") ?? "");
    const grant = this.store.grantByRefresh(used, now);
    if (grant === undefined || this.store.computer(grant.computer) === undefined) {
      return oauthError("invalid_grant", "Refresh token is not valid.");
    }
    const refreshToken = newRefreshToken();
    this.store.rotateRefresh(grant.computer, used, await hashSecret(refreshToken), now);
    const accessToken = await signAccess(key, {
      serverId: grant.computer,
      grantId: grant.grantId,
      expiresAt: Math.floor(now / 1000) + ACCESS_TTL_SECONDS,
    });
    return json(tokenReply(accessToken, refreshToken), 200);
  }

  /**
   * A machine signs itself out (RFC 7009). `200` also for a token that is nobody's: there is nothing left to revoke, and
   * pi-env removes nothing from the PC until it hears `200`. The machine's record stays until the owner removes it.
   */
  async #revoke(request: Request): Promise<Response> {
    const form = await oauthForm(request);
    if (form === undefined) return json({ error: "invalid_request" }, 413);
    const token = revokedToken(form);
    if (token === undefined) return oauthError("invalid_request", "Invalid revocation request.");
    const computer = this.store.computerByAnyRefresh(await hashSecret(token));
    if (computer !== undefined) {
      this.revoke(computer, "pi-env was uninstalled on it");
      this.record({
        kind: "revoke",
        outcome: "ok",
        computer: { id: computer, name: this.store.computer(computer)?.name },
        summary: "Signed itself out: pi-env was uninstalled on it",
      });
    }
    return json({}, 200);
  }

  /** A new grant for a machine, with its first tokens. */
  async #issue(serverId: string, key: CryptoKey, now: number) {
    const grantId = newGrantId();
    const refreshToken = newRefreshToken();
    this.store.putGrant(serverId, grantId, await hashSecret(refreshToken), now);
    const accessToken = await signAccess(key, {
      serverId,
      grantId,
      expiresAt: Math.floor(now / 1000) + ACCESS_TTL_SECONDS,
    });
    return tokenReply(accessToken, refreshToken);
  }
}

const tokenReply = (accessToken: string, refreshToken: string) => ({
  access_token: accessToken,
  refresh_token: refreshToken,
  token_type: "Bearer",
  expires_in: ACCESS_TTL_SECONDS,
  scope: "host offline_access",
});

const enrollmentReply = (serverId: string, reply: ReturnType<typeof tokenReply>) => ({
  ...reply,
  server_id: serverId,
  organization_id: OWNER_PRINCIPAL.organization_id,
  principal_id: OWNER_PRINCIPAL.id,
});

/** Why a request is no WebSocket upgrade for `protocol`, or undefined when it is one. */
export function upgradeRefusal(request: Request, protocol: string): Response | undefined {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
  }
  const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
    .split(",")
    .map((value) => value.trim());
  if (!offered.includes(protocol)) return json({ error: `${protocol} required` }, 400);
  return undefined;
}
