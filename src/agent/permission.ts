/**
 * Whether a tool call runs (MIPI-198): the one place that decides. A tool only declares what a call does (`action` on
 * its registration: it reads, or it changes something). `composeAgent` wraps every tool that declares it, so the
 * decision is made here, before the tool's own code, and a protection can change without touching a tool.
 *
 * A wrapper and not a `beforeTool` hook: a hook's api can't commit, and a decision will have to (an action held for the
 * owner, what a check cost).
 *
 * What it decides today (MIPI-199, MIPI-202):
 *
 * - A read runs, whoever started the turn, whatever the chat read and whatever private data it holds. What the read
 *   brings back is still marked as outside content, and as private data where it is.
 * - The address rule: while the chat holds private data (`egress-lock.ts`), a call that opens a web address, or a read
 *   whose arguments name one, runs only if MiPi has already seen that address (`seen-addresses.ts`). Any other is
 *   refused, since the bot could have put the data in it. In a chat with no private data, every address is fine.
 * - A step on a page that is already open runs.
 * - What changes only the chat's own state (`local`, MIPI-174) runs. `test/permission.test.ts` pins which tools say so.
 * - What reads how the owner set MiPi up (`settings`, MIPI-237) runs only on the owner's own run, a reminder's included
 *   (`ownersRun`): the relay, work it passed on, a mixed run and an unknown origin are refused.
 * - A change is left to the tool, which still asks as it did before, until MIPI-201 and MIPI-203 decide it here.
 *
 * Core code: it names no tool, door or extension.
 */
import { namedAddresses, type NamedAddresses } from "../lib/web-address.ts";
import { awaitApproval } from "./approvals.ts";
import { connectorsOf } from "./connectors.ts";
import { readOrigins } from "./egress-lock.ts";
import type { MipiExtension } from "./extensions.ts";
import { ownersRun } from "./origin.ts";
import { refusedUrl } from "./outbound.ts";
import type {
  CallAction,
  Extension,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "./pi/durable.ts";
import { addressSourcesOf, allSeen } from "./seen-addresses.ts";

export type Permission =
  /**
   * Core let the call run: the tool asks nobody and weighs nothing. `approved`: because the owner said yes to it, so a
   * redirect may not take it to another site than the one they saw.
   */
  | { readonly kind: "run"; readonly approved?: true }
  /** Refused: the tool isn't called, and the bot is told why. */
  | { readonly kind: "refuse"; readonly reason: string }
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

/** What the bot is told when someone else's turn asks how the owner set MiPi up. */
export const NOT_OWNERS_SETTINGS =
  "Not looked up: how this MiPi is set up is only for work the owner started. Say that you can't tell from here, and don't guess.";

/**
 * The decision. `mayOpen` says whether these addresses may be opened from this chat: it is asked only about a call that
 * names one. `ownersOwn` says whether the running turn is the owner's: asked only where that decides, and no unless told.
 */
export async function decide(
  action: CallAction,
  mayOpen: (named: NamedAddresses) => Promise<boolean>,
  ownersOwn: () => Promise<boolean> = async () => false,
): Promise<Permission> {
  switch (action.kind) {
    case "read": {
      const named = namedAddresses(action.mentions, action.schema);
      if (named.urls.length === 0 && !named.unclear) return RUN;
      return (await mayOpen(named)) ? RUN : { kind: "refuse", reason: UNSEEN_ADDRESS_IN_ARGUMENTS };
    }
    case "open": {
      const url = URL.parse(action.address);
      // Not an address: the tool says so, and can't open it either.
      if (url === null) return RUN;
      const unclear = url.username !== "" || url.password !== "";
      if (await mayOpen({ urls: [url], unclear })) return RUN;
      // Searching for it wouldn't help where it can never be opened.
      const never = refusedUrl(url);
      return {
        kind: "refuse",
        reason: never === undefined ? UNSEEN_ADDRESS : `Not opened: ${never}.`,
      };
    }
    case "step":
    case "local":
      return RUN;
    case "settings":
      return (await ownersOwn()) ? RUN : { kind: "refuse", reason: NOT_OWNERS_SETTINGS };
    case "change":
      return OWN;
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

/** Whether the running turn is the owner's own, or something they set up. Fails closed (`ownersRun`). */
const ownersTurn =
  (api: ToolExecutionApi, context: Parameters<ToolExecutionApi["commit"]>[1]) =>
  (): Promise<boolean> =>
    api.commit(
      async (tx) =>
        ownersRun(await connectorsOf(api.registry).origins.runInputs(tx, api.conversationId)),
      context,
    );

const refusal = (reason: string): ToolExecutionResult => ({
  output: [{ type: "text", text: reason }],
  isError: true,
});

/** Kept beside the call's own api object, so nothing but this file can say that a call was let through. */
const decided = new WeakMap<object, Permission>();

/** What was decided for the running call. `own` when nothing was: a tool run without the wrapper asks for itself. */
export const permissionOf = (api: ToolExecutionApi): Permission => decided.get(api) ?? OWN;

function withDecision(tool: ToolRegistration): ToolRegistration {
  const { action } = tool;
  if (action === undefined) return tool;
  const execute: ToolRegistration["execute"] = async (args, api, context) => {
    if (api.wake === undefined) {
      const permission = await decide(
        await action(args as Parameters<typeof action>[0], api, context),
        addressRule(api, context),
        ownersTurn(api, context),
      );
      if (permission.kind === "refuse") return refusal(permission.reason);
      decided.set(api, permission);
      return tool.execute(args, api, context);
    }
    // Woken from a card. A tool that still asks for itself reads the owner's answer itself.
    if (tool.approval !== undefined) return tool.execute(args, api, context);
    // This one no longer asks: the card is from the build before the upgrade, and its answer still counts.
    const step = await awaitApproval(api, context);
    switch (step.kind) {
      case "approved":
        decided.set(api, { kind: "run", approved: true });
        return tool.execute(args, api, context);
      case "refused":
        return step.result;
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
