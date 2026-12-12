/**
 * A small Chrome DevTools Protocol client for `MipiSandbox` (MIPI-118): JSON messages over one WebSocket to the
 * browser's endpoint, with flat sessions (`Target.attachToTarget({ flatten: true })`).
 *
 * Only the domains a page can't detect being used are allowed: `Target`, `Page`, `Accessibility`, `DOM` and `Input`.
 * `Runtime` is refused in code, since `Runtime.enable` is the best-known way a page tells it is being driven (console
 * serialization getters), and `Network` and `Emulation` change what a page sees. The check is here, not in a comment,
 * so a later change can't add them by accident.
 *
 * No Pi Durable import, no secret: this runs inside the sandbox's Durable Object.
 */

/** The DevTools domains MiPi may use. */
export const ALLOWED_CDP_DOMAINS: ReadonlySet<string> = new Set([
  "Target",
  "Page",
  "Accessibility",
  "DOM",
  "Input",
]);

/** The one way a CDP call fails: the browser's own message, or a timeout or a closed connection. */
export class CdpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CdpError";
  }
}

/** The socket the client speaks over: a Workers `WebSocket` in the sandbox, a fake in tests. */
export interface CdpSocket {
  send(text: string): void;
  close(): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
}

type Params = Record<string, unknown>;

type Pending = {
  readonly resolve: (result: Params) => void;
  readonly reject: (error: CdpError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

type Waiter = {
  readonly method: string;
  readonly sessionId: string | undefined;
  readonly accept: (params: Params) => boolean;
  readonly resolve: (params: Params | undefined) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

type Listener = {
  readonly method: string;
  readonly listener: (params: Params, sessionId: string | undefined) => void;
};

/** How long one call may take before it fails. */
export const CDP_CALL_TIMEOUT_MS = 15_000;

export class CdpConnection {
  readonly #socket: CdpSocket;
  readonly #pending = new Map<number, Pending>();
  #waiters: Waiter[] = [];
  readonly #listeners: Listener[] = [];
  #next = 1;
  #closed = false;

  constructor(socket: CdpSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => this.#receive(event.data));
    socket.addEventListener("close", () => this.#fail("The browser connection closed."));
    socket.addEventListener("error", () => this.#fail("The browser connection failed."));
  }

  /** Sends `method` and resolves with its result. Refuses a domain outside `ALLOWED_CDP_DOMAINS`. */
  send(
    method: string,
    params: Params = {},
    sessionId?: string,
    timeoutMs: number = CDP_CALL_TIMEOUT_MS,
  ): Promise<Params> {
    const domain = method.split(".")[0] ?? "";
    if (!ALLOWED_CDP_DOMAINS.has(domain)) {
      return Promise.reject(new CdpError(`MiPi doesn't use the ${domain} DevTools domain.`));
    }
    if (this.#closed) return Promise.reject(new CdpError("The browser connection is closed."));
    const id = this.#next++;
    return new Promise<Params>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CdpError(`The browser did not answer ${method} in time.`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#socket.send(
          JSON.stringify(
            sessionId === undefined ? { id, method, params } : { id, method, params, sessionId },
          ),
        );
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new CdpError("The browser connection is closed."));
      }
    });
  }

  /**
   * Waits for the event `method` on `sessionId` that `accept` takes (any, by default), or undefined after `timeoutMs`.
   * Call it before the command that causes the event, so an event that arrives at once isn't missed.
   */
  waitFor(
    method: string,
    sessionId: string | undefined,
    timeoutMs: number,
    accept: (params: Params) => boolean = () => true,
  ): Promise<Params | undefined> {
    if (this.#closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        method,
        sessionId,
        accept,
        resolve,
        timer: setTimeout(() => {
          this.#waiters = this.#waiters.filter((other) => other !== waiter);
          resolve(undefined);
        }, timeoutMs),
      };
      this.#waiters.push(waiter);
    });
  }

  /**
   * Calls `listener` for every event `method`, on any session, until the returned function is called or the connection
   * closes. A caller that listens for one step only (a sign-in's navigation watch) removes it when the step ends.
   */
  on(
    method: string,
    listener: (params: Params, sessionId: string | undefined) => void,
  ): () => void {
    const entry: Listener = { method, listener };
    this.#listeners.push(entry);
    return () => {
      const index = this.#listeners.indexOf(entry);
      if (index !== -1) this.#listeners.splice(index, 1);
    };
  }

  close(): void {
    this.#fail("The browser connection is closed.");
    try {
      this.#socket.close();
    } catch {
      // Already closed.
    }
  }

  #receive(data: unknown): void {
    if (typeof data !== "string") return;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    // The browser's message is a trust boundary: only the fields read here are trusted, and only by type.
    if (typeof message !== "object" || message === null) return;
    const record = message as Record<string, unknown>;
    if (typeof record["id"] === "number") {
      const pending = this.#pending.get(record["id"]);
      if (pending === undefined) return;
      this.#pending.delete(record["id"]);
      clearTimeout(pending.timer);
      const error = record["error"];
      if (typeof error === "object" && error !== null) {
        const text = (error as Record<string, unknown>)["message"];
        pending.reject(
          new CdpError(typeof text === "string" ? text : "The browser refused the call."),
        );
        return;
      }
      const result = record["result"];
      pending.resolve(typeof result === "object" && result !== null ? (result as Params) : {});
      return;
    }
    const method = record["method"];
    if (typeof method !== "string") return;
    const sessionId = typeof record["sessionId"] === "string" ? record["sessionId"] : undefined;
    const raw = record["params"];
    const params: Params = typeof raw === "object" && raw !== null ? (raw as Params) : {};
    // A copy: a listener may remove itself (or another) while the event is handed out.
    for (const { method: wanted, listener } of this.#listeners.slice()) {
      if (wanted === method) listener(params, sessionId);
    }
    const matched = this.#waiters.filter(
      (waiter) =>
        waiter.method === method && waiter.sessionId === sessionId && waiter.accept(params),
    );
    if (matched.length === 0) return;
    this.#waiters = this.#waiters.filter((waiter) => !matched.includes(waiter));
    for (const waiter of matched) {
      clearTimeout(waiter.timer);
      waiter.resolve(params);
    }
  }

  #fail(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CdpError(reason));
    }
    this.#pending.clear();
    for (const waiter of this.#waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(undefined);
    }
    this.#waiters = [];
  }
}
