/**
 * Input origin (COD-209, COD-210): where an input came from, read from its request id. Pi Durable stores the request id
 * with every input, so origin needs no document of its own and holds for inputs stored before it existed.
 *
 * Core owns the scheme, `<prefix>:<rest>`, but names no prefix: each door, and the reminders, registers its own
 * (`OriginRegistration`) with what it means and, where the id alone can't say, where a reply to it goes. An extension
 * reads origin through the agent's connectors (`connectors.ts`) and never parses an id itself.
 *
 * Work one of the owner's bots hands another is the exception (MIPI-246): the id only says that a bot sent it. Who
 * started it is stored when it is admitted (`BotWorkStarters`), and `runInputs` returns that, so work the owner asked for
 * follows the same rules whichever bot does it, and no feature needs a rule of its own for it.
 */
import { BOT_ORIGIN, BotWorkStarters, type StartedBy, starterOf } from "./bot-hops.ts";
import { type ConversationId, LiveDoc, type SubmissionId, type Tx } from "./pi/durable.ts";
import type { DeliveryDestination } from "./delivery.ts";

/** Where one input came from. `automated` inputs were not sent by a person at that moment (a reminder's occurrence). */
export type InputOrigin = {
  /** The door or part that admitted it, as stored in what it leads to (a lesson's `from.source`). */
  readonly source: string;
  readonly automated: boolean;
};

/** An input whose id has no registered prefix, or none. */
export const UNKNOWN_ORIGIN: InputOrigin = { source: "unknown", automated: false };

/** One request-id prefix, registered by the door or extension that builds ids with it. */
export interface OriginRegistration {
  /** Letters only: the part of the id before the first colon. */
  readonly prefix: string;
  readonly source: string;
  readonly automated: boolean;
  /**
   * Who stands behind the input. `owner`: the owner typed it. `owner-automated`: the owner set it up and it runs
   * without them (a reminder, a sign-in's return, MIPI-154). `external`: anyone else (the relay; another bot, unless its
   * work has a stored starter, MIPI-246). Absent reads as external wherever it matters: only an explicit registration
   * lets an input count as the owner's own.
   */
  readonly authority?: "owner" | "owner-automated" | "external";
  /**
   * The door can give a queued input back to the owner (MIPI-71): its inputs are withdrawn by Stop and can be sent again
   * as a steer. Every other input is admitted with `onAbort: "keep"`, because its sender can't take it back.
   */
  readonly takesBack?: true;
  /** Recognizes older stamped entries when only the transcript is available (pi-ledger L8). */
  readonly matchesTranscript?: (text: string) => boolean;
  /**
   * Where a reply to this input goes, when that isn't in the id (Telegram's chat is in the door's state). Undefined:
   * nothing to say for this input.
   */
  readonly replyTo?: (
    tx: Tx,
    input: { readonly submissionId: number; readonly requestId: string },
  ) => Promise<DeliveryDestination | undefined>;
}

/** One input of the running turn, with its origin. */
export type RunInput = {
  readonly submissionId: number;
  readonly requestId?: string;
  readonly origin: InputOrigin;
  readonly authority?: OriginRegistration["authority"];
};

/** Whether an input counts as the owner's own: typed by them, or set up by them. No registered authority: no. */
export const ownersOwn = (authority: RunInput["authority"]): boolean =>
  authority === "owner" || authority === "owner-automated";

/** Whether a run is the owner's. Fails closed (MIPI-224): one with no inputs, or one of unknown origin, isn't. */
export const ownersRun = (inputs: readonly RunInput[]): boolean =>
  inputs.length > 0 && inputs.every(({ authority }) => ownersOwn(authority));

/**
 * Who started a run, for the work it hands on and the answer it gives (MIPI-246): the weakest of its inputs. Undefined
 * for a run that isn't the owner's.
 */
export const startedBy = (inputs: readonly RunInput[]): StartedBy | undefined =>
  !ownersRun(inputs)
    ? undefined
    : inputs.every(({ authority }) => authority === "owner")
      ? "owner"
      : "owner-automated";

const PREFIX = /^[a-z]+$/;

/** The registered prefixes of one agent. */
export class Origins {
  readonly #registrations: ReadonlyMap<string, OriginRegistration>;
  readonly #origins: ReadonlyMap<string, InputOrigin>;

