/**
 * One pi-env session over an env channel (MIPI-153): MiPi is the client, the machine's `pi-env agent` runs the
 * session as `pi-env serve` runs one over SSH.
 *
 * MiPi sends the text head `{"type":"pi-env","token":"<hex>"}`; the agent answers with the binary line
 * `PI-ENV <token>\n`; then frames go both ways as binary messages. Each side pings every 5 seconds, and the daemon
 * ends a session (killing what it started) after 30 seconds of silence, so a session lives only as long as the calls
 * that use it and MiPi pings while it is open.
 *
 * pi-ledger L25: the env channel's head and sync (`packages/env/docs/agent.md`, "Env channels", pi-env 1.12.0).
 */
import {
  concat,
  encodeFrame,
  findSync,
  FRAME,
  type FrameJson,
  FrameDecoder,
  FramingError,
} from "./frames.ts";

/** How often MiPi pings an open session. */
export const PING_INTERVAL_MS = 5_000;
/** How long the agent may take to answer the head. */
export const SYNC_TIMEOUT_MS = 15_000;

/** Where a session's bytes go: the channel socket. */
export interface ChannelPort {
  send(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
}

/** A command's own process that ended before the command did: only what it left running still wrote to its output. */
export interface Exited {
  readonly exitCode: number;
  readonly afterMs: number;
}

/** A request the daemon refused: `code` is the contract (`ENOENT`, `timeout`, `spawn_error`, …). */
export class PiEnvError extends Error {
  readonly code: string;
  /** From pi-env 1.12.0, on a command that was cut off after its own process had ended. */
  readonly exited: Exited | undefined;

  constructor(code: string, message: string, exited?: Exited) {
    super(message);
    this.code = code;
    this.exited = exited;
  }
}

/** The highest exit code pi-env sends: Windows' are unsigned 32-bit values, and Unix' are smaller. */
const MAX_EXIT_CODE = 0xffff_ffff;

/** An error's `exitCode` and `exitedAfterMs`, only as a whole and valid pair: a PC on pi-env 1.11.0 sends neither. */
function exitedOf({ exitCode, exitedAfterMs }: FrameJson): Exited | undefined {
  if (!Number.isSafeInteger(exitCode) || !Number.isSafeInteger(exitedAfterMs)) return undefined;
  const [code, afterMs] = [exitCode as number, exitedAfterMs as number];
  return code >= 0 && code <= MAX_EXIT_CODE && afterMs >= 0
    ? { exitCode: code, afterMs }
    : undefined;
}

/** The session ended before the request did: the channel closed, the machine went away, or MiPi stopped it. */
export class SessionLost extends Error {}

export interface Reply {
  readonly json: FrameJson;
  readonly payload: Uint8Array;
}

interface Pending {
  readonly resolve: (reply: Reply) => void;
  readonly reject: (error: Error) => void;
  readonly onEvent: ((event: Reply) => void) | undefined;
  /** Ends its timer and its wait for an abort. */
  readonly release: () => void;
}

type SessionState =
  | { readonly kind: "syncing"; readonly bytes: Uint8Array; readonly done: (error?: Error) => void }
  | { readonly kind: "open" }
  | { readonly kind: "ended"; readonly error: Error };

const randomToken = (): string =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

export class PiEnvSession {
  readonly #port: ChannelPort;
  readonly #token = randomToken();
  readonly #decoder = new FrameDecoder();
  readonly #pending = new Map<number, Pending>();
  #state: SessionState = { kind: "ended", error: new SessionLost("Not started") };
  #nextId = 1;
  #ping: ReturnType<typeof setInterval> | undefined;

  constructor(port: ChannelPort) {
    this.#port = port;
  }

