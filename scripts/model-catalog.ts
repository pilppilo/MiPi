/**
 * The built-in model catalog pin (MIPI-105): `test/fixtures/model-catalog.json` lists every built-in provider's catalog
 * model, and `test/retired-models.test.ts` fails when pi-ai's catalog differs. A model pi-ai removes is moved off at the
 * next open (`replaceRetiredModels`), so an upgrade names what it removed in its changeset, then re-pins.
 *
 *   node scripts/model-catalog.ts          prints what the installed pi-ai removed and added against the pin
 *   node scripts/model-catalog.ts --write  re-pins to the installed pi-ai
 */
import { readFileSync, writeFileSync } from "node:fs";
import { builtinCatalogIds } from "../src/agent/pi/models.ts";

const PIN = "test/fixtures/model-catalog.json";

const pinned = JSON.parse(readFileSync(PIN, "utf8")) as string[];
const current = builtinCatalogIds();
const removed = pinned.filter((id) => !current.includes(id));
const added = current.filter((id) => !pinned.includes(id));

if (process.argv.includes("--write")) {
  writeFileSync(PIN, JSON.stringify(current, null, 2) + "\n");
  console.log(
    `Pinned ${current.length} catalog models (${removed.length} removed, ${added.length} added).`,
  );
} else if (removed.length === 0 && added.length === 0) {
  console.log(`The built-in model catalog is unchanged (${current.length} models).`);
} else {
  if (removed.length > 0) {
    console.log(
      `Removed (chats on these move to the default at the next open; name them in the changeset):\n  ${removed.join("\n  ")}`,
    );
  }
  if (added.length > 0) console.log(`Added:\n  ${added.join("\n  ")}`);
  console.log(`Then: node scripts/model-catalog.ts --write`);
}