  /** A prefix registered twice, or one that isn't letters only, is a wiring mistake and throws. */
  constructor(registrations: readonly OriginRegistration[]) {
    const byPrefix = new Map<string, OriginRegistration>();
    for (const registration of registrations) {
      if (!PREFIX.test(registration.prefix)) {
        throw new Error(`Request-id prefix "${registration.prefix}" must be lowercase letters`);
      }
      if (byPrefix.has(registration.prefix)) {
        throw new Error(`Request-id prefix "${registration.prefix}" is registered twice`);
      }
      byPrefix.set(registration.prefix, registration);
    }
    this.#registrations = byPrefix;
    this.#origins = new Map(
      [...byPrefix].map(([prefix, { source, automated }]) => [prefix, { source, automated }]),
    );
  }

  /** The registered prefixes, in registration order. */
  prefixes(): readonly string[] {
    return [...this.#registrations.keys()];
  }

  #registration(requestId: string | undefined): OriginRegistration | undefined {
    if (requestId === undefined) return undefined;
    const colon = requestId.indexOf(":");
    return colon <= 0 ? undefined : this.#registrations.get(requestId.slice(0, colon));
  }

  /** Whether a queued input with this request id can go back to the owner (`OriginRegistration.takesBack`). */
  takesBack(requestId: string | undefined): boolean {
    return this.#registration(requestId)?.takesBack === true;
  }

  isExternalTranscript(text: string): boolean {
    for (const registration of this.#registrations.values()) {
      if (registration.authority === "external" && registration.matchesTranscript?.(text))
        return true;
    }
    return false;
  }

  /** The origin of one input, from its request id. Bound, so it can be passed on alone. */
  readonly originOf = (requestId: string | undefined): InputOrigin => {
    if (requestId === undefined) return UNKNOWN_ORIGIN;
    const colon = requestId.indexOf(":");
    if (colon <= 0) return UNKNOWN_ORIGIN;
    return this.#origins.get(requestId.slice(0, colon)) ?? UNKNOWN_ORIGIN;
  };

  /** The inputs the running turn answers (Pi Durable's `pi.live`), in order. Queued ones don't count yet. */
  async runInputs(tx: Tx, conversationId: ConversationId): Promise<readonly RunInput[]> {
    return this.inputsOf(tx, (await tx.doc(LiveDoc, conversationId)).run?.inputs ?? []);
  }

  /**
   * These inputs with who stands behind each. Bot work counts as whoever started it (MIPI-246): the owner's own, live,
   * isn't automated either, so it is treated as their message to that bot would be. `originOf` stays the raw origin.
   */
  async inputsOf(tx: Tx, submissionIds: readonly number[]): Promise<readonly RunInput[]> {
    const inputs: RunInput[] = [];
    for (const id of submissionIds) {
      const requestId = (await tx.submission(id as SubmissionId))?.requestId;
      const origin = this.originOf(requestId);
      const starter =
        origin.source === BOT_ORIGIN.source
          ? starterOf((await tx.doc(BotWorkStarters))[id])
          : undefined;
      const authority = starter ?? this.#registration(requestId)?.authority;
      inputs.push({
        submissionId: id,
        ...(requestId === undefined ? {} : { requestId }),
        origin: starter === "owner" ? { ...origin, automated: false } : origin,
        ...(authority === undefined ? {} : { authority }),
      });
    }
    return inputs;
  }

  /**
   * The origin of the running turn. A turn can answer several inputs together; one a person sent names the turn before
   * an automated one does, since a reminder answered beside a person's message is not who asked.
   */
  async runOrigin(tx: Tx, conversationId: ConversationId): Promise<InputOrigin> {
    const origins = (await this.runInputs(tx, conversationId)).map(({ origin }) => origin);
    return (
      origins.find((origin) => !origin.automated && origin !== UNKNOWN_ORIGIN) ??
      origins[0] ??
      UNKNOWN_ORIGIN
    );
  }

  /**
   * Whether nobody typed any of the running turn's inputs in its own chat: a reminder, or work a bot passed on, also when
   * the owner started that one (MIPI-246). They may be looking at another chat, so its card alerts them. False with none.
   */
  async runUnattended(tx: Tx, conversationId: ConversationId): Promise<boolean> {
    const inputs = await this.runInputs(tx, conversationId);
    return inputs.length > 0 && inputs.every(({ requestId }) => this.originOf(requestId).automated);
  }

  /**
   * Whether the running turn answers only automated inputs: a reminder's own run, or work one handed on. False with none.
   */
  async runAutomatedOnly(tx: Tx, conversationId: ConversationId): Promise<boolean> {
    const inputs = await this.runInputs(tx, conversationId);
    return inputs.length > 0 && inputs.every(({ origin }) => origin.automated);
  }

  /**
   * Where a reply to the running turn goes, from the first of its inputs whose registration names a place. Undefined
   * when none does (the web, the relay): the caller falls back to the conversation itself.
   */
  async replyTo(tx: Tx, conversationId: ConversationId): Promise<DeliveryDestination | undefined> {
    for (const input of await this.runInputs(tx, conversationId)) {
      const replyTo = this.#registration(input.requestId)?.replyTo;
      if (replyTo === undefined || input.requestId === undefined) continue;
      const destination = await replyTo(tx, {
        submissionId: input.submissionId,
        requestId: input.requestId,
      });
      if (destination !== undefined) return destination;
    }
    return undefined;
  }
}
