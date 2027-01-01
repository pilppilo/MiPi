/**
 * Whether a tool call that worked fixes one that failed before it (MIPI-239), read the same way by core, which tells
 * the owner of a reminder's failed tools, and by the web chat, which shows whether the reminder had anything to report.
 *
 * A bot that leaves an argument out is refused, and calls again with it: nobody needs to hear of that. A bot that can't
 * read one page and then reads another has still not read the first. All that tells the two apart is what was sent, so a
 * later call fixes a failure only when it keeps some of what was given, and nothing given in both has a different value.
 * A wrong value set right looks like another item, and stays a failure: telling once too often is better than hiding one.
 */

export type ToolAttempt = { readonly name: string; readonly args: unknown };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Whether two values are the same: the same list, in the same order, or records with the same fields in any order. */
function same(one: unknown, other: unknown): boolean {
  if (Array.isArray(one) && Array.isArray(other)) {
    return one.length === other.length && one.every((value, index) => same(value, other[index]));
  }
  if (isRecord(one) && isRecord(other)) {
    const names = Object.keys(one);
    return (
      names.length === Object.keys(other).length &&
      names.every((name) => Object.hasOwn(other, name) && same(one[name], other[name]))
    );
  }
  return one === other;
}

/**
 * Whether nothing named in both differs. Records are compared field by field, so an argument may come or go inside one.
 * Two that name nothing in common say nothing about each other, so they don't agree, unless one is empty.
 */
function agrees(failed: unknown, later: unknown): boolean {
  if (!isRecord(failed) || !isRecord(later)) return same(failed, later);
  const names = Object.keys(failed);
  const shared = names.filter((name) => Object.hasOwn(later, name));
  if (shared.length === 0) return names.length === 0 || Object.keys(later).length === 0;
  return shared.every((name) => agrees(failed[name], later[name]));
}

/** Whether `later`, a call that worked in a later round, is the failed one done right. */
export const fixes = (later: ToolAttempt, failed: ToolAttempt): boolean =>
  later.name === failed.name && agrees(failed.args, later.args);
