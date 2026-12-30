/**
 * Delivery (COD-209, COD-210): where a message for the owner goes, and how it gets there, with no door named in core.
 *
 * - **Destinations** are opaque to core. A door gives meaning to its `kind` (Telegram: `{ kind: "telegram", chatId }`;
 *   the web: `{ kind: "web", conversationId }`); core only stores and passes them on. The stored shape is the
 *   reminders' destination as 0.1.0-beta.1 wrote it, so existing data reads unchanged.
 * - **Adapters.** A door registers one per kind (`DeliveryAdapter`). It says whether its destinations can take a
 *   message nobody is waiting for (`canPush`: Telegram yes; the web no, its answers stay in the transcript), and
 *   enqueues messages in the door's own outbox.
 * - **Inside the commit.** `send` and `tellOwner` enqueue in the caller's transaction, never out of band, so a state
 *   change and its notice are stored together: a crash between them drops neither and repeats neither. A message id
 *   enqueued twice is enqueued once.
 * - **Delivered.** A door reports a confirmed proactive send back to core with `onDelivered` (`proactive.ts`).
 * - **Notifications** (MIPI-134). A door that only alerts the owner (Web Push) implements `notify`: it gets a redacted
 *   `PushSummary`, never a message's text, and is never a place a message is sent. `tellOwner` notifies alongside the
 *   doors it sends to, when the notice carries a summary.
 */
import type { StartedBy } from "./bot-hops.ts";
import type { PrivateOriginEntry } from "./egress-lock.ts";
import type { Tx } from "./pi/durable.ts";
import type { CarriedChange } from "./run-changes.ts";

export type DeliveryDestination = {
  readonly kind: string;
  readonly [field: string]: string | number;
};

/** One message for a destination. */
export type DeliveryMessage = {
  /** Stable: enqueueing the same id twice is a no-op (`answer:<entry>:<key>`, `cap:<day>`, …). */
  readonly id: string;
  readonly text: string;
  /** A proactive answer's source (a reminder's id): once confirmed, it joins the recent sends. Never on notices. */
  readonly proactive?: { readonly sourceId: string };
  /** Highest hop of the turn that answered, for bot follow-ups. */
  readonly botHop?: number;
  /** Who started the work the bot's answer, or a notice about it, is for (MIPI-246). Absent: nobody the owner's. */
  readonly startedBy?: StartedBy;
  /** What the answering bot changed for a reminder (MIPI-246), for the asking bot's chat to tell the owner. */
  readonly changes?: readonly CarriedChange[];
  readonly ownerReply?: DeliveryDestination;
  /**
   * A bot's answer to another bot (MIPI-119): the replying bot's chat could still see untrusted content, and the hosts
   * it holds private data from. Both go on with the answer, so the receiving bot treats it as it would the content.
   */
  readonly tainted?: true;
  readonly privateOrigins?: readonly string[];
  /** The same hosts with where each came from (MIPI-154), so shareable data stays shareable. */
  readonly privateOriginSources?: readonly PrivateOriginEntry[];
  /** The addresses in the answer that the replying bot's chat had seen, as hashes (MIPI-202, `seen-addresses.ts`). */
  readonly seenAddresses?: readonly string[];
  /**
   * A worker's answer to the parent that assigned it (MIPI-157): who answered, which assignment, and the epoch it was
   * admitted under, so a Stop or Redirect after it still drops the answer before the parent sees it.
   */
  readonly botAssignment?: {
    readonly from: number;
    readonly assignmentId?: string;
    readonly epoch: number;
    /** Other assignments of the parent this one message answers too: the worker answered them in one run. */
    readonly alsoAnswers?: readonly string[];
  };
};

/**
 * What a notification may say about an event (MIPI-134): its kind and conversation, never its words. A notice's label
 * is a fixed, non-secret phrase such as "Daily spend cap reached".
 */
export type PushSummary =
  | { readonly kind: "reminder"; readonly conversationId: number }
  | { readonly kind: "activity"; readonly conversationId: number }
  | { readonly kind: "approval"; readonly conversationId: number }
  | { readonly kind: "notice"; readonly label: string; readonly conversationId?: number };

type AdapterBase = {
  readonly kind: string;
  /** The destination's part of a message id, unique within its kind (Telegram: the chat id). */
  key(destination: DeliveryDestination): string;
  /** How the destination reads to the owner, e.g. "this Telegram chat". */
  describe(destination: DeliveryDestination): string;
  /**
   * Alerts the owner, in the caller's transaction, with a redacted summary (MIPI-134). Returns whether anything was
   * enqueued (a device to alert). An id enqueued twice is enqueued once.
   */
  notify?(tx: Tx, id: string, summary: PushSummary, now: number): Promise<boolean>;
};

