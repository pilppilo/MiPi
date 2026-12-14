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
import { publicRoutePaths } from "./routes.ts";
import { edgeGateways } from "./gateways.ts";
import { type BrowserLiveView, createBrowserBackends, type ReadBinding } from "./browser.ts";

// The cloud sandbox's container class (MIPI-25), from the optional list: the Worker exports it from here, since only
// the composition root reaches the extensions.
export { MipiSandbox } from "../extensions/optional.ts";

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

/**
 * Every public path the installed extensions' routes declare (MIPI-148): the Worker sends a read of one to the agent
 * before it checks a sign-in, so it needs them without naming an extension. The agent serves one only while its
 * extension is active.
 */
export const PUBLIC_EXTENSION_PATHS: ReadonlySet<string> = publicRoutePaths(
  [...BUILT_IN_EXTENSIONS, ...OPTIONAL_EXTENSIONS].flatMap(({ name, routes }) =>
    (routes ?? []).map((registration) => ({ owner: name, registration })),
  ),
);

/**
 * The edge of the gateway whose prefix a path is under (MIPI-153), for the Worker: it runs before any sign-in, so the
 * Worker needs it without naming an extension. The agent serves what it forwards only while its extension is active.
 */
export const EDGE_GATEWAY = edgeGateways(
  [...BUILT_IN_EXTENSIONS, ...OPTIONAL_EXTENSIONS].flatMap(({ name, gateways }) =>
    (gateways ?? []).map((registration) => ({ owner: name, registration })),
  ),
);

/**
 * The Live View of the lane's browser backend `id`, for the Worker's `/api/browser/view/` route (MIPI-118 PR 3b): the
 * Worker serves it straight from the backend, without the agent in between, and names no backend itself. Undefined
 * when no backend of that id runs on this lane or it has no Live View. The agent says which id may be served.
 */
export function laneLiveView(readBinding: ReadBinding, id: string): BrowserLiveView | undefined {
  const registrations = [...BUILT_IN_EXTENSIONS, ...OPTIONAL_EXTENSIONS].flatMap((extension) =>
    (extension.browserBackends ?? []).map((registration) => ({
      owner: extension.name,
      registration,
    })),
  );
  return createBrowserBackends(registrations, readBinding).all.find((backend) => backend.id === id)
    ?.liveView;
}
