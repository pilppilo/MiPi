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
    open: async (url) => unwrap(await sandbox().browserOpen(url)),
    snapshot: async (maxChars) => unwrap(await sandbox().browserSnapshot(maxChars)),
    click: async (ref) => unwrap(await sandbox().browserClick(ref)),
    type: async (ref, text, submit) => unwrap(await sandbox().browserType(ref, text, submit)),
    screenshot: async (maxBytes) => ({
      mimeType: "image/jpeg",
      ...unwrap(await sandbox().browserScreenshot(maxBytes)),
    }),
    blank: async () => {
      unwrap(await sandbox().browserBlank());
    },
  };
}

export const sandboxBrowserBackend: BrowserBackendRegistration = {
  id: SANDBOX_BACKEND_ID,
  create(readBinding: ReadBinding): BrowserBackend | undefined {
    const namespace = namespaceOf(readBinding("SANDBOX"));
    const owner = readBinding("MIPI_OWNER");
    if (namespace === undefined || typeof owner !== "string" || owner === "") return undefined;
    // One sandbox per owner (MIPI-25): one container at a time until the meter and its cap land (PR 3b).
    return {
      id: SANDBOX_BACKEND_ID,
      label: "Cloud browser",
      driver: sandboxDriver(() => namespace.getByName(owner)),
    };
  },
};
