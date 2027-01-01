/**
 * Two checks `plug_call` makes before anything is sent (MIPI-139): the arguments against the tool's cached input
 * schema (the plain cases only: an object, its required properties, and their primitive types; the server checks the
 * rest), and what the owner set for the tool: allow, ask or block. And the private-data lock as plugs weigh it
 * (MIPI-154): one decision both `plug_list` and `plug_call` read, so the list never promises what the call refuses.
 */
import type { PrivateOriginEntry, PrivateOriginSource } from "../../../agent/egress-lock.ts";
import {
  type AskFacts,
  type CallTarget,
  entryGoes,
  heldEntries,
  type VaultAskReason,
} from "../../../agent/vault-policy.ts";
import { toolSettingOf, trustOf } from "../../../lib/plugs.ts";
import { type PlugConfig, plugHost, type ToolPermission } from "./state.ts";

type Schema = {
  readonly type?: unknown;
  readonly required?: unknown;
  readonly properties?: unknown;
};

const typeOf = (value: unknown): string =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : Number.isInteger(value)
        ? "integer"
        : typeof value;

const fits = (value: unknown, type: unknown): boolean => {
  const types = Array.isArray(type) ? type : [type];
  if (types.length === 0 || types.some((one) => typeof one !== "string")) return true;
  const actual = typeOf(value);
  return types.some((one) => one === actual || (one === "number" && actual === "integer"));
};

/** Why the arguments don't fit the tool's schema, or undefined when they do (as far as MiPi checks). */
export function argumentProblem(schemaText: string, args: unknown): string | undefined {
  let schema: Schema;
  try {
    schema = JSON.parse(schemaText) as Schema;
  } catch {
    return undefined;
  }
  if (schema === null || typeof schema !== "object") return undefined;
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return "the arguments must be an object";
  }
  const given = args as Record<string, unknown>;
  if (Array.isArray(schema.required)) {
    const missing = schema.required.filter(
      (name): name is string =>
        typeof name === "string" && (!Object.hasOwn(given, name) || given[name] === undefined),
    );
    if (missing.length > 0)
      return `missing required argument${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`;
  }
  if (schema.properties !== null && typeof schema.properties === "object") {
    const properties = schema.properties as Record<string, Schema>;
    for (const [name, value] of Object.entries(given)) {
      // Own properties only: an argument named "toString" or "__proto__" isn't in every schema.
      if (!Object.hasOwn(properties, name)) continue;
      const property = properties[name];
      if (property === undefined || property === null || typeof property !== "object") continue;
      if (property.type !== undefined && !fits(value, property.type)) {
        return `argument ${name} must be ${Array.isArray(property.type) ? property.type.join(" or ") : String(property.type)}`;
      }
    }
  }
  return undefined;
}

/**
 * What the owner set for a tool: its own setting, or the plug's default. A server's hints (`readOnlyHint`) never count.
 */
export function toolPermission(
  plug: Pick<PlugConfig, "permission" | "toolPermissions">,
  tool: string,
): ToolPermission {
  return toolSettingOf(plug, tool);
}

// ---- The private-data lock for plugs (MIPI-154) ----

/** The group a plug set to "My service" records its answers in: only plugs still set so may take them. */
export const OWNER_SERVICE_GROUP = "owner-service";

/** Who stands behind the running turn, as plugs weigh it. */
export type PlugTurn = "owner" | "owner-automated" | "external";

/** The turn from the vault's facts: external first (fails closed), then the owner's own automation, then the owner. */
export const turnOf = (facts: Pick<AskFacts, "externalInput" | "nonOwnerInput">): PlugTurn =>
  facts.externalInput ? "external" : facts.nonOwnerInput ? "owner-automated" : "owner";

/**
 * Why a plug call asks the owner, most urgent first (`REASON_RANK`): so a security reason is never hidden behind a
 * routine one.
 */
export type PlugAskReason =
  | "external-turn"
  | "external-turn-outside-content"
  | "data-going-outside"
  | "non-plug-source"
  | "vault-always-ask"
  | "vault-first-use"
  | "vault-shared-name"
  | "vault-cross-host"
  | "vault-untrusted-run"
  | "vault-non-owner-input"
  | "vault-automated"
  | "tool-ask-first";

const REASON_RANK = (reason: PlugAskReason): number => {
  switch (reason) {
    case "external-turn":
    case "external-turn-outside-content":
      return 0;
    case "data-going-outside":
      return 1;
    case "non-plug-source":
      return 2;
    case "vault-always-ask":
    case "vault-first-use":
    case "vault-shared-name":
    case "vault-cross-host":
    case "vault-untrusted-run":
    case "vault-non-owner-input":
    case "vault-automated":
      return 3;
    case "tool-ask-first":
      return 4;
    default: {
      const _: never = reason;
      return 0;
    }
  }
};

/** The more urgent of two reasons. */
export const firstReason = (a: PlugAskReason, b: PlugAskReason): PlugAskReason =>
  REASON_RANK(b) < REASON_RANK(a) ? b : a;

