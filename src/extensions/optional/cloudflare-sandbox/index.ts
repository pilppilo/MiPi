/**
 * The cloud sandbox (MIPI-25): a Cloudflare Container in the owner's account, one `MipiSandbox` Durable Object per
 * owner. Today it gives MiPi its browser backend (MIPI-118); `sandbox_exec` and `sandbox_files` come later. It needs
 * Workers Paid and the lane's `SANDBOX` binding: without them the backend is off and the browser tools refuse.
 */
import type { MipiExtension } from "../../../agent/extensions.ts";
import { sandboxBrowserBackend } from "./backend.ts";

export const cloudflareSandboxExtension: MipiExtension = {
  name: "cloudflare-sandbox",
  tier: "optional",
  browserBackends: [sandboxBrowserBackend],
};
