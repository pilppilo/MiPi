/** The plug checks of one build, in a Node process of their own: `node bench/plug-sample.ts <spec as JSON>`. */
import { writeFile } from "node:fs/promises";
import { checkPlugs, type CheckSpec } from "./plug-checks.ts";

const spec = JSON.parse(process.argv[2]!) as CheckSpec;
await writeFile(spec.out, JSON.stringify(await checkPlugs(spec.dist)));
process.exit(0);
