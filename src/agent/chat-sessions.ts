/**
 * Which sign-in session a chat's socket belongs to, and what that allows (MDIST-8). Sign-in lives in an object of its
 * own, so the agent asks it: with every command a chat sends, and before updates go out to it.
 *
 * Closing a socket only asks the client to go. One that ignores it, or that the close never reaches, keeps its side
 * open: its commands still arrive, and updates would still reach it. So nothing here depends on a close having worked.
 *
 * A socket without a session (the unlock token, Cloudflare Access) is never asked about.
 */

/** Names the session of a chat being opened. The Worker alone sets it, over whatever the client sent. */
export const SESSION_HEADER = "x-mipi-session";
/** The close code of a chat whose session ended: the client shows sign-in and doesn't reconnect. */
export const SIGNED_OUT = 4401;
/** How long one answer counts for updates. Asking for each would use up the Free plan's calls in a long answer. */
export const CONFIRMED_MS = 1_000;
/** Sign-in that takes longer than this counts as one that can't confirm. */
const ANSWER_MS = 5_000;
const TAG_PREFIX = "session:";
const SESSION_PATTERN = /^[\w-]{1,128}$/;

export const isSessionId = (value: string): boolean => SESSION_PATTERN.test(value);
/** The tag of a session's sockets. It outlasts hibernation. */
export const sessionTag = (session: string): string => TAG_PREFIX + session;
export const sessionOf = (tags: readonly string[]): string | undefined =>
  tags.find((tag) => tag.startsWith(TAG_PREFIX))?.slice(TAG_PREFIX.length);

/** `ended`: it no longer counts. `unknown`: sign-in couldn't say, so nothing is let through. */
export type SessionVerdict = "live" | "ended" | "unknown";

type Held = { readonly at: number; readonly send: () => void };

export class ChatSessions {
  readonly #live: (session: string) => Promise<boolean>;
  readonly #stop: (session: string, verdict: "ended" | "unknown") => void;
  readonly #answerMs: number;
  /** When the last question that was answered with yes was asked. In memory: a restart asks again. */
  readonly #confirmed = new Map<string, number>();
  /** Questions under way. One whose session ends meanwhile is answered with no, whatever comes back. */
  readonly #asking = new Map<string, Set<{ ended: boolean }>>();
  /** Updates waiting for an answer, in order. Present while a question for them is open. */
  readonly #held = new Map<string, Held[]>();

  /**
   * `live` asks sign-in. `stop` closes every chat of a session for good, and is called whenever the answer isn't yes.
   */
  constructor(
    live: (session: string) => Promise<boolean>,
    stop: (session: string, verdict: "ended" | "unknown") => void,
    { answerMs = ANSWER_MS }: { readonly answerMs?: number } = {},
  ) {
    this.#live = live;
    this.#stop = stop;
    this.#answerMs = answerMs;
  }

  /** Asks now, whatever was answered before: for a command. */
  async check(session: string): Promise<SessionVerdict> {
    // The time of asking, not of the answer: the session may end while the answer is on its way.
    const asked = Date.now();
    const question = { ended: false };
    const questions = this.#asking.get(session) ?? new Set();
    this.#asking.set(session, questions.add(question));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Sign-in didn't answer")), this.#answerMs);
    });
    let verdict: SessionVerdict;
    try {
      verdict = (await Promise.race([this.#live(session), late])) ? "live" : "ended";
    } catch {
      verdict = "unknown";
    } finally {
      clearTimeout(timer);
      questions.delete(question);
      if (questions.size === 0 && this.#asking.get(session) === questions) {
        this.#asking.delete(session);
      }
    }
    // Whoever ended it has closed its chats.
    if (question.ended) return "ended";
    if (verdict === "live") {
      this.#confirmed.set(session, Math.max(asked, this.#confirmed.get(session) ?? 0));
    } else {
      this.forget(session);
      this.#stop(session, verdict);
    }
    return verdict;
  }

  /**
   * Sends an update now if the session was confirmed within the last second. Otherwise it waits, behind those already
   * waiting, for one question they share. Returns that work while there is any, so the object stays awake for it.
   */
  deliver(session: string, send: () => void): Promise<void> | undefined {
    const now = Date.now();
    const waiting = this.#held.get(session);
    if (waiting !== undefined) {
      waiting.push({ at: now, send });
      return undefined;
    }
    if (now - (this.#confirmed.get(session) ?? -Infinity) < CONFIRMED_MS) {
      send();
      return undefined;
    }
    const held: Held[] = [{ at: now, send }];
    this.#held.set(session, held);
    return this.#release(session, held);
  }

  async #release(session: string, held: Held[]): Promise<void> {
    while (held.length > 0) {
      const asked = Date.now();
      const verdict = await this.check(session);
      // `forget` has dropped them, also when the session ended meanwhile.
      if (verdict !== "live" || this.#held.get(session) !== held) return;
      // An answer that took long covers only what was made within a second of the question. The rest asks again.
      const later = held.findIndex(({ at }) => at - asked >= CONFIRMED_MS);
      for (const each of held.splice(0, later === -1 ? held.length : later)) each.send();
    }
    this.#held.delete(session);
  }

  /** The session ended: what waits for it is dropped, and an earlier yes counts no more. */
  forget(session: string): void {
    for (const question of this.#asking.get(session) ?? []) question.ended = true;
    this.#confirmed.delete(session);
    this.#held.delete(session);
  }
}
