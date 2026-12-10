/** Settings → Plugs over `/api/plugs` (MIPI-139): same-origin JSON, never a secret's value. */
import type {
  PlugConfig,
  PlugInput,
  PlugOAuthStart,
  PlugRefresh,
  PlugRefreshAccept,
  PlugRefreshAccepted,
  PlugsList,
  PlugToolSummary,
} from "../lib/plugs.ts";

const ROOT = "/api/plugs";
const itemPath = (id: string) => `${ROOT}/${encodeURIComponent(id)}`;

async function request<T>(
  path: string,
  { method = "GET", body, signal }: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: signal ?? null,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const failure: unknown = await response.json().catch(() => null);
    throw new Error(
      failure !== null &&
        typeof failure === "object" &&
        "error" in failure &&
        typeof failure.error === "string"
        ? failure.error
        : `Plugs request failed (${response.status}).`,
    );
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export const plugsApi = {
  list: (signal?: AbortSignal) => request<PlugsList>(ROOT, { signal }),
  create: (input: PlugInput) => request<PlugConfig>(ROOT, { method: "POST", body: input }),
  update: (id: string, patch: Partial<PlugInput>) =>
    request<PlugConfig>(itemPath(id), { method: "PATCH", body: patch }),
  remove: (id: string) => request<void>(itemPath(id), { method: "DELETE" }),
  refresh: (id: string) =>
    request<PlugRefresh>(`${itemPath(id)}/refresh`, { method: "POST", body: {} }),
  /** Keeps the tools a refresh's review showed (slice 3). */
  acceptRefresh: (id: string, answer: PlugRefreshAccept) =>
    request<PlugRefreshAccepted>(`${itemPath(id)}/refresh/accept`, {
      method: "POST",
      body: answer,
    }),
  /** Forgets a refresh's review: the tools kept stay as they were. */
  discardRefresh: (id: string, previewToken: string) =>
    request<void>(`${itemPath(id)}/refresh/discard`, { method: "POST", body: { previewToken } }),
  tools: (id: string, signal?: AbortSignal) =>
    request<{ tools: PlugToolSummary[] }>(`${itemPath(id)}/tools`, { signal }),
  /** Where the browser goes to sign in. A client secret typed in Advanced is sent here only, never saved with the plug. */
  oauthStart: (id: string, clientSecret?: string) =>
    request<PlugOAuthStart>(`${itemPath(id)}/oauth/start`, {
      method: "POST",
      body: clientSecret === undefined ? {} : { clientSecret },
    }),
  oauthDisconnect: (id: string) =>
    request<PlugConfig>(`${itemPath(id)}/oauth/disconnect`, { method: "POST", body: {} }),
};
