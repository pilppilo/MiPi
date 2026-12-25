/**
 * Two checks `plug_call` makes before anything is sent (MIPI-139): the arguments against the tool's cached input
 * schema (the plain cases only: an object, its required properties, and their primitive types; the server checks the
 * rest), and what the owner set for the tool: allow, ask or block. And what a plug tells core about the private data it
 * may take (MIPI-154): core weighs it (`src/agent/change-rule.ts`), for `plug_list` and `plug_call` alike, so the list
 * never promises what the call won't do.
 */
import type { PrivateOriginSource } from "../../../agent/egress-lock.ts";
import type { CallArguments, ChangeTerms } from "../../../agent/pi/durable.ts";
import type { CallTarget } from "../../../agent/vault-policy.ts";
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

/** What core weighs a change to one of a plug's tools by (`src/agent/change-rule.ts`), with every plug as it stands now. */
export function changeTerms(
  plug: TrustedPlug & Pick<PlugConfig, "name" | "permission" | "toolPermissions">,
  tool: string,
  plugs: readonly TrustedPlug[],
  given: CallArguments = {},
): ChangeTerms {
  return {
    setting: toolPermission(plug, tool),
    service: { name: plug.name, tool },
    host: plugHost(plug),
    target: callTargetOf(plug, plugs),
    ownService: trustOf(plug) === "mine",
    given,
  };
}
