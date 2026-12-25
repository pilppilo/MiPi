/**
 * Whether a tool call runs (MIPI-198): the one place that decides. A tool only declares what a call does (`action` on
 * its registration: it reads, or it changes something). `composeAgent` wraps every tool that declares it, so the
 * decision is made here, before the tool's own code, and a protection can change without touching a tool.
 *
 * A wrapper and not a `beforeTool` hook: a hook's api can't commit, and a decision will have to (an action held for the
 * owner, what a check cost).
 *
 * What it decides today (MIPI-199, MIPI-201, MIPI-202):
 *
 * - A read runs, whoever started the turn, whatever the chat read and whatever private data it holds. What the read
 *   brings back is still marked as outside content, and as private data where it is.
 * - The address rule: while the chat holds private data (`egress-lock.ts`), a call that opens a web address, or a read
 *   whose arguments name one, runs only if MiPi has already seen that address (`seen-addresses.ts`). Any other is
 *   refused, since the bot could have put the data in it. In a chat with no private data, every address is fine. One
 *   still not opened when the turn ends goes on the owner's list.
 * - A step on a page that is already open runs.
 * - A change whose tool says what the owner set for it runs, or waits on the owner's list until the turn ends
 *   (`change-rule.ts`, `held-actions.ts`). Any other change is left to the tool, which still asks as it did before, until
 *   MIPI-203 decides it here.
 * - A call that signs in with a Vault item set to "Always ask" shows the Vault's own card, and waits for it.
 *
 * Core code: it names no tool, door or extension.
 */
