import type { configure, Cursor, EntryRecord } from "./pi/durable.ts";

type Tx = Parameters<typeof configure>[0];
export const RAW_ENTRY_BATCH = 2;

/** Keep the caller's logical page and cursor, retaining only projections across SQLite reads. */
export async function projectedPage<T>(
  tx: Pick<Tx, "scanEntries">,
  query: Parameters<Tx["scanEntries"]>[0],
  limit: number,
  cursor: Cursor | undefined,
  project: (entry: EntryRecord) => T,
) {
  const items: T[] = [];
  do {
    const page = await tx.scanEntries(
      query,
      Math.min(RAW_ENTRY_BATCH, limit - items.length),
      cursor,
    );
    for (const entry of page.items) items.push(project(entry));
    cursor = page.next;
  } while (cursor !== undefined && items.length < limit);
  return { items, next: cursor };
}
