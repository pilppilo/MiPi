/** Settings → Browser over `/api/browser` (MIPI-118 PR 3b): same-origin JSON. */
import type { BrowserScreenView, BrowserStarted, BrowserView } from "../lib/browser.ts";

const ROOT = "/api/browser";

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
        : `Browser request failed (${response.status}).`,
    );
  }
  return (await response.json()) as T;
}

export interface BrowserSettingsChange {
  readonly backend?: string;
  readonly hoursPerMonth?: number;
  readonly screen?: BrowserScreenView;
}

export const browserApi = {
  view: (signal?: AbortSignal) => request<BrowserView>(ROOT, { signal }),
  update: (change: BrowserSettingsChange) =>
    request<BrowserView>(`${ROOT}/settings`, { method: "PUT", body: change }),
  start: () => request<BrowserStarted>(`${ROOT}/start`, { method: "POST", body: {} }),
  stop: () => request<BrowserView>(`${ROOT}/stop`, { method: "POST", body: {} }),
  /** The Live View link of a browser already running; refused when it isn't. */
  liveView: () =>
    request<{ readonly liveViewUrl: string }>(`${ROOT}/live-view`, { method: "POST", body: {} }),
};
