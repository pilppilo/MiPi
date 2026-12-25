/**
 * The Pi Durable seam for server code. Everything MiPi's server uses from `@earendil-works/pi-durable` is named here,
 * so a breaking upgrade (a rename, a moved export, a changed shape) fails to compile in this folder first and is fixed
 * here. The lint rule in `.oxlintrc.json` keeps other folders from importing the package directly; the contract test
 * (`test/contract.test.ts`) calls each value once.
 *
 * Adding a name: export it here, then use it through this file.
 */
import {
  type Conversation,
  type ConversationId,
  InboxDoc,
  type SubmissionId,
  type ToolExecutionApi as PiToolExecutionApi,
  type ToolRegistration as PiToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import type { SecretRequest } from "../../lib/vault.ts";
import type { ApprovalChoice } from "../../protocol.ts";
import type { CallTarget } from "../../lib/call-target.ts";
import type { Context } from "./context.ts";

/** A call's arguments as a policy reads them: a model's call (pi-ai) and a nested call (Pi Durable) alike. */
export type CallArguments = Readonly<Record<string, unknown>>;

/** What the owner is asked about one call: one line of what it will do, and why it needs a yes. */
export type ApprovalAsk = {
  readonly summary: string;
  readonly reason: string;
  readonly secretRequest?: SecretRequest;
  /** What the owner picks along with a yes (MIPI-153), such as for how long. The first option is the default. */
  readonly choice?: ApprovalChoice;
};

/** Metadata that may be shown to the owner while wording an approval. */
export type ApprovalDescribeContext = {
  readonly secretName?: (id: string) => string | undefined;
  /** A site login's username, so cards tell two accounts on one site apart (MIPI-111). Never a value. */
  readonly secretAccount?: (id: string) => string | undefined;
  /** A secret's access mode (`BotAccess`), so a card can say what approving lets it do later (MIPI-116). */
  readonly secretAccess?: (id: string) => string | undefined;
  /** The header a secret's value goes in, so the card says where it is sent (MIPI-116); undefined for a login. */
  readonly secretHeader?: (id: string) => string | undefined;
  /** Whether a first-use secret already has `host` approved, so the card doesn't offer to remember it (MIPI-116). */
  readonly secretHostApproved?: (id: string, host: string) => boolean;
  /** Whether a secret lists no hosts, so the card can flag a host it was never approved for (MIPI-116). */
  readonly secretHostless?: (id: string) => boolean;
  /** Whether a login shares its name with another for its site, so it always asks and the card promises nothing. */
  readonly secretNameShared?: (id: string) => boolean;
  readonly botId?: number;
  /**
   * What the running turn is (MIPI-116, MIPI-117), so a secret or login card can warn: it read untrusted content, or it
   * didn't start with a message from the owner (a reminder, the relay or another bot).
   */
  readonly turn?: { readonly untrustedRun: boolean; readonly notFromOwner: boolean };
  /**
   * The hosts the chat holds private data from (MIPI-119, the egress lock), so a secret card can say a read elsewhere
   * asks and is never remembered.
   */
  readonly privateOrigins?: readonly string[];
};

/**
 * How a tool asks the owner before it acts (COD-173, `src/agent/approvals.ts`). `gate`: core's `beforeTool` gate parks
 * every call (or those `when` picks) before it runs. `self`: the tool decides in `execute()` and asks through
 * `awaitApproval`, for a need only its own transaction can see. `describe` words the request either way.
 */
export type ApprovalPolicy =
  | {
      readonly kind: "gate";
      readonly describe: (args: CallArguments, context?: ApprovalDescribeContext) => ApprovalAsk;
      /** Hide the raw call arguments when the description contains everything to show. */
      readonly hideArguments?: boolean;
      /** Which calls ask. Default: every call. */
      readonly when?: (args: CallArguments) => boolean;
      /** How long the owner has to answer. Default: `DEFAULT_APPROVAL_TTL_MS`. */
      readonly ttlMs?: number;
    }
  | {
      readonly kind: "self";
      readonly describe: (args: CallArguments, context?: ApprovalDescribeContext) => ApprovalAsk;
      /** Hide the raw call arguments when the description contains everything to show. */
      readonly hideArguments?: boolean;
      readonly ttlMs?: number;
    };

/**
 * What one call does, as its tool declares it (MIPI-198). Only a statement: `src/agent/permission.ts` alone decides from
 * it whether the call runs.
 */
export type CallAction =
  /**
   * Changes nothing. `mentions`: arguments that may name a web address, which the service they go to may open. `schema`:
   * the JSON Schema of those arguments, as text, which can say which of them are for an address.
   */
  | {
      readonly kind: "read";
      readonly mentions?: unknown;
      readonly schema?: string;
      readonly service?: ServiceTool;
      readonly vaultItem?: VaultItemUse;
    }
  /** Opens one web address, as the tool will send it. */
  | { readonly kind: "open"; readonly address: string }
  /** The next step on a page that is already open, such as a click: it sends only what that page holds. */
  | { readonly kind: "step" }
  /** Changes something. Without `terms`, the tool still asks for itself, or refuses the call. */
  | { readonly kind: "change"; readonly terms?: ChangeTerms };

/** An outside service and its tool, by the names MiPi has stored for them, never as the model wrote them. */
export type ServiceTool = { readonly name: string; readonly tool: string };

/** The Vault item a call signs in with, for the item's own "Always ask" and its audit. */
export type VaultItemUse = {
  readonly secretId: string;
  readonly url: string;
  readonly auditTool: string;
};

/** What core needs to decide a change to an outside service (MIPI-201, `src/agent/change-rule.ts`). */
export type ChangeTerms = {
  /** What the owner set for this tool. */
  readonly setting: "allow" | "ask" | "block";
  readonly service: ServiceTool;
  readonly host: string;
  /** Which private data the destination may take beside its own. */
  readonly target: CallTarget;
  /** The owner set the service as one of their own. */
  readonly ownService: boolean;
  /** What the service itself is given, for the owner to read. */
  readonly given: CallArguments;
  readonly vaultItem?: VaultItemUse;
};

/**
 * A Pi Durable tool plus MiPi's metadata: `action` declares what a call does, `writesOutside` marks a tool that changes
 * something outside MiPi, and `approval` how it asks the owner first. A `writesOutside` tool needs an `action` or an
 * `approval` to be offered outside `main`. A tool with an `action` never decides for itself that a call may run: core does.
 */
export type ToolRegistration = PiToolRegistration & {
  readonly label?: string;
  readonly action?: (
    args: CallArguments,
    api: PiToolExecutionApi,
    context: Context,
  ) => CallAction | Promise<CallAction>;
  readonly writesOutside?: boolean;
  readonly approval?: ApprovalPolicy;
};

/**
 * `Conversation.abort()` (COD-198): withdraws the queued inputs (but those submitted with `onAbort: "keep"`), aborts the
 * run and waits until the conversation is idle. Background tasks (reminders) survive. Named here so an upgrade that
 * changes it fails in this folder.
 *
 * Pi's answer, the inputs it withdrew, is dropped on purpose: there are none to give back. A web message waits behind a
 * Stop (`RunControl.exclusive`), every other door's is kept, and MiPi takes the ones it withdraws in its own commit
 * before this (ledger L18), so that a restart in between can't lose them.
 */
export async function abortConversation(
  conversation: Pick<Conversation, "abort">,
  context: Context,
): Promise<void> {
  await conversation.abort(context);
}

/** An input waiting in `pi.inbox`, taken out of it. */
export type TakenInput = { readonly id: SubmissionId; readonly content: unknown };

/**
 * Takes the queued inputs `picks` selects out of a conversation's inbox, in the caller's commit (MIPI-71). The caller
 * then settles each with `settleWithdrawn`, after any admission of its own: settling is a table write, and an admission
 * must come before the first one.
 */
// pi-ledger L18: edits `pi.inbox`, because `Submission.abort()` can't join a commit.
export async function takeQueuedInputs(
  tx: Tx,
  conversationId: ConversationId,
  picks: (id: SubmissionId) => boolean | Promise<boolean>,
): Promise<readonly TakenInput[]> {
  const inbox = await tx.doc(InboxDoc, conversationId);
  const taken: TakenInput[] = [];
  for (const item of inbox.items) {
    if (item.mode === "write" || !(await picks(item.id))) continue;
    // A copy: the draft ends with the commit.
    taken.push({ id: item.id, content: JSON.parse(JSON.stringify(item.content)) as unknown });
  }
  for (const { id } of taken) {
    inbox.items.splice(
      inbox.items.findIndex((item) => item.id === id),
      1,
    );
  }
  return taken;
}

/**
 * Marks a conversation's queued inputs `onAbort: "keep"` in the caller's commit, whichever door sent them, so an abort
 * leaves them queued (MIPI-157), and returns those it marked. `releaseQueuedInputs` takes the marks off after the abort:
 * an input its door can take back goes on saying so.
 */
// pi-ledger L18: edits `pi.inbox`, because `Conversation.abort()` can't be told what to keep.
export async function keepQueuedInputs(
  tx: Tx,
  conversationId: ConversationId,
): Promise<SubmissionId[]> {
  const kept: SubmissionId[] = [];
  for (const item of (await tx.doc(InboxDoc, conversationId)).items) {
    if (item.mode === "write" || item.onAbort === "keep") continue;
    item.onAbort = "keep";
    kept.push(item.id);
  }
  return kept;
}

/** Undoes `keepQueuedInputs` for the inputs it marked that are still queued. */
export async function releaseQueuedInputs(
  tx: Tx,
  conversationId: ConversationId,
  kept: readonly number[],
): Promise<void> {
  if (kept.length === 0) return;
  // pi-ledger L18
  for (const item of (await tx.doc(InboxDoc, conversationId)).items) {
    if (item.mode !== "write" && kept.includes(item.id)) delete item.onAbort;
  }
}

/** Settles taken inputs as `Submission.abort()` does: unanswered, `aborted`. */
export function settleWithdrawn(tx: Tx, taken: readonly TakenInput[]): void {
  // pi-ledger L18
  for (const { id } of taken) tx.settleSubmission(id, { status: "unanswered", reason: "aborted" });
}

export {
  AgentDoc,
  AssistantEntry,
  configure,
  ConversationIdle,
  createRegistry,
  defineDoc,
  defineDocFamily,
  defineExtension,
  defineSignal,
  defineTask,
  GenerationTask,
  hook,
  hookTask,
  Harness,
  InboxDoc,
  LiveDoc,
  NestedCallDoc,
  ProviderDoc,
  recordUsage,
  section,
  ToolTask,
  UsageDoc,
  UserEntry,
} from "@earendil-works/pi-durable";

export type {
  CommitPublication,
  CompactionSettings,
  Conversation,
  ConversationId,
  ConversationRecord,
  ConversationView,
  Cursor,
  EntryId,
  EntryRecord,
  Extension,
  HarnessOptions,
  HookApi,
  RegistrySnapshot,
  ReportInfo,
  SignalKey,
  SignalResult,
  SignalState,
  SignalToken,
  SubmissionId,
  SubmissionRecord,
  TaskGraph,
  TaskGraphNode,
  TaskId,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolPark,
  ToolTaskInput,
  Tx,
  UsageState,
  Wake,
  WakeReason,
  WatchHandle,
} from "@earendil-works/pi-durable";
