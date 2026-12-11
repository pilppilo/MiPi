/**
 * The cloud browser as a browser backend (MIPI-118): the seam's `BrowserDriver` over `MipiSandbox`'s RPC methods. It
 * runs in the agent, so it may use core's URL rules: every address the browser lands on (after an open, a click or a
 * submit) is checked with `refusedUrl`, and a page that ended up somewhere refused is left for `about:blank` before the
 * call fails. The sandbox itself blocks local addresses with Chromium's managed policy too (`image/policy.json`).
 *
 * Off when the lane has no `SANDBOX` binding (production, a free-plan lane): the tools then refuse clearly.
 */
import {
  type BrowserBackend,
  type BrowserBackendRegistration,
  type BrowserDriver,
  BrowserError,
  type BrowserPage,
  type ReadBinding,
} from "../../../agent/browser.ts";
import { refusedUrl } from "../../../agent/outbound.ts";
import type { BrowserCall, PageValue, SandboxBrowser } from "./browser-rpc.ts";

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

/** Why a landed address is refused, or undefined. `about:blank` is where the browser rests. */
export function landedRefusal(address: string): string | undefined {
  if (address === "" || address === "about:blank") return undefined;
  const url = URL.parse(address);
  if (url === null) return "it isn't a web address";
  return refusedUrl(url);
}

/** The driver over one sandbox's stub. */
export function sandboxDriver(sandbox: () => SandboxBrowser): BrowserDriver {
  const landed = async (call: Promise<BrowserCall<PageValue>>): Promise<BrowserPage> => {
    const page = unwrap(await call);
    const refused = landedRefusal(page.url);
    if (refused !== undefined) {
      await sandbox().browserBlank();
      const host = URL.parse(page.url)?.host ?? "another address";
      throw new BrowserError(`The page went to ${host}, and ${refused}. The browser left it.`);
    }
    return page;
  };
  return {
    open: (url) => landed(sandbox().browserOpen(url)),
    snapshot: async (maxChars) => unwrap(await sandbox().browserSnapshot(maxChars)),
    click: (ref) => landed(sandbox().browserClick(ref)),
    type: (ref, text, submit) => landed(sandbox().browserType(ref, text, submit)),
    screenshot: async (maxBytes) => ({
      mimeType: "image/jpeg",
      data: unwrap(await sandbox().browserScreenshot(maxBytes)),
    }),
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
