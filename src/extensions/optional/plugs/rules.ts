/**
 * Two checks `plug_call` makes before anything is sent (MIPI-139): the arguments against the tool's cached input
 * schema (the plain cases only: an object, its required properties, and their primitive types; the server checks the
 * rest), and whether the owner's allow rules cover the call. A server's hints (`readOnlyHint`) are never trusted: only
 * the owner's rules let a call go without a card.
 */
import type { DefaultPermission, PlugAllowRule, PlugPermission } from "./state.ts";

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
      (name): name is string => typeof name === "string" && given[name] === undefined,
    );
    if (missing.length > 0)
      return `missing required argument${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`;
  }
  if (schema.properties !== null && typeof schema.properties === "object") {
    const properties = schema.properties as Record<string, Schema>;
    for (const [name, value] of Object.entries(given)) {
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
 * Whether the owner's rules let this call go without a card (on a clean turn: the caller checks the turn). Under the
 * global "Always ask", nothing does. Otherwise the plug's own setting: ask, allow every tool, or allow the tools and
 * argument values its rules name. A rule on an argument matches only a string value it lists.
 */
export function rulesAllow(
  defaultPermission: DefaultPermission,
  permission: PlugPermission,
  rules: readonly PlugAllowRule[],
  tool: string,
  args: unknown,
): boolean {
  if (defaultPermission === "ask") return false;
  switch (permission) {
    case "ask":
      return false;
    case "allow-all":
      return true;
    case "allow-selected": {
      const given =
        args !== null && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {};
      return rules.some((rule) => {
        if (rule.tool !== tool) return false;
        switch (rule.kind) {
          case "tool":
            return true;
          case "arg": {
            const value = given[rule.argument];
            return typeof value === "string" && rule.values.includes(value);
          }
          default: {
            const _: never = rule;
            return false;
          }
        }
      });
    }
    default: {
      const _: never = permission;
      return false;
    }
  }
}
