/** What a decision needs to know about the running turn and what its chat holds. Core code: it names no tool or door. */
import { connectorsOf } from "./connectors.ts";
import { type PrivateOriginEntry, readOriginEntries } from "./egress-lock.ts";
import type { Origins, RunInput } from "./origin.ts";
import type { ConversationId, RegistrySnapshot, Tx } from "./pi/durable.ts";
import { contextTouched, type runTouched, untrustedToolNames } from "./untrusted.ts";
import type { AskFacts } from "./vault-policy.ts";

const ownersOwn = (authority: RunInput["authority"]): boolean =>
  authority === "owner" || authority === "owner-automated";

const hostsOfEntries = (entries: readonly PrivateOriginEntry[]): string[] =>
  [...new Set(entries.map(({ host }) => host))].sort();

/**
 * What the ask decision needs to know about the running turn: whether the chat can still see untrusted content (since
 * its last plain reset, MIPI-122), whether any input
 * has authority other than the owner's (or there is none), and whether any is automated. Read in the tool's commit.
 */
export async function askFacts(
  tx: Parameters<typeof runTouched>[0] & Tx,
  registry: Pick<RegistrySnapshot, "extension">,
  conversationId: ConversationId,
  callId?: string,
): Promise<AskFacts> {
  return turnFacts(
    tx,
    connectorsOf(registry).origins,
    untrustedToolNames(registry),
    conversationId,
    callId,
  );
}

/** `askFacts` from the parts themselves: the composition's origins and untrusted tools (the approval card, MIPI-117). */
export async function turnFacts(
  tx: Parameters<typeof runTouched>[0] & Tx,
  origins: Pick<Origins, "runInputs">,
  untrustedTools: ReadonlySet<string>,
  conversationId: ConversationId,
  callId?: string,
): Promise<AskFacts> {
  const inputs = await origins.runInputs(tx, conversationId);
  const entries = await readOriginEntries(tx, conversationId);
  return {
    // The chat, not just this run (MIPI-122): a page or a secret's response read in an earlier turn is still in the
    // model's context until a plain reset, and can steer this call as well.
    untrustedRun: await contextTouched(tx, conversationId, untrustedTools, callId),
    nonOwnerInput: inputs.length === 0 || inputs.some(({ authority }) => authority !== "owner"),
    // Fails closed (MIPI-154): an input whose registration names no authority counts as external, automated or not.
    externalInput: inputs.length === 0 || inputs.some(({ authority }) => !ownersOwn(authority)),
    externalSources: [
      ...new Set(
        inputs.filter(({ authority }) => !ownersOwn(authority)).map(({ origin }) => origin.source),
      ),
    ],
    automated: inputs.some(({ origin }) => origin.automated),
    privateOrigins: hostsOfEntries(entries),
    privateOriginEntries: entries,
  };
}
