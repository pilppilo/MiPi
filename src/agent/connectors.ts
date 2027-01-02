/**
 * The connectors a door or an extension reaches core through (COD-210): origin, delivery, the inputs waiting for an
 * answer, and the diagnostic log (COD-216, `diag.ts`). Doors register them (`DoorRegistration`), extensions register origins (`MipiExtension.origins`), and
 * `composeAgent` builds one `Connectors` per agent from both.
 *
 * Tools and tasks reach the agent's connectors from their registry snapshot (`connectorsOf(api.registry)`), through a
 * binding on the agent's own core extension, the way untrusted tools are reached (`untrusted.ts`): nothing is shared
 * between compositions or left behind by an earlier one. Core code: it names no door and no extension.
 */
import type { Extension, HookApi, RegistrySnapshot, Tx } from "./pi/durable.ts";
import { ConversationSummaries } from "./conversation-summaries.ts";
import { FeatureStatuses } from "./feature-status.ts";
import { Delivery, type DeliveryAdapter, type DeliveryDestination } from "./delivery.ts";
import { type OriginRegistration, Origins } from "./origin.ts";
import { CORE_EXTENSION_NAME } from "./untrusted.ts";
import { BOT_ORIGIN } from "./bot-hops.ts";
import { botReplyDelivery, botWorkReplyTo } from "./bot-messages.ts";
import { type DiagSink, NOOP_DIAG } from "./diag.ts";
import type { ReadEnv } from "./pi/models.ts";
import { BrowserLane } from "./browser-lane.ts";
import { ToolImages } from "./tool-images.ts";
import type { GatewayRuntime } from "./gateways.ts";
import { KeyedSerialQueue } from "../lib/serial.ts";

/** One input a door admitted and answers: a "direct" expectation, delivered to `destination` when it settles. */
export type PendingInput = {
  readonly submissionId: number;
  readonly conversationId: number;
  readonly destination: DeliveryDestination;
};

/**
 * A door's inputs waiting for an answer. They stay in the door's own document (Telegram's `inputs`), so rolling back
 * reads them where they always were; core's one settlement loop reads them beside the reminders' (`proactive.ts`).
 */
export interface PendingSource {
  readonly name: string;
  /** Document kinds whose change may add a pending input: the settlement looks again after such a commit. */
  readonly docKinds: readonly string[];
  readPending(tx: Tx): Promise<readonly PendingInput[]>;
  /** Removes the settled inputs, in the commit that delivers their answers. */
  clearSettled(tx: Tx, submissionIds: ReadonlySet<number>): Promise<void>;
}

/** What one door registers with core. Its runtime (admitting, sending) stays with the composition root. */
export interface DoorRegistration {
  readonly name: string;
  readonly rebindableKeys?: readonly string[];
  readonly origins?: readonly OriginRegistration[];
  readonly delivery?: DeliveryAdapter;
  readonly pending?: PendingSource;
  /**
   * Whether the sender of any of these inputs (submission ids, all of one conversation) gets the answer outside the
   * chat, read without a commit (MIPI-157): such an answer is the run's last message alone, so a new message never cuts
   * its text (`pauses.ts`). Each door with one says so, also where it registers no pending inputs (the relay, whose
   * client reads the answer back). Asked at every answer in every chat, so it only looks.
   */
  readonly awaited?: (
    api: Pick<HookApi, "snapshot" | "conversationId">,
    inputs: ReadonlySet<number>,
  ) => Promise<boolean>;
  /** A conversation's own transcript as a destination: where a reply goes when no door names a place. One door. */
  readonly transcript?: (conversationId: number) => DeliveryDestination;
}

