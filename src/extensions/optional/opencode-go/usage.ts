/**
 * OpenCode Go's usage reader (M9, COD-193), moved out of core in COD-212. Registered with core's providers connector
 * (`src/agent/providers.ts`) by this extension's `index.ts`.
 */
import type { ProviderUsage, UsageWindow } from "../../../protocol.ts";
import type { UsageSource } from "../../../agent/providers.ts";
import { MODEL_PROVIDER, type ReadEnv } from "../../../agent/pi/models.ts";
import { fetchNoRedirect, RedirectRefused } from "../../../lib/fetch-no-redirect.ts";

const READ_TIMEOUT_MS = 5_000;

/**
 * OpenCode Go's allowance: `{ usage: { rolling, weekly, monthly } }`, each `{ status: "ok" | "rate-limited", percent,
 * resetsAt }` with `resetsAt` a date string. Shape and headers as OpenCode's own client reads them (sst/opencode
 * `packages/core/src/usage-limits.ts` `readGo` @ 84e357e).
 */
export const GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const GO_WINDOWS = ["rolling", "weekly", "monthly"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Go's answer as windows. Throws with a short reason when it isn't the shape above. */
export function parseGoUsage(body: unknown): UsageWindow[] {
  const usage = isRecord(body) ? body.usage : undefined;
  if (!isRecord(usage)) throw new Error("OpenCode Go's usage has an unexpected shape");
  return GO_WINDOWS.map((name) => {
    const meter = usage[name];
    const resetsAt =
      isRecord(meter) && typeof meter.resetsAt === "string" ? Date.parse(meter.resetsAt) : NaN;
    if (
      !isRecord(meter) ||
      (meter.status !== "ok" && meter.status !== "rate-limited") ||
      typeof meter.percent !== "number" ||
      !Number.isFinite(meter.percent) ||
      !Number.isFinite(resetsAt)
    ) {
      throw new Error(`OpenCode Go's ${name} usage has an unexpected shape`);
    }
    return {
      name,
      percent: Math.min(100, Math.max(0, meter.percent)),
      limited: meter.status === "rate-limited",
      resetsAt,
    };
  });
}

/**
 * OpenCode Go's reader, with `OPENCODE_USAGE_KEY` when set (a key with usage permission), otherwise the model key: the
 * Vault's first, then the `OPENCODE_API_KEY` binding, the order the model seam uses. `OPENCODE_ORG_ID`, when set,
 * names the workspace, as OpenCode's own client does. No key: nothing is read. The usage endpoint is always
 * opencode.ai's, so with the owner's endpoint override (MIPI-93) the Vault key, which belongs to the override, is
 * never sent: only the lane's own opencode.ai keys are.
 */
export function goUsageSource(readEnv: ReadEnv): UsageSource {
  // An empty secret counts as unset, and so does `off`: the deploy writes it when the Environment has no usage key,
  // since a deploy only adds secrets and would otherwise keep a removed one.
  const setting = (name: string) => {
    const value = readEnv(name)?.trim();
    return value === undefined || value === "" || value === "off" ? undefined : value;
  };
  const usageKey = setting("OPENCODE_USAGE_KEY");
  const bindingKey = setting("OPENCODE_API_KEY");
  const org = setting("OPENCODE_ORG_ID");
  const label = "OpenCode Go";
  const unavailable = (reason: string): ProviderUsage => ({
    provider: MODEL_PROVIDER,
    label,
    status: "unavailable",
    reason,
  });
  return {
    provider: MODEL_PROVIDER,
    label,
    read: async (fetcher, providerKey, endpoint) => {
      const vaultKey = endpoint === undefined ? providerKey?.trim() : undefined;
      const key = usageKey ?? (vaultKey === "" ? undefined : vaultKey) ?? bindingKey;
      if (key === undefined) return undefined;
      // The key goes to this host only, as the model list and the connection test send theirs.
      let response: Response;
      try {
        response = await fetchNoRedirect(
          GO_USAGE_URL,
          {
            headers: {
              Authorization: `Bearer ${key}`,
              Accept: "application/json",
              ...(org === undefined ? {} : { "x-opencode-org-id": org }),
            },
            signal: AbortSignal.timeout(READ_TIMEOUT_MS),
          },
          fetcher,
        );
      } catch (error) {
        if (error instanceof RedirectRefused) return unavailable("it answered with a redirect");
        throw error;
      }
      if (!response.ok) {
        // Unread, so the connection is let go.
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 401) return unavailable("the key has no usage permission");
        // OpenCode reads a 403 as a workspace with no Go plan: nothing to show, not a failure.
        if (response.status === 403) return unavailable("no Go plan for this key");
        return unavailable(`it answered ${response.status}`);
      }
      // Reasons of MiPi's own words only: a parse error can quote the answer, and the answer can echo the key.
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return unavailable("its answer isn't JSON");
      }
      let windows: UsageWindow[];
      try {
        windows = parseGoUsage(body);
      } catch (error) {
        return unavailable(
          error instanceof Error ? error.message : "its answer has an unexpected shape",
        );
      }
      return { provider: MODEL_PROVIDER, label, status: "ok", windows };
    },
  };
}
