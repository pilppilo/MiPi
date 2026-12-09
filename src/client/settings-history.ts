/**
 * Taking Settings' history entries off before going on (MIPI-130 review). `history.go(-n)` is asynchronous: an entry
 * pushed before its `popstate` arrives is the one it takes off. So whatever comes next (a section's own entry, the
 * conversation picked in the sidebar, the space switched to) waits for that `popstate`, and the other `popstate`
 * listeners stand aside meanwhile: it isn't a Back the owner pressed.
 *
 * The browser's history is passed in, so a test can drive it without a DOM.
 */

/** What this needs of `window`: going back, and hearing where it landed. */
export interface HistoryLike {
  go(delta: number): void;
  addEventListener(type: "popstate", listener: () => void): void;
  removeEventListener(type: "popstate", listener: () => void): void;
}

/** A one-shot timer, passed in so a test can fire it. */
export interface TimerLike {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/**
 * How long to wait for the `popstate` of a `history.go`. One that never comes (a step past the first entry, which the
 * browser ignores) would otherwise leave every later unwind queued for good (MIPI-130 review): this long, and the
 * unwind counts as done.
 */
export const UNWIND_TIMEOUT_MS = 1000;

/**
 * The entries to push back, deepest last, when a Back that landed on Settings' entry `depth` is refused (a page above
 * it holds changes) while `levels` pages are open. A long-press Back can skip several: each comes back, so an entry's
 * depth stays its distance from Settings' first one, which closing Settings and picking a section count on.
 */
export const skippedEntries = (depth: number, levels: number): number[] =>
  Array.from({ length: Math.max(0, levels - depth) }, (_, index) => depth + 1 + index);

export class HistoryUnwinder {
  readonly #history: HistoryLike;
  readonly #timer: TimerLike;
  /** What runs once the `popstate` arrives; undefined while nothing is being taken off. */
  #queued: (() => void)[] | undefined;

  constructor(history: HistoryLike, timer: TimerLike) {
    this.#history = history;
    this.#timer = timer;
  }

  /** Read through a call, since a run in the loop below can start a new unwind. */
  #pending(): (() => void)[] | undefined {
    return this.#queued;
  }

  /** Whether entries are being taken off: a `popstate` now is this one's, not the owner's. */
  get unwinding(): boolean {
    return this.#queued !== undefined;
  }

  /** Runs `then` now, or once the entries being taken off are gone. */
  after(then: () => void): void {
    if (this.#queued === undefined) then();
    else this.#queued.push(then);
  }

  /**
   * Takes `steps` entries off, then runs `then`. While another unwind is under way, this one waits for it, and works
   * out its steps only then (`steps` may be a function of where history stands).
   */
  back(steps: number | (() => number), then: () => void = () => undefined): void {
    if (this.#queued !== undefined) {
      this.#queued.push(() => this.back(steps, then));
      return;
    }
    const count = typeof steps === "number" ? steps : steps();
    if (count <= 0) {
      then();
      return;
    }
    this.#queued = [then];
    let done = false;
    const landed = (): void => {
      if (done) return;
      done = true;
      this.#timer.clear(timeout);
      this.#history.removeEventListener("popstate", landed);
      const queued = this.#queued ?? [];
      this.#queued = undefined;
      for (let index = 0; index < queued.length; index++) {
        // One of them started taking entries off again: the rest wait for that too.
        const started = this.#pending();
        if (started !== undefined) {
          started.push(...queued.slice(index));
          return;
        }
        queued[index]!();
      }
    };
    this.#history.addEventListener("popstate", landed);
    // The safety net: no `popstate` in time, and what waits runs anyway rather than never.
    const timeout = this.#timer.set(landed, UNWIND_TIMEOUT_MS);
    this.#history.go(-count);
  }
}

/** The page's one unwinder. Settings and the chat screen share it, so each sees the other's unwinding. */
export const settingsHistory: HistoryUnwinder = new HistoryUnwinder(
  typeof window === "undefined"
    ? {
        go: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }
    : {
        go: (delta) => window.history.go(delta),
        addEventListener: (type, listener) => window.addEventListener(type, listener),
        removeEventListener: (type, listener) => window.removeEventListener(type, listener),
      },
  {
    set: (run, ms) => setTimeout(run, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
);
