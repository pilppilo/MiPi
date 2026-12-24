/**
 * Whether a tool call runs (MIPI-198): the one place that decides. A tool only declares what a call does (`action` on
 * its registration: it reads, or it changes something). `composeAgent` wraps every tool that declares it, so the
 * decision is made here, before the tool's own code, and a protection can change without touching a tool.
 *
 * A wrapper and not a `beforeTool` hook: a hook's api can't commit, and a decision will have to (an action held for the
 * owner, what a check cost).
 *
 * What it decides today (MIPI-199):
 *
 * - A read runs, whoever started the turn, whatever the chat read and whatever private data it holds. What the read
 *   brings back is still marked as outside content, and as private data where it is.
 * - A read whose arguments name a web address is left to the tool, and so is a change: both still ask as they did
 *   before, until the address rule (MIPI-202) and the action check (MIPI-201, MIPI-203) decide them here.
 *
 * Core code: it names no tool, door or extension.
 */
import { awaitApproval } from "./approvals.ts";
import type { MipiExtension } from "./extensions.ts";
import type { CallAction, Extension, ToolExecutionApi, ToolRegistration } from "./pi/durable.ts";

export type Permission =
  /** Core let the call run: the tool asks nobody and weighs nothing. */
  | { readonly kind: "run" }
  /** Not decided here yet: the tool asks for itself. Goes with the last tool that does (MIPI-203). */
  | { readonly kind: "own" };

const RUN: Permission = { kind: "run" };
const OWN: Permission = { kind: "own" };

export function decide(action: CallAction): Permission {
  switch (action.kind) {
    case "read":
      return action.namesAddress === true ? OWN : RUN;
    case "change":
      return OWN;
    default: {
      const _: never = action;
      return OWN;
    }
  }
}

/** Kept beside the call's own api object, so nothing but this file can say that a call was let through. */
const decided = new WeakMap<object, Permission>();

/** What was decided for the running call. `own` when nothing was: a tool run without the wrapper asks for itself. */
export const permissionOf = (api: ToolExecutionApi): Permission => decided.get(api) ?? OWN;

function withDecision(tool: ToolRegistration): ToolRegistration {
  const { action } = tool;
  if (action === undefined) return tool;
  const execute: ToolRegistration["execute"] = async (args, api, context) => {
    if (api.wake === undefined) {
      decided.set(api, decide(await action(args as Parameters<typeof action>[0], api, context)));
      return tool.execute(args, api, context);
    }
    // Woken from a card. A tool that still asks for itself reads the owner's answer itself.
    if (tool.approval !== undefined) return tool.execute(args, api, context);
    // This one no longer asks: the card is from the build before the upgrade, and its answer still counts.
    const step = await awaitApproval(api, context);
    switch (step.kind) {
      case "approved":
        decided.set(api, RUN);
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
