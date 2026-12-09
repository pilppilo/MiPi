import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("client choices use the in-app menu", () => {
  const client = "src/client";
  const selects = readdirSync(client, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".tsx"))
    .filter((path) => /<select\b/.test(readFileSync(join(client, path), "utf8")));
  assert.deepEqual(selects, []);
});