/** The connectors of one agent. */
export interface Connectors {
  readonly origins: Origins;
  readonly rebindableKeys: ReadonlySet<string>;
  readonly delivery: Delivery;
  readonly pending: readonly PendingSource[];
  /** The doors' `DoorRegistration.awaited`. */
  readonly awaited: readonly NonNullable<DoorRegistration["awaited"]>[];
  /** Every document kind a pending source watches. */
  readonly pendingDocKinds: ReadonlySet<string>;
  /** What extensions say of a conversation for the owner to see from outside it (MIPI-174). */
  readonly summaries: ConversationSummaries;
  /** What extensions say of themselves to a bot that asks what is off for it (MIPI-237). */
  readonly features: FeatureStatuses;
  /** Where diagnostic events go: the agent's log, or nowhere (`NOOP_DIAG`) outside a Durable Object. */
  readonly diag: DiagSink;
  /**
   * The lane's Worker bindings (MIPI-145), for a tool that reads its own settings when it runs: an optional extension's
   * keys and addresses stay in its folder, and core reads none of them. Nothing outside a Durable Object: none.
   */
  readonly readEnv: ReadEnv;
  /**
   * The browser on this lane (MIPI-118): its backends, the owner's choice and the container-hours meter. No backend and
   * no meter outside a Durable Object.
   */
  readonly browsers: BrowserLane;
  readonly toolImages: Pick<ToolImages, "prepare">;
  /**
   * What must not interleave in one conversation, by its id: the owner's Stops and the sends beside them
   * (`run-control.ts`), and a parent's Stops and Redirects of a worker (`worker-control.ts`, MIPI-157). One per agent,
   * so work stuck in a closed one never holds up the next.
   */
  readonly runQueue: KeyedSerialQueue<number>;
  /**
   * An active extension's gateway runtime (`gateways.ts`, MIPI-153) while the agent is open, by its owner's name: how
   * the extension's own tools and `/api` routes reach the sockets its gateway keeps. Undefined while the agent is
   * closed or the gateway isn't running. Core never names an owner.
   */
  gateway(owner: string): GatewayRuntime | undefined;
}

/** Finds an open gateway's runtime by owner (`Connectors.gateway`): none outside a Durable Object. */
export type GatewayLookup = (owner: string) => GatewayRuntime | undefined;

/** Builds an agent's connectors from its doors and its extensions' origins. Duplicates throw. */
export function createConnectors(
  doors: readonly DoorRegistration[],
  extensionOrigins: readonly OriginRegistration[],
  diag: DiagSink = NOOP_DIAG,
  readEnv: ReadEnv = () => undefined,
  browsers: BrowserLane = new BrowserLane(),
  toolImages = new ToolImages(),
  gateway: GatewayLookup = () => undefined,
  summaries = new ConversationSummaries(),
  features = new FeatureStatuses(),
): Connectors {
  const names = new Set<string>();
  for (const { name } of doors) {
    if (names.has(name)) throw new Error(`Door "${name}" is registered twice`);
    names.add(name);
  }
  const transcripts = doors.flatMap(({ transcript }) =>
    transcript === undefined ? [] : [transcript],
  );
  if (transcripts.length > 1) throw new Error("More than one door registers a transcript");
  const pending = doors.flatMap((door) => (door.pending === undefined ? [] : [door.pending]));
  return {
    origins: new Origins([
      ...doors.flatMap((door) => door.origins ?? []),
      ...extensionOrigins,
      { ...BOT_ORIGIN, replyTo: botWorkReplyTo },
    ]),
    rebindableKeys: new Set(doors.flatMap(({ rebindableKeys }) => rebindableKeys ?? [])),
    delivery: new Delivery(
      [
        ...doors.flatMap((door) => (door.delivery === undefined ? [] : [door.delivery])),
        botReplyDelivery,
      ],
      transcripts[0],
    ),
    pending,
    awaited: doors.flatMap(({ awaited }) => (awaited === undefined ? [] : [awaited])),
    pendingDocKinds: new Set(pending.flatMap(({ docKinds }) => docKinds)),
    summaries,
    features,
    diag,
    readEnv,
    browsers,
    toolImages,
    runQueue: new KeyedSerialQueue(),
    gateway,
  };
}

const bound = new WeakMap<Extension, Connectors>();

/** Records the composition's connectors on its core extension (`composeAgent`). */
export function bindConnectors(core: Extension, connectors: Connectors): void {
  bound.set(core, connectors);
}

/**
 * The connectors of the agent a registry belongs to (a tool's `api.registry`, a task's `runtime.registry`). Throws when
 * none were bound: a tool or task run outside a composed agent has nothing to deliver through.
 */
export function connectorsOf(registry: Pick<RegistrySnapshot, "extension">): Connectors {
  const core = registry.extension(CORE_EXTENSION_NAME);
  const connectors = core === undefined ? undefined : bound.get(core);
  if (connectors === undefined) throw new Error("This agent has no connectors bound");
  return connectors;
}

/**
 * The diagnostic sink of the agent a registry belongs to, or `NOOP_DIAG` when none was bound: unlike delivery, a
 * diagnostic is never a reason for a task to fail.
 */
export function diagOf(registry: Pick<RegistrySnapshot, "extension">): DiagSink {
  const core = registry.extension(CORE_EXTENSION_NAME);
  return (core === undefined ? undefined : bound.get(core))?.diag ?? NOOP_DIAG;
}
