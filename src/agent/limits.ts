import { isRetryableErrorText, type AssistantMessage } from "./pi/ai.ts";
import { BACKGROUND_CONTEXT } from "./pi/context.ts";
import {
  defineDoc,
  defineExtension,
  GenerationTask,
  hook,
  type Extension,
  type Harness,
  type RegistrySnapshot,
  type SubmissionRecord,
  type Tx,
} from "./pi/durable.ts";
import type { Providers, ProviderUsageCache } from "./providers.ts";
import type { Delivery, DeliveryDestination } from "./delivery.ts";
import { AgentSettings } from "./settings.ts";
import { localTime } from "./stamp.ts";
import { KeyedSerialQueue } from "../lib/serial.ts";
import { type DiagSink, NOOP_DIAG } from "./diag.ts";

export const PROVIDER_LIMIT_DOC_KIND = "app.provider-limit";
const UNKNOWN_RESET_HOLD_MS = 5 * 60_000;
export const TRANSIENT_REMINDER_COOLDOWN_MS = 60_000;

type Entry = {
  label: string;
  resetAt?: number;
  resetFrom?: "error" | "usage";
  at: number;
  told?: true;
};
type LimitState = { entries: Record<string, Entry> };

export const ProviderLimits = defineDoc<LimitState>({
  kind: PROVIDER_LIMIT_DOC_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ entries: {} }),
  checkpointWhen: () => true,
});

type PlanLimit = {
  kind: "usage";
  provider: string;
  label: string;
  resetAt?: number;
  reason: string;
};
type RateLimit = { kind: "rate"; provider?: string; label: string; reason: string };
export type ProviderLimit = PlanLimit | RateLimit;

function usageLimit(
  providers: Providers | undefined,
  provider: string | undefined,
  text: string,
  now: number,
): PlanLimit | undefined {
  for (const parser of providers?.limitParsers ?? []) {
    if (provider !== undefined && parser.provider !== provider) continue;
    const limit = parser.parse(text, now);
    if (limit !== undefined) {
      return {
        kind: "usage",
        provider: parser.provider,
        label: parser.label,
        ...limit,
        reason: text,
      };
    }
  }
}

export function limitOf(
  providers: Providers | undefined,
  provider: string | undefined,
  text: string,
  now: number,
): ProviderLimit | undefined {
  const usage = usageLimit(providers, provider, text, now);
  if (usage !== undefined) return usage;
  if (!isRetryableErrorText(text)) return undefined;
  return {
    kind: "rate",
    provider,
    label:
      providers?.limitParsers.find((parser) => parser.provider === provider)?.label ??
      "The model provider",
    reason: text,
  };
}

export function isTransientModelFailure(record: SubmissionRecord): boolean {
  return (
    record.status === "unanswered" &&
    record.reason === "model_error" &&
    typeof record.detail === "string" &&
    isRetryableErrorText(record.detail)
  );
}

export function activeLimits(state: LimitState | undefined, now: number) {
  return Object.entries(state?.entries ?? {}).flatMap(([provider, entry]) => {
    const until = entry.resetAt ?? entry.at + UNKNOWN_RESET_HOLD_MS;
    return until > now ? [{ provider, entry, until }] : [];
  });
}

export function providerHeldUntil(state: LimitState | undefined, now: number): number | undefined {
  const until = Math.max(now, ...activeLimits(state, now).map((limit) => limit.until));
  return until > now ? until : undefined;
}

export function limitText(
  limit: { kind: ProviderLimit["kind"]; label: string },
  entry: Entry | undefined,
  zone?: string,
): string {
  if (limit.kind === "rate")
    return `${limit.label} is rate limiting MiPi or temporarily unavailable. Try again in a minute.`;
  const reset = entry?.resetAt;
  return reset === undefined
    ? `${limit.label}'s usage limit is reached; Settings → Usage shows its windows.`
    : `${limit.label}'s usage limit is reached; it resets at ${localTime(reset, zone)}.`;
}

export async function settledLimit(
  tx: Tx,
  providers: Providers | undefined,
  detail: string | undefined,
  now: number,
) {
  if (detail === undefined) return undefined;
  const limit = limitOf(providers, undefined, detail, now);
  if (limit === undefined) return undefined;
  const active =
    limit.kind === "usage"
      ? activeLimits(await tx.doc(ProviderLimits), now).find(
          ({ provider }) => provider === limit.provider,
        )
      : undefined;
  const zone = (await tx.doc(AgentSettings)).timeZone;
  return { limit, text: limitText(limit, active?.entry, zone) };
}

export async function tellProviderLimit(
  tx: Tx,
  delivery: Delivery,
  prefer: DeliveryDestination | undefined,
  now: number,
  providerId?: string,
): Promise<"active" | "inactive"> {
  const state = await tx.doc(ProviderLimits);
  const zone = (await tx.doc(AgentSettings)).timeZone;
  let status: "active" | "inactive" = "inactive";
  for (const { provider, entry } of activeLimits(state, now)) {
    if (providerId !== undefined && provider !== providerId) continue;
    status = "active";
    if (entry.told) continue;
    if (
      await delivery.tellOwner(
        tx,
        {
          id: `provider-limit:${provider}:${entry.at}`,
          text: limitText({ kind: "usage", label: entry.label }, entry, zone),
          // Web Push (MIPI-134): a fixed phrase, never the provider's own words.
          push: { kind: "notice", label: "Provider usage limit reached" },
        },
        now,
        prefer,
      )
    ) {
      entry.told = true;
    }
  }
  return status;
}