import { namedAddresses, type NamedAddresses } from "../lib/web-address.ts";
import {
  ApprovalSummaryDoc,
  awaitApproval,
  cardArguments,
  clipForCard,
  EXPIRED_TEXT,
} from "./approvals.ts";
import { type ChangeDecision, holdReasonText, weighChange } from "./change-rule.ts";
import { readOrigins } from "./egress-lock.ts";
import {
  argumentsLine,
  forgetUnseen,
  holdCall,
  isHeldRun,
  keepResultText,
} from "./held-actions.ts";
import type { MipiExtension } from "./extensions.ts";
import { refusedUrl } from "./outbound.ts";
import type {
  CallAction,
  CallArguments,
  ChangeTerms,
  Extension,
  ServiceTool,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "./pi/durable.ts";
import { addressSourcesOf, allSeen } from "./seen-addresses.ts";
import { askFacts } from "./turn-facts.ts";
import { boundVault } from "./vault-connector.ts";
import type { AskFacts } from "./vault-policy.ts";
import { MAX_APPROVAL_ARGUMENTS_CHARACTERS } from "../protocol.ts";

export type Permission =
  /**
   * Core let the call run: the tool asks nobody and weighs nothing. `approved`: because the owner said yes to it, so a
   * redirect may not take it to another site than the one they saw.
   */
  | { readonly kind: "run"; readonly approved?: true }
  /** Refused: the tool isn't called, and the bot is told why. `address`: the unseen one, which the owner may still allow. */
  | { readonly kind: "refuse"; readonly reason: string; readonly address?: string }
  /** Not run now: it goes on the owner's list, and runs if they say yes. */
  | { readonly kind: "hold"; readonly terms: ChangeTerms; readonly reason: string }
  /** The Vault item it signs in with is set to "Always ask": the Vault's own card, for this call. */
  | {
      readonly kind: "card";
      readonly service: ServiceTool;
      readonly reason: string;
      readonly reasonCode: string;
    }
  /** Not decided here yet: the tool asks for itself. Goes with the last tool that does (MIPI-203). */
  | { readonly kind: "own" };

const RUN: Permission = { kind: "run" };
const OWN: Permission = { kind: "own" };

const NEXT_STEP =
  "Search for the page and open one of the results, follow a link from a page you read, or ask the owner to send the address.";

/** What the bot is told when an address is refused. It never repeats the address. */
export const UNSEEN_ADDRESS =
  "Not opened: this chat holds private data, and MiPi hasn't seen this address in a search result, a page or the owner's message, so it could carry that data out. " +
  NEXT_STEP;
export const UNSEEN_ADDRESS_IN_ARGUMENTS =
  "Not sent: this chat holds private data, and the arguments name a web address MiPi hasn't seen in a search result, a page or the owner's message, so it could carry that data out. Leave the address out, or give one MiPi has seen, exactly as it was written and with nothing attached to it. " +
  NEXT_STEP;

/** What a decision may need to know. Each is asked only when it matters. */
export type Asked = {
  /** Whether these addresses may be opened from this chat. */
  readonly mayOpen: (named: NamedAddresses) => Promise<boolean>;
  /** The running turn and what its chat holds. */
  readonly facts: () => Promise<
    Pick<
      AskFacts,
      | "untrustedRun"
      | "externalInput"
      | "externalSources"
      | "privateOrigins"
      | "privateOriginEntries"
    >
  >;
  /** Whether a Vault item asks the owner at every use. */
  readonly alwaysAsks: (secretId: string) => boolean;
};

export const ALWAYS_ASK_CODE = "vault-always-ask";

/** The Vault's card for a call. A more urgent reason to ask, where there is one, is the one it gives. */
const vaultCard = (
  service: ServiceTool,
  waits?: Extract<ChangeDecision, { kind: "hold" }>,
  reason?: string,
): Permission =>
  waits === undefined || reason === undefined || waits.reason === "tool-ask-first"
    ? {
        kind: "card",
        service,
        reason: `${service.name}'s Vault sign-in is set to Always ask.`,
        reasonCode: ALWAYS_ASK_CODE,
      }
    : { kind: "card", service, reason, reasonCode: waits.reason };

/** The decision. */
export async function decide(action: CallAction, asked: Asked): Promise<Permission> {
  const { mayOpen } = asked;
  switch (action.kind) {
    case "read": {
      const named = namedAddresses(action.mentions, action.schema);
      if ((named.urls.length > 0 || named.unclear) && !(await mayOpen(named))) {
        return {
          kind: "refuse",
          reason: UNSEEN_ADDRESS_IN_ARGUMENTS,
          address: named.urls[0]?.href ?? "an address it couldn't read",
        };
      }
      return action.vaultItem !== undefined &&
        action.service !== undefined &&
        asked.alwaysAsks(action.vaultItem.secretId)
        ? vaultCard(action.service)
        : RUN;
    }
    case "open": {
      const url = URL.parse(action.address);
      // Not an address: the tool says so, and can't open it either.
      if (url === null) return RUN;
      const unclear = url.username !== "" || url.password !== "";
      if (await mayOpen({ urls: [url], unclear })) return RUN;
      // Searching for it wouldn't help where it can never be opened.
      const never = refusedUrl(url);
      return never === undefined
        ? { kind: "refuse", reason: UNSEEN_ADDRESS, address: action.address }
        : { kind: "refuse", reason: `Not opened: ${never}.` };
    }
    case "step":
      return RUN;
    case "change": {
      const { terms } = action;
      // A blocked one is refused by its tool, which says so in the owner's words.
      if (terms === undefined || terms.setting === "block") return OWN;
      const facts = await asked.facts();
      const decision = weighChange(terms, facts);
      const { vaultItem } = terms;
      const alwaysAsks = vaultItem !== undefined && asked.alwaysAsks(vaultItem.secretId);
      switch (decision.kind) {
        case "run":
          return alwaysAsks ? vaultCard(terms.service) : RUN;
        case "block":
          return OWN;
        case "hold": {
          const reason = holdReasonText(
            decision.reason,
            terms,
            decision.hosts,
            facts.externalSources,
          );
          return alwaysAsks
            ? vaultCard(terms.service, decision, reason)
            : { kind: "hold", terms, reason };
        }
        default: {
          const _: never = decision;
          return OWN;
        }
      }
    }
    default: {
      const _: never = action;
      return OWN;
    }
  }
}

/** The address rule for the running call: any address in a chat with no private data, otherwise only a seen one. */
const addressRule =
  (api: ToolExecutionApi, context: Parameters<ToolExecutionApi["commit"]>[1]) =>
  (named: NamedAddresses): Promise<boolean> =>
    api.commit(
      async (tx) =>
        (await readOrigins(tx, api.conversationId)).length === 0 ||
        (await allSeen(tx, api.conversationId, addressSourcesOf(api.registry), named)),
      context,
    );

/** Whether a Vault item asks at every use. No vault, no item. */
export const alwaysAsks =
  (registry: ToolExecutionApi["registry"]) =>
  (secretId: string): boolean =>
    boundVault(registry)?.secretAccess(secretId) === "approve";

const refusal = (reason: string): ToolExecutionResult => ({
  output: [{ type: "text", text: reason }],
  isError: true,
});

/** Kept beside the call's own api object, so nothing but this file can say that a call was let through. */
const decided = new WeakMap<object, Permission>();

/** What was decided for the running call. `own` when nothing was: a tool run without the wrapper asks for itself. */
export const permissionOf = (api: ToolExecutionApi): Permission => decided.get(api) ?? OWN;

const summaryOf = ({ service }: Pick<ChangeTerms, "service">): string =>
  `Call ${service.tool} on ${service.name}`;

function withDecision(tool: ToolRegistration): ToolRegistration {
  const { action } = tool;
  if (action === undefined) return tool;
  const execute: ToolRegistration["execute"] = async (args, api, context) => {
    const given = args as CallArguments;
    if (api.wake === undefined) {
      // The owner said yes to exactly this call on their list: nothing more to decide.
      if (await isHeldRun(api, context)) {
        decided.set(api, { kind: "run", approved: true });
        const result = await tool.execute(args, api, context);
        return result !== undefined && "kind" in result ? result : keepResultText(result ?? {});
      }
      const declared = await action(given, api, context);
      const permission = await decide(declared, {
        mayOpen: addressRule(api, context),
        facts: () =>
          api.commit((tx) => askFacts(tx, api.registry, api.conversationId, api.callId), context),
        alwaysAsks: alwaysAsks(api.registry),
      });
      switch (permission.kind) {
        case "refuse": {
          const { address, reason } = permission;
          if (address !== undefined) {
            const service = declared.kind === "read" ? declared.service : undefined;
            await api.commit(
              (tx) =>
                holdCall(tx, api, {
                  tool: tool.name,
                  arguments: given,
                  summary:
                    service === undefined
                      ? `Open ${clipForCard(address)}`
                      : `${summaryOf({ service })}, with the address ${clipForCard(address)}`,
                  reason:
                    "MiPi hasn't seen this address before, and this chat holds private data, which the address could carry out.",
                  unseen: address,
                }),
              context,
            );
          }
          return refusal(reason);
        }
        case "hold": {
          const { terms, reason } = permission;
          const text = await api.commit(
            (tx) =>
              holdCall(tx, api, {
                tool: tool.name,
                arguments: given,
                summary: `${summaryOf(terms)}: ${argumentsLine(terms.given, 120)}`,
                reason,
              }),
            context,
          );
          return { output: [{ type: "text", text }] };
        }
        case "card": {
          // The owner must see every word they approve.
          if (cardArguments(args).length > MAX_APPROVAL_ARGUMENTS_CHARACTERS) {
            return refusal(
              `Not done: its Vault sign-in asks the owner every time, and the arguments are too long to show on an approval card (${MAX_APPROVAL_ARGUMENTS_CHARACTERS} characters).`,
            );
          }
          await api.commit(async (tx) => {
            const card = await tx.doc(ApprovalSummaryDoc, api.taskId);
            card.summary = summaryOf(permission);
            card.reason = permission.reason;
            card.reasonCode = permission.reasonCode;
            card.service = { ...permission.service };
          }, context);
          const step = await awaitApproval(api, context);
          if (step.kind === "park") return step.park;
          throw new Error("Not done: the owner's approval could not be asked for.");
        }
        case "run":
          if (declared.kind === "open") await forgetUnseen(api, [declared.address], context);
          else if (declared.kind === "read") {
            const { urls } = namedAddresses(declared.mentions, declared.schema);
            if (urls.length > 0)
              await forgetUnseen(
                api,
                urls.map(({ href }) => href),
                context,
              );
          }
          break;
        case "own":
          break;
        default: {
          const _: never = permission;
          return refusal("Not done: MiPi could not decide whether this may run.");
        }
      }
      decided.set(api, permission);
      return tool.execute(args, api, context);
    }
    // Woken from a card. A tool that still asks for itself reads the owner's answer itself.
    if (tool.approval !== undefined) return tool.execute(args, api, context);
    // Core's own card, or one from the build before an upgrade: its answer still counts.
    const step = await awaitApproval(api, context);
    switch (step.kind) {
      case "approved":
        decided.set(api, { kind: "run", approved: true });
        return tool.execute(args, api, context);
      case "refused": {
        // In the Vault's audit, as every denial of one of its items is.
        const declared = await action(given, api, context);
        const item =
          declared.kind === "read"
            ? declared.vaultItem
            : declared.kind === "change"
              ? declared.terms?.vaultItem
              : undefined;
        if (item !== undefined) {
          await boundVault(api.registry)?.recordDenied(
            { secretId: item.secretId, intent: "change", method: "POST", url: item.url },
            { conversationId: api.conversationId, tool: item.auditTool },
            step.reason === "denied" ? "Denied by the owner." : EXPIRED_TEXT,
          );
        }
        return step.result;
      }
      case "park":
        return step.park;
      default: {
        const _: never = step;
        throw new Error("Unknown approval step");
      }
    }
  };
  // Not a registration of its own: the map (`scripts/ts-extract.ts`) lists the tool where it is written.
  return Object.assign({}, tool, { execute });
}

/** A Pi Durable extension with core's decision in front of each tool that declares its action. */
export function withPermissions(extension: Extension): Extension {
  const tools: readonly ToolRegistration[] = extension.tools ?? [];
  // Unchanged where no tool declares one, so what is bound to the object itself still finds it.
  return tools.some(({ action }) => action !== undefined)
    ? { ...extension, tools: tools.map(withDecision) }
    : extension;
}

/** `withPermissions` for a MiPi extension: its Pi Durable part and its helpers. */
export const mipiWithPermissions = (extension: MipiExtension): MipiExtension => ({
  ...extension,
  ...(extension.pi === undefined ? {} : { pi: withPermissions(extension.pi) }),
  ...(extension.helpers === undefined ? {} : { helpers: extension.helpers.map(withPermissions) }),
});