  /** Sends the head and waits for the agent's sync line. */
  start(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => this.#end(new SessionLost("The computer did not answer the session's head")),
        SYNC_TIMEOUT_MS,
      );
      this.#state = {
        kind: "syncing",
        bytes: new Uint8Array(0),
        done: (error) => {
          clearTimeout(timer);
          if (error === undefined) resolve();
          else reject(error);
        },
      };
      this.#port.send(JSON.stringify({ type: "pi-env", token: this.#token }));
    });
  }

  /** A message from the channel. */
  receive(message: string | ArrayBuffer): void {
    const state = this.#state;
    if (state.kind === "ended") return;
    if (typeof message === "string") {
      // The agent sends only binary messages after the head.
      this.#end(new SessionLost("The computer sent text on a session"), 1008);
      return;
    }
    let bytes = new Uint8Array(message);
    if (state.kind === "syncing") {
      const buffered = concat(state.bytes, bytes);
      const after = findSync(buffered, this.#token);
      if (after === -1) {
        // Bounded: the agent's sync is its first message.
        if (buffered.length > 64 * 1024)
          this.#end(new SessionLost("No sync from the computer"), 1008);
        else this.#state = { ...state, bytes: buffered };
        return;
      }
      this.#state = { kind: "open" };
      this.#ping = setInterval(() => this.#send(FRAME.ping, 0, {}), PING_INTERVAL_MS);
      state.done();
      bytes = buffered.subarray(after);
      if (bytes.length === 0) return;
    }
    let frames;
    try {
      frames = this.#decoder.push(bytes);
    } catch (error) {
      if (!(error instanceof FramingError)) throw error;
      this.#end(new SessionLost(`The computer broke the protocol: ${error.message}`), 1002);
      return;
    }
    for (const frame of frames) {
      const pending = this.#pending.get(frame.id);
      switch (frame.type) {
        case FRAME.result:
          this.#settle(frame.id)?.resolve({ json: frame.json, payload: frame.payload });
          break;
        case FRAME.error: {
          const code = typeof frame.json.code === "string" ? frame.json.code : "unknown";
          const text = typeof frame.json.message === "string" ? frame.json.message : code;
          this.#settle(frame.id)?.reject(new PiEnvError(code, text, exitedOf(frame.json)));
          break;
        }
        case FRAME.event:
          pending?.onEvent?.({ json: frame.json, payload: frame.payload });
          break;
        case FRAME.ping:
          break;
        default:
          // A frame type this build doesn't know (a newer daemon): ignored, as the protocol's receiver does.
          break;
      }
    }
  }

  /** The channel closed. */
  ended(code: number, reason: string): void {
    this.#end(
      new SessionLost(`The computer's channel closed (${code}${reason ? ` ${reason}` : ""})`),
    );
  }

  /**
   * Runs one operation. `onEvent` gets its progress (command output); `timeoutMs` cancels it and fails with code
   * `timeout`, and aborting `signal` cancels it and fails with code `aborted`. Only a command and a scan stop on the PC
   * when cancelled; any other operation runs to its end there, so a write is never given a signal.
   */
  request(
    op: string,
    fields: FrameJson,
    options: {
      readonly payload?: Uint8Array;
      readonly onEvent?: (event: Reply) => void;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<Reply> {
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(new PiEnvError("aborted", `${op} was stopped`));
    const state = this.#state;
    if (state.kind === "ended") return Promise.reject(state.error);
    if (state.kind === "syncing")
      return Promise.reject(new SessionLost("The session isn't open yet"));
    const id = this.#nextId++;
    return new Promise<Reply>((resolve, reject) => {
      const cancel = (code: string, message: string) => {
        this.#send(FRAME.cancel, id, {});
        this.#settle(id)?.reject(new PiEnvError(code, message));
      };
      const onAbort = () => cancel("aborted", `${op} was stopped`);
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(() => cancel("timeout", `${op} took too long`), options.timeoutMs);
      const release = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      this.#pending.set(id, { resolve, reject, onEvent: options.onEvent, release });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#send(FRAME.request, id, { ...fields, op }, options.payload);
    });
  }

  /** Ends the session: its calls fail, and the agent kills what it started. */
  close(reason = "Session ended"): void {
    this.#end(new SessionLost(reason), 1000);
  }

  #settle(id: number): Pending | undefined {
    const pending = this.#pending.get(id);
    if (pending === undefined) return undefined;
    this.#pending.delete(id);
    pending.release();
    return pending;
  }

  #send(type: number, id: number, json: FrameJson, payload?: Uint8Array): void {
    if (this.#state.kind !== "open") return;
    try {
      this.#port.send(encodeFrame(type, id, json, payload));
    } catch (error) {
      this.#end(new SessionLost(`Sending to the computer failed: ${String(error)}`));
    }
  }

  #end(error: Error, closeCode?: number): void {
    const state = this.#state;
    if (state.kind === "ended") return;
    this.#state = { kind: "ended", error };
    if (this.#ping !== undefined) clearInterval(this.#ping);
    if (state.kind === "syncing") state.done(error);
    for (const id of this.#pending.keys()) this.#settle(id)?.reject(error);
    if (closeCode !== undefined) {
      try {
        this.#port.close(closeCode, error.message.slice(0, 120));
      } catch {
        // Already closed.
      }
    }
  }
}
