/**
 * The composition root's agent (COD-208, COD-210, COD-212): core plus the built-in and optional extensions, the doors' registrations and the
 * profile table. Only this file and `agent-do.ts` in `src/agent/` may import from `src/extensions/` or `src/doors/`
 * (lint-enforced). Tests open the agent through here, and a test that needs fewer extensions passes its own list
 * (`extensions: []` opens bare core).
 */
import type { HarnessOptions } from "./pi/durable.ts";
import { type AgentComposition, composeAgent, type HarnessConfig } from "./harness.ts";
import { BUILT_IN_EXTENSIONS } from "../extensions/builtins.ts";
import { OPTIONAL_EXTENSIONS } from "../extensions/optional.ts";
import { DOORS, doorsWithWebPush } from "../doors/index.ts";
import { PROFILE_TABLE } from "../extensions/profiles.ts";

export type AgentConfig = Omit<HarnessConfig, "extensions" | "profiles" | "doors"> &
  Partial<Pick<HarnessConfig, "extensions" | "profiles" | "doors">> & {
    readonly webPushEnabled?: () => boolean | Promise<boolean>;
  };

/** The agent with MiPi's built-in and optional extensions, unless `config.extensions` says otherwise. */
export function composeMipi({ webPushEnabled, ...config }: AgentConfig = {}): AgentComposition {
  return composeAgent({
    ...config,
    extensions: config.extensions ?? [...BUILT_IN_EXTENSIONS, ...OPTIONAL_EXTENSIONS],
    doors:
      config.doors ?? (webPushEnabled === undefined ? DOORS : doorsWithWebPush(webPushEnabled)),
    profiles: config.profiles ?? PROFILE_TABLE,
  });
}

/** Pi Durable's options for the composed agent. */
export function createHarnessOptions(config: AgentConfig = {}): HarnessOptions {
  return composeMipi(config).options;
}
