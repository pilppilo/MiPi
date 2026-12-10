/**
 * Two checks `plug_call` makes before anything is sent (MIPI-139): the arguments against the tool's cached input
 * schema (the plain cases only: an object, its required properties, and their primitive types; the server checks the
 * rest), and what the owner set for the tool: allow, ask or block.
 */
import type { PlugConfig, ToolPermission } from "./state.ts";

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
  return Object.hasOwn(plug.toolPermissions, tool) ? plug.toolPermissions[tool]! : plug.permission;
}
