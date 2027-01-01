// Adapted from @juicesharp/rpiv-todo 2.16.0 tool/normalize-params.ts, MIT © 2026 juicesharp (see LICENSES/rpiv-todo.txt)
/**
 * Some models, mostly cheaper ones, send a nested list as a JSON string: `entries` itself, or its steps. This undoes
 * that before the arguments are checked. Only a string where a list or a step belongs is read, and only when it holds
 * one; anything else goes on unchanged, so the check still names what is really wrong.
 */
export function preparePlanArguments(args: unknown): unknown {
  if (!isRecord(args) || args["entries"] === undefined) return args;
  const entries = decoded(args["entries"], Array.isArray);
  if (!Array.isArray(entries)) return args;
  return { ...args, entries: entries.map((entry) => decoded(entry, isRecord)) };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What a JSON string holds, when it is what belongs there; otherwise the value as it came. */
function decoded(value: unknown, belongs: (parsed: unknown) => boolean): unknown {
  if (typeof value !== "string") return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return belongs(parsed) ? parsed : value;
  } catch {
    return value;
  }
}