/** A door's delivery for one destination kind. */
export type DeliveryAdapter =
  | (AdapterBase & {
      readonly canPush: true;
      /** Enqueues `message` in the caller's transaction. */
      send(
        tx: Tx,
        destination: DeliveryDestination,
        message: DeliveryMessage,
        now: number,
      ): Promise<void>;
      /** Where the owner can be told something when nothing names a place (Telegram: the chat that wrote last). */
      ownerDestination?(tx: Tx): Promise<DeliveryDestination | undefined>;
    })
  | (AdapterBase & { readonly canPush: false });

/** The registered adapters of one agent. */
export class Delivery {
  readonly #adapters: ReadonlyMap<string, DeliveryAdapter>;
  readonly #transcript: (conversationId: number) => DeliveryDestination;

  /**
   * `transcript` is the destination of a conversation's own transcript, where a reply goes when no door names a place
   * (the web door's). A kind registered twice is a wiring mistake and throws.
   */
  constructor(
    adapters: readonly DeliveryAdapter[],
    transcript?: (conversationId: number) => DeliveryDestination,
  ) {
    const byKind = new Map<string, DeliveryAdapter>();
    for (const adapter of adapters) {
      if (byKind.has(adapter.kind)) {
        throw new Error(`Delivery kind "${adapter.kind}" is registered twice`);
      }
      byKind.set(adapter.kind, adapter);
    }
    if (transcript === undefined) {
      byKind.set("transcript", {
        kind: "transcript",
        canPush: false,
        key: ({ conversationId }) => String(conversationId),
        describe: () => "this conversation",
      });
    }
    this.#adapters = byKind;
    this.#transcript = transcript ?? ((conversationId) => ({ kind: "transcript", conversationId }));
  }

  /** The registered kinds, in registration order. */
  kinds(): readonly string[] {
    return [...this.#adapters.keys()];
  }

  /** Whether `destination` takes a message nobody is waiting for. An unknown kind can't. */
  canPush(destination: DeliveryDestination): boolean {
    return this.#adapters.get(destination.kind)?.canPush === true;
  }

  /** The destination's part of a message id; its kind and key, for telling two destinations apart. */
  key(destination: DeliveryDestination): string {
    const adapter = this.#adapters.get(destination.kind);
    return adapter === undefined ? JSON.stringify(destination) : adapter.key(destination);
  }

  /** Kind and key together: equal exactly for the same destination. */
  identity(destination: DeliveryDestination): string {
    return `${destination.kind}:${this.key(destination)}`;
  }

  /** How the destination reads to the owner. */
  describe(destination: DeliveryDestination): string {
    return this.#adapters.get(destination.kind)?.describe(destination) ?? "this conversation";
  }

  /** The conversation's own transcript, where a reply goes when no door names a place. */
  transcriptOf(conversationId: number): DeliveryDestination {
    return this.#transcript(conversationId);
  }

  /**
   * Enqueues `message` for `destination` in the caller's transaction. Returns false, enqueueing nothing, when the
   * destination can't push (or its kind isn't registered): its answer is in the transcript already.
   */
  async send(
    tx: Tx,
    destination: DeliveryDestination,
    message: DeliveryMessage,
    now: number,
  ): Promise<boolean> {
    const adapter = this.#adapters.get(destination.kind);
    if (adapter === undefined || !adapter.canPush) return false;
    await adapter.send(tx, destination, message, now);
    return true;
  }

  /**
   * Alerts the owner on every door that can (`notify`), in the caller's transaction, with a redacted summary. Never a
   * place a message goes: a web answer's alert stays an alert, and reaches no chat. Returns whether any door enqueued.
   */
  async notify(tx: Tx, id: string, summary: PushSummary, now: number): Promise<boolean> {
    let notified = false;
    for (const adapter of this.#adapters.values()) {
      if (adapter.notify === undefined) continue;
      if (await adapter.notify(tx, id, summary, now)) notified = true;
    }
    return notified;
  }

  /**
   * Tells the owner `notice`, in the caller's transaction, everywhere they can be reached, with no door ranked above
   * another: at `prefer` when it can push, then at every other pushing door that knows where the owner is (one per
   * kind), and, with `push`, as an alert on every door that alerts (MIPI-134). Returns whether anyone was told; with
   * nobody to tell, nothing is enqueued.
   */
  async tellOwner(
    tx: Tx,
    notice: { readonly id: string; readonly text: string; readonly push?: PushSummary },
    now: number,
    prefer?: DeliveryDestination,
  ): Promise<boolean> {
    const { push, ...message } = notice;
    const sentKinds = new Set<string>();
    if (prefer !== undefined && this.canPush(prefer)) {
      if (await this.send(tx, prefer, message, now)) sentKinds.add(prefer.kind);
    }
    for (const adapter of this.#adapters.values()) {
      if (!adapter.canPush || sentKinds.has(adapter.kind)) continue;
      if (adapter.ownerDestination === undefined) continue;
      const destination = await adapter.ownerDestination(tx);
      if (destination !== undefined && (await this.send(tx, destination, message, now))) {
        sentKinds.add(adapter.kind);
      }
    }
    const alerted = push === undefined ? false : await this.notify(tx, notice.id, push, now);
    return sentKinds.size > 0 || alerted;
  }
}
