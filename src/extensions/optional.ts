/**
 * The optional extensions this build adds after the built-in ones (COD-212). Like `builtins.ts`, the list sits above
 * the extensions, so `scripts/check-boundaries.ts` doesn't read it as one.
 */
import type { MipiExtension } from "../agent/extensions.ts";
import { bitwardenExtension } from "./optional/bitwarden/index.ts";
import { cloudflareSandboxExtension } from "./optional/cloudflare-sandbox/index.ts";
import { computersExtension } from "./optional/computers/index.ts";
import { opencodeGoExtension } from "./optional/opencode-go/index.ts";
import { plugsExtension } from "./optional/plugs/index.ts";
import { webSearchExtension } from "./optional/web-search/index.ts";

/** The cloud sandbox's container class (MIPI-25): a Durable Object the Worker must export. */
export { MipiSandbox } from "./optional/cloudflare-sandbox/sandbox-do.ts";

export const OPTIONAL_EXTENSIONS: readonly MipiExtension[] = [
  opencodeGoExtension,
  bitwardenExtension,
  plugsExtension,
  webSearchExtension,
  cloudflareSandboxExtension,
  computersExtension,
];
