/**
 * OpenCode Go's live model list, moved out of core in COD-212. Core's `ModelList` narrows pi-ai's Go catalog to the
 * ids this list serves.
 */
import type { FetchLike, ModelListSource } from "../../../agent/providers.ts";
import { goModels, MODEL_PROVIDER, type ReadEnv } from "../../../agent/pi/models.ts";
import { fetchNoRedirect } from "../../../lib/fetch-no-redirect.ts";

/** OpenCode Go's model list (OpenAI-shaped: `{ data: [{ id }] }`). */
export const GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models";

/** The ids OpenCode Go serves now. Throws with a short reason when the list can't be read. */
export async function fetchLiveGoModelIds(
  apiKey: string | undefined,
  fetcher: FetchLike = fetch,
): Promise<string[]> {
  // The key goes to this host only: a redirect is refused, never followed.
  const response = await fetchNoRedirect(
    GO_MODELS_URL,
    {
      headers: apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    },
    fetcher,
  );
  if (!response.ok) {
    // Unread, so the connection is let go.
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`OpenCode Go's model list answered ${response.status}`);
  }
  const body = (await response.json()) as { data?: unknown };
  if (!Array.isArray(body.data))
    throw new Error("OpenCode Go's model list has an unexpected shape");
  return body.data.flatMap((item: unknown) =>
    typeof item === "object" && item !== null && typeof (item as { id?: unknown }).id === "string"
      ? [(item as { id: string }).id]
      : [],
  );
}

/**
 * Go's model list, read with the model key: the Vault's first, then the `OPENCODE_API_KEY` binding, the order the model
 * seam uses. No key: Go serves nothing MiPi could run, so the list is empty, with no request and no failure, and
 * another provider's models stay the only ones offered.
 */
export function goModelListSource(readEnv: ReadEnv): ModelListSource {
  const present = (value: string | undefined) => {
    const trimmed = value?.trim();
    return trimmed === undefined || trimmed === "" ? undefined : trimmed;
  };
  return {
    provider: MODEL_PROVIDER,
    label: "OpenCode Go",
    catalog: goModels,
    liveIds: async (fetcher, key) => {
      const apiKey = present(key) ?? present(readEnv("OPENCODE_API_KEY"));
      return apiKey === undefined ? [] : fetchLiveGoModelIds(apiKey, fetcher);
    },
  };
}
