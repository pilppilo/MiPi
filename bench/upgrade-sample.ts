/** The upgrade and rollback checks, in a Node process of their own: `node bench/upgrade-sample.ts <spec as JSON>`. */
import { writeFile } from "node:fs/promises";
import { checkUpgrade, type UpgradeSpec } from "./upgrade-checks.ts";

const spec = JSON.parse(process.argv[2]!) as UpgradeSpec;
await writeFile(spec.out, JSON.stringify(await checkUpgrade(spec.base, spec.head)));
process.exit(0);
