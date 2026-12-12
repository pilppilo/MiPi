/**
 * Fails when a changeset writes its one-way warning some other way than the exact `**One-way:**` marker (for example
 * `**One-way (staging):**`), which the release notes and the rollback check would miss. Part of `pnpm check`.
 *
 *   node scripts/check-changesets.ts
 */
import { readChangesets } from "./changesets.ts";
import { malformedOneWayMarkers, ONE_WAY_MARKER } from "./release-notes.ts";

let problems = 0;
for (const { name, body } of readChangesets()) {
  for (const marker of malformedOneWayMarkers(body)) {
    console.error(`.changeset/${name}: "${marker}…" isn't the exact ${ONE_WAY_MARKER} marker.`);
    problems += 1;
  }
}
if (problems > 0) {
  console.error(
    `Write one-way warnings as "> ${ONE_WAY_MARKER} …" so the release notes and the rollback check see them.`,
  );
  process.exit(1);
}