type Observation = PlanLimit | { kind: "success"; provider: string };
type RecordLimit = (observation: Observation) => Promise<void>;
type Binding = { providers?: Providers; recordLimit?: RecordLimit; now?: () => number };
const extensionBindings = new WeakMap<Extension, Binding>();
const sideCallBindings = new WeakMap<Harness, Binding>();

async function observeResponse(
  binding: Binding | undefined,
  message: AssistantMessage,
  now: number,
) {
  if (binding?.recordLimit === undefined) return;
  if (message.stopReason === "error" && message.errorMessage !== undefined) {
    const limit = usageLimit(binding.providers, message.provider, message.errorMessage, now);
    if (limit !== undefined) {
      await binding.recordLimit(limit);
      return limit;
    }
  } else if (
    message.stopReason === "stop" ||
    message.stopReason === "length" ||
    message.stopReason === "toolUse"
  ) {
    await binding.recordLimit({ kind: "success", provider: message.provider });
  }
}

const LIMITS_EXTENSION_NAME = "provider-limits";

export function providerLimitsExtension(): Extension {
  const binding: Binding = {};
  const extension = defineExtension({
    name: LIMITS_EXTENSION_NAME,
    hooks: [
      hook(GenerationTask, {
        // pi-ledger L9: this awaited observer runs off the Session line and has no write API of its own.
        afterResponse: async (message, api) => {
          await observeResponse(binding, message, api.now());
        },
      }),
    ],
  });
  extensionBindings.set(extension, binding);
  return extension;
}

export function bindLimitRecorder(
  extension: Extension,
  harness: Harness,
  providers: Providers,
  usage: ProviderUsageCache,
  now: () => number = Date.now,
  report?: (error: unknown, provider: string) => void,
  diag: DiagSink = NOOP_DIAG,
): void {
  const binding = extensionBindings.get(extension);
  if (binding === undefined) throw new Error("Missing provider limit extension binding");
  const pending = new KeyedSerialQueue<string>();
  binding.providers = providers;
  binding.recordLimit = async (observation) => {
    const { provider } = observation;
    const record = async () => {
      if (observation.kind === "success") {
        const state = await harness.snapshot(ProviderLimits, BACKGROUND_CONTEXT);
        if (!Object.hasOwn(state?.entries ?? {}, provider)) return;
        await harness.commit(async (tx) => {
          delete (await tx.doc(ProviderLimits)).entries[provider];
        }, BACKGROUND_CONTEXT);
        diag.emit({
          level: "info",
          source: "provider",
          kind: "provider.limit_cleared",
          outcome: "ok",
          summary: `${state?.entries[provider]?.label ?? provider} answered again; its limit is cleared`,
          detail: { provider },
        });
        return;
      }
      const observedAt = now();
      const hintedReset = observation.resetAt;
      const useHint =
        hintedReset !== undefined && hintedReset > observedAt && hintedReset <= 8.64e15;
      const usageRead = useHint ? undefined : await usage.readFresh(provider, observedAt);
      const at = now();
      const reset = useHint
        ? hintedReset
        : Math.max(
            0,
            ...(usageRead?.status === "ok" ? usageRead.windows : [])
              .filter(
                (window) => window.limited && window.resetsAt > at && window.resetsAt <= 8.64e15,
              )
              .map((window) => window.resetsAt),
          );
      const resetAt = Number.isFinite(reset) && reset > at ? reset : undefined;
      const resetFrom = resetAt === undefined ? undefined : useHint ? "error" : "usage";
      await harness.commit(async (tx) => {
        const state = await tx.doc(ProviderLimits);
        const active = activeLimits(state, at).find((entry) => entry.provider === provider);
        const entry: Entry = {
          label: observation.label,
          at,
          ...(resetFrom !== undefined
            ? { resetAt, resetFrom }
            : active?.entry.resetAt === undefined
              ? {}
              : { resetAt: active.entry.resetAt, resetFrom: active.entry.resetFrom }),
          ...(active?.entry.told ? { told: true } : {}),
        };
        state.entries = { ...state.entries, [provider]: entry };
      }, BACKGROUND_CONTEXT);
      diag.emit({
        level: "warn",
        source: "provider",
        kind: "provider.limit",
        outcome: "held",
        summary:
          resetAt === undefined
            ? `${observation.label}'s usage limit is reached; reset time unknown`
            : `${observation.label}'s usage limit is reached; resets at ${new Date(resetAt).toISOString()}`,
        detail: {
          provider,
          ...(resetAt === undefined ? {} : { resetAt }),
          ...(resetFrom === undefined ? {} : { resetFrom }),
        },
      });
    };
    try {
      await pending.run(provider, record);
    } catch (error) {
      report?.(error, provider);
    }
  };
  sideCallBindings.set(harness, { providers, recordLimit: binding.recordLimit, now });
}

/** The same for a request a tool makes beside the chat (`askAside`): the agent is found by the tool's registry. */
export function observeToolResponse(
  registry: Pick<RegistrySnapshot, "extension">,
  message: AssistantMessage,
  now: number,
) {
  const extension = registry.extension(LIMITS_EXTENSION_NAME);
  return observeResponse(
    extension === undefined ? undefined : extensionBindings.get(extension),
    message,
    now,
  );
}

export function observeSideResponse(harness: Harness, message: AssistantMessage) {
  const binding = sideCallBindings.get(harness);
  if (binding?.now === undefined) return;
  return observeResponse(binding, message, binding.now());
}
