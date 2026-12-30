/** What every deploy applies from `wrangler.jsonc`, per lane, as Wrangler itself resolves it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";

const config = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));

for (const [name, env] of [
  ["mipi", undefined],
  ["mipi-staging", "staging"],
] as const) {
  test(`${name} deploys with preview URLs off and its workers.dev address on (MIPI-173)`, () => {
    const lane = unstable_readConfig({ config, env });
    for (const key of ["MIPI_AGENT_ID", "MIPI_OWNER", "MIPI_TIMEZONE"])
      assert.equal(lane.vars?.[key], undefined);
    assert.equal(lane.name, name);
    // Left out, deploys have turned previews back on, outside Cloudflare Access.
    assert.equal(lane.preview_urls, false);
    // Left out, workers.dev is on for a Worker with no routes.
    assert.notEqual(lane.workers_dev, false);
    assert.deepEqual(lane.routes ?? [], []);
  });
}
