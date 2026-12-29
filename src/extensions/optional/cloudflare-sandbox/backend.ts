import { agentObjectId } from "../../../lib/identity.ts";
/**
 * The cloud browser as a browser backend (MIPI-118): the seam's `BrowserDriver` over `MipiSandbox`'s RPC methods. The
 * tools check every address the browser lands on; the sandbox also blocks local addresses and its own ports with
 * Chromium's managed policy (`image/policy.json`).
 *
 * Off when the lane has no `SANDBOX` binding (production, a free-plan lane): the tools then refuse clearly.
 */
import {
  type BrowserBackend,
  type BrowserBackendRegistration,
  type BrowserDriver,
  BrowserError,
  type BrowserLifecycle,
  type BrowserLiveView,
  type ReadBinding,
} from "../../../agent/browser.ts";
import type { BrowserCall, SandboxBrowser } from "./browser-rpc.ts";

export const SANDBOX_BACKEND_ID = "sandbox";

/** The binding's shape, checked at the boundary: a Durable Object namespace with `getByName`. */
type SandboxNamespace = { getByName(name: string): SandboxBrowser };

function namespaceOf(value: unknown): SandboxNamespace | undefined {
  // A binding is a trust boundary of sorts: a lane may lack it or name something else.
  return typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>)["getByName"] === "function"
    ? (value as SandboxNamespace)
    : undefined;
}

const unwrap = <T>(call: BrowserCall<T>): T => {
  if (!call.ok) throw new BrowserError(call.reason);
  return call.value;
};

/** The driver over one sandbox's stub. The tools check where each call landed (`browser_*`, with MiPi's own hosts). */
export function sandboxDriver(sandbox: () => SandboxBrowser): BrowserDriver {
  return {
    page: async () => unwrap(await sandbox().browserPage()),
    open: async (url, screen) => unwrap(await sandbox().browserOpen(url, screen)),
    snapshot: async (maxChars) => unwrap(await sandbox().browserSnapshot(maxChars)),
    click: async (ref) => unwrap(await sandbox().browserClick(ref)),
    type: async (ref, text, submit) => unwrap(await sandbox().browserType(ref, text, submit)),
    screenshot: async (maxBytes) => ({
      mimeType: "image/jpeg",
      ...unwrap(await sandbox().browserScreenshot(maxBytes)),
    }),
    fillLogin: async (request) => unwrap(await sandbox().browserFillLogin(request)),
    blank: async () => {
      unwrap(await sandbox().browserBlank());
    },
  };
}

/** Starting, stopping and the container's runs, for Settings → Browser and the meter. */
export function sandboxLifecycle(
  sandbox: () => SandboxBrowser,
  profiles: boolean,
): BrowserLifecycle {
  return {
    status: () => sandbox().status(),
    start: (screen) => sandbox().start(screen),
    stop: () => sandbox().stop(),
    ...(profiles ? { clearProfile: () => sandbox().clearProfile() } : {}),
    runs: () => sandbox().runs(),
    acknowledge: (runIds) => sandbox().acknowledge(runIds),
  };
}

/** noVNC in the container, scaled to the viewer's screen, reconnecting on drops, its WebSocket under the same route. */
export function sandboxLiveView(sandbox: () => SandboxBrowser): BrowserLiveView {
  return {
    entry: (prefix, options) =>
      `${prefix}/vnc.html?path=${prefix.replace(/^\//, "")}/websockify&autoconnect=1&resize=scale&reconnect=1&show_dot=1${options?.viewOnly === true ? "&view_only=1" : ""}`,
    // noVNC's own "Show Keyboard" button, in a side bar that is easy to miss on a phone. It works only on a touch
    // screen, where it focuses noVNC's hidden text box (noVNC 1.3, Debian bookworm's package). The button is in the
    // page from the start, but noVNC wires it up only after loading its translations, and typing needs the
    // connection, so it counts as ready once noVNC marks the page connected.
    keyboard: { control: "noVNC_keyboard_button", readyClass: "noVNC_connected" },
    fetch: (request) => sandbox().fetch(request),
    viewOnly: () => sandbox().viewOnly(),
    allowInput: () => sandbox().allowInput(),
  };
}

export const sandboxBrowserBackend: BrowserBackendRegistration = {
  id: SANDBOX_BACKEND_ID,
  create(readBinding: ReadBinding): BrowserBackend | undefined {
    const namespace = namespaceOf(readBinding("SANDBOX"));
    if (namespace === undefined) return undefined;
    const owner = agentObjectId({
      MIPI_AGENT_ID: readBinding("MIPI_AGENT_ID"),
      MIPI_OWNER: readBinding("MIPI_OWNER"),
    });
    // One sandbox per owner (MIPI-25): one container at a time, so one browser at once.
    const sandbox = () => namespace.getByName(owner);
    return {
      id: SANDBOX_BACKEND_ID,
      label: "Cloud browser",
      driver: sandboxDriver(sandbox),
      lifecycle: sandboxLifecycle(sandbox, readBinding("BROWSER_PROFILES") != null),
      liveView: sandboxLiveView(sandbox),
    };
  },
};
