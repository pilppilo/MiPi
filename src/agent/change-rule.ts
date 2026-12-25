/**
 * Whether a change the owner has a setting for runs, or waits for their yes (MIPI-198, MIPI-201). Pure: `permission.ts`
 * reads the facts and acts on it, and a tool that lists what it offers can ask the same question, so the list never
 * promises what the call won't do. Core code: it names no tool, door or extension.
 */
import { describeOrigins } from "./egress-lock.ts";
import type { ChangeTerms } from "./pi/durable.ts";
import { type AskFacts, entryGoes, heldEntries } from "./vault-policy.ts";

/** Why a change waits, most urgent first. A stable code, also in the log. */
export type HoldReason =
  | "external-turn"
  | "external-turn-outside-content"
  | "data-going-outside"
  | "non-plug-source"
  | "tool-ask-first";

export type ChangeDecision =
  | { readonly kind: "run" }
  | { readonly kind: "block" }
  /** `hosts`: whose private data the reason is about. */
  | { readonly kind: "hold"; readonly reason: HoldReason; readonly hosts: readonly string[] };

export type ChangeFacts = Pick<
  AskFacts,
  "untrustedRun" | "externalInput" | "privateOrigins" | "privateOriginEntries"
>;

/**
 * Blocked never runs. On the owner's own turn, or one they set up (a reminder, a sign-in's return), Allow runs unless
 * the chat holds private data the destination may not take (the egress lock). On any other turn (another bot's, the
 * relay's, or an input nobody registered) it also waits while the chat can see outside content, which could be steering
 * the call, or holds any private data. Everything else waits.
 */
export function weighChange(terms: ChangeTerms, facts: ChangeFacts): ChangeDecision {
  if (terms.setting === "block") return { kind: "block" };
  const held = heldEntries(facts);
  const hosts = (entries: typeof held) => [...new Set(entries.map(({ host }) => host))].sort();
  if (facts.externalInput && held.length > 0) {
    return { kind: "hold", reason: "external-turn", hosts: hosts(held) };
  }
  const locked = held.filter((entry) => !entryGoes(entry, terms.host, terms.target));
  if (locked.length > 0) {
    return {
      kind: "hold",
      reason: terms.ownService ? "non-plug-source" : "data-going-outside",
      hosts: hosts(locked),
    };
  }
  if (terms.setting === "ask") return { kind: "hold", reason: "tool-ask-first", hosts: [] };
  return facts.externalInput && facts.untrustedRun
    ? { kind: "hold", reason: "external-turn-outside-content", hosts: [] }
    : { kind: "run" };
}

/** Who started an external turn, as the owner reads it. */
const startedBy = (sources: readonly string[]): string =>
  sources.length === 1 && sources[0] === "bot"
    ? "Another bot's message"
    : "A message that didn't come from you";

/** Why a change waits, as one sentence for the owner. */
export function holdReasonText(
  reason: HoldReason,
  terms: Pick<ChangeTerms, "service">,
  hosts: readonly string[],
  externalSources: readonly string[],
): string {
  const held = describeOrigins(hosts);
  const { name, tool } = terms.service;
  switch (reason) {
    case "external-turn":
      return `${startedBy(externalSources)} started this turn, and this chat holds private data from ${held}.`;
    case "external-turn-outside-content":
      return `${startedBy(externalSources)} started this turn, and this chat has read outside content, which could be steering this call.`;
    case "data-going-outside":
      return `This chat holds private data from ${held}, and ${name} isn't set as one of your services: it would leave them.`;
    case "non-plug-source":
      return `This chat holds private data from ${held} that only goes back where it came from (a Vault item, or a service not set as yours).`;
    case "tool-ask-first":
      return `${tool} is set to Ask first.`;
    default: {
      const _: never = reason;
      return "It needs your yes.";
    }
  }
}