/** The Vault's own reason as a card's. A change the caller didn't allow is the tool's Ask first. */
export function vaultReason(reason: VaultAskReason | undefined): PlugAskReason {
  switch (reason) {
    case undefined:
    case "always-ask":
      return "vault-always-ask";
    case "first-use":
      return "vault-first-use";
    case "shared-name":
      return "vault-shared-name";
    case "cross-host":
      return "vault-cross-host";
    case "untrusted-run":
      return "vault-untrusted-run";
    case "non-owner-input":
      return "vault-non-owner-input";
    case "automated":
      return "vault-automated";
    case "not-allowlisted":
      return "tool-ask-first";
    default: {
      const _: never = reason;
      return "vault-always-ask";
    }
  }
}

type TrustedPlug = Pick<PlugConfig, "id" | "url" | "auth" | "trust">;

/**
 * Where a plug's answer is recorded as coming from, or undefined when it isn't private data: a public plug (no
 * sign-in) or one set to public results only. Read when the answer arrives, so a later trust change never frees it.
 */
export function plugOriginSource(plug: TrustedPlug): PrivateOriginSource | undefined {
  if (plug.auth.kind === "none") return undefined;
  const trust = trustOf(plug);
  if (trust === "public") return undefined;
  return trust === "mine"
    ? { sourceId: plug.id, shareGroup: OWNER_SERVICE_GROUP }
    : { sourceId: plug.id };
}

/** Which held data a call to `plug` may carry, with every plug as it stands now. */
export function callTargetOf(plug: TrustedPlug, plugs: readonly TrustedPlug[]): CallTarget {
  return trustOf(plug) === "mine"
    ? {
        targetSourceId: plug.id,
        sharePolicy: {
          shareGroup: OWNER_SERVICE_GROUP,
          eligibleSources: plugs
            .filter((one) => trustOf(one) === "mine")
            .map((one) => ({ host: plugHost(one), sourceId: one.id })),
        },
      }
    : { targetSourceId: plug.id };
}

/** What the plugs' lock decides for one call. */
export type PlugDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "block" }
  /** `hosts`: the held hosts the reason is about, for the card. */
  | { readonly kind: "ask"; readonly reason: PlugAskReason; readonly hosts: readonly string[] }
  | { readonly kind: "refuse"; readonly hosts: readonly string[] };

const hostsIn = (entries: readonly PrivateOriginEntry[]): string[] =>
  [...new Set(entries.map(({ host }) => host))].sort();

/**
 * The one policy `plug_list` and `plug_call` share (MIPI-154). Blocked first. On the owner's turn, or one the owner set
 * up (a reminder, a sign-in's return), Allow runs whatever private data the chat holds (MIPI-233), and Ask first asks,
 * naming the held data the destination may not take where there is some: data going to an outside or public plug, or
 * data from a source that can't be shared (a Vault item, an outside plug, one no longer the owner's) going to one of
 * the owner's services. On an external turn (the relay,
 * also through a bot, or anything not registered as the owner's) with no private data, the tool's setting stands, but Allow
 * still asks while the chat can see outside content (MIPI-201): a page one bot read could otherwise write through
 * another's allowed plug. With only data the owner's service may take, it asks; with anything else it is refused.
 *
 * The Vault's own "Always ask" on a signed-in plug's item (`vaultAlwaysAsk`) asks where the call would run or ask only
 * for Ask first. `plug_call` folds in any other reason the Vault gives when it sends.
 */
export function plugDecision(input: {
  readonly plug: TrustedPlug & Pick<PlugConfig, "permission" | "toolPermissions">;
  readonly tool: string;
  readonly plugs: readonly TrustedPlug[];
  readonly facts: Pick<
    AskFacts,
    "untrustedRun" | "externalInput" | "nonOwnerInput" | "privateOrigins" | "privateOriginEntries"
  >;
  /** The plug signs in with a Vault item set to "Always ask". */
  readonly vaultAlwaysAsk?: boolean;
}): PlugDecision {
  const { plug, tool, plugs, facts } = input;
  const permission = toolPermission(plug, tool);
  if (permission === "block") return { kind: "block" };
  const target = plugHost(plug);
  const call = callTargetOf(plug, plugs);
  const held = heldEntries(facts);
  const blocking = held.filter((entry) => !entryGoes(entry, target, call));
  const mine = trustOf(plug) === "mine";
  const ownSetting = (): PlugDecision =>
    input.vaultAlwaysAsk === true
      ? { kind: "ask", reason: "vault-always-ask", hosts: [] }
      : permission === "ask"
        ? { kind: "ask", reason: "tool-ask-first", hosts: [] }
        : { kind: "allow" };
  const turn = turnOf(facts);
  switch (turn) {
    case "external":
      if (held.length === 0) {
        const own = ownSetting();
        return own.kind === "allow" && facts.untrustedRun
          ? { kind: "ask", reason: "external-turn-outside-content", hosts: [] }
          : own;
      }
      return mine && blocking.length === 0
        ? { kind: "ask", reason: "external-turn", hosts: hostsIn(held) }
        : { kind: "refuse", hosts: hostsIn(held) };
    case "owner":
    case "owner-automated":
      // The owner's Allow stands over the lock on their own turns (MIPI-233); `askReason` does the same for the Vault.
      if (permission !== "allow" && blocking.length > 0) {
        return {
          kind: "ask",
          reason: mine ? "non-plug-source" : "data-going-outside",
          hosts: hostsIn(blocking),
        };
      }
      return ownSetting();
    default: {
      const _: never = turn;
      return { kind: "refuse", hosts: hostsIn(held) };
    }
  }
}
