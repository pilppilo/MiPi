import type {
  BotSecretPatch,
  DiscoveredModel,
  ModelRef,
  PassphraseKdf,
  VaultChoice,
  VaultChoiceKind,
  NewBotSecret,
  PersonalItem,
  PersonalStatus,
  ProviderDiscoverRequest,
  ProviderDiscoverResult,
  ProviderSetting,
  VaultApprovalSubmission,
  VaultAudit,
  VaultLoginResult,
  VaultLoginSubmission,
  VaultItem,
  VaultList,
} from "../protocol.ts";

/** `PUT /api/vault/providers/:id/key`'s body: the provider's API key, over HTTPS only, never over the socket. */
type ProviderKeyBody = {
  readonly apiKey: string;
  readonly expectedBaseUrl?: string | null | undefined;
  readonly expectedProvider?: ProviderSetting | null | undefined;
};

/** `POST /api/vault/stores/:id/setup`'s body (MIPI-112). */
type StoreSetupBody =
  | { readonly step: "begin"; readonly fields: Readonly<Record<string, string>> }
  | {
      readonly step: "finish";
      readonly fields: Readonly<Record<string, string>>;
      readonly key: string;
    };

const ITEMS = "/api/vault/items";
const itemPath = (id: string) => `${ITEMS}/${encodeURIComponent(id)}`;

async function request<T>(
  path: string,
  {
    method = "GET",
    body,
    signal,
    missingOk = false,
  }: {
    method?: string;
    missingOk?: boolean;
    body?:
      | VaultApprovalSubmission
      | VaultLoginSubmission
      | BotSecretPatch
      | ProviderKeyBody
      | ProviderDiscoverRequest
      | ModelRef
      | StoreSetupBody
      | { readonly enabled: boolean }
      | Record<string, never>;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: signal ?? null,
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  if (response.status === 404 && missingOk) return undefined as T;
  if (!response.ok) {
    const failure: unknown = await response.json().catch(() => null);
    throw new Error(
      failure !== null &&
        typeof failure === "object" &&
        "error" in failure &&
        typeof failure.error === "string"
        ? failure.error
        : `Vault request failed (${response.status}).`,
    );
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

const PERSONAL = "/api/vault/personal";
const PERSONAL_ITEMS = PERSONAL + "/items";
const personalPath = (id: string) => `${PERSONAL_ITEMS}/${encodeURIComponent(id)}`;

export const personalVaultApi = {
  status: (signal?: AbortSignal) => request<PersonalStatus>(PERSONAL + "/status", { signal }),
  list: (signal: AbortSignal) => request<{ items: PersonalItem[] }>(PERSONAL_ITEMS, { signal }),
  move: (id: string, body: NewBotSecret, signal: AbortSignal) =>
    request<VaultItem>(personalPath(id) + "/move", { method: "POST", body, signal }),
  wipeKeys: (signal: AbortSignal) =>
    request<void>(PERSONAL + "/keys", { method: "DELETE", signal }),
  remove: (id: string, signal: AbortSignal) =>
    request<void>(personalPath(id), { method: "DELETE", signal, missingOk: true }),
};

export const vaultApi = {
  answerSecretRequest: (id: string, body: VaultApprovalSubmission) =>
    request<VaultItem>(`/api/vault/approvals/${encodeURIComponent(id)}`, { method: "POST", body }),
  /** A login card's answer (MIPI-117): the password goes here only, over HTTPS, never over the socket. */
  answerLoginRequest: (id: string, body: VaultLoginSubmission) =>
    request<VaultLoginResult>(`/api/vault/approvals/${encodeURIComponent(id)}`, {
      method: "POST",
      body,
    }),
  list: (signal?: AbortSignal) => request<VaultList>(ITEMS, { signal }),
  create: (body: NewBotSecret) => request<VaultItem>(ITEMS, { method: "POST", body }),
  update: (id: string, body: BotSecretPatch) =>
    request<VaultItem>(itemPath(id), { method: "PATCH", body }),
  remove: (id: string) => request<void>(itemPath(id), { method: "DELETE" }),
  audit: (id: string, limit: number, before?: number, signal?: AbortSignal) =>
    request<VaultAudit>(
      `${itemPath(id)}/audit?limit=${limit}${before === undefined ? "" : `&before=${before}`}`,
      { signal },
    ),
};

const providerPath = (id: string, action: "key" | "test") =>
  `/api/vault/providers/${encodeURIComponent(id)}/${action}`;

/**
 * A provider's API key in the Vault (COD-271). The key goes only in this HTTPS body: never over the WebSocket, never in
 * a log or `localStorage`. Saving answers 409 with the reason while the Vault is locked. Removing sends no body and
 * works while it is locked, so an unreadable key can still be cleared. The test reads the provider's model list with
 * the key it would use, and answers with the HTTP status.
 */
export const providerKeyApi = {
  lookupModel: (body: ModelRef, signal: AbortSignal) =>
    request<Omit<DiscoveredModel, "api">>("/api/vault/providers/model-lookup", {
      method: "POST",
      body,
      signal,
    }),
  discover: (body: ProviderDiscoverRequest) =>
    request<ProviderDiscoverResult>(`/api/vault/providers/discover`, { method: "POST", body }),
  save: (
    id: string,
    apiKey: string,
    expectedBaseUrl?: string | null,
    expectedProvider?: ProviderSetting | null,
  ) =>
    request<void>(providerPath(id, "key"), {
      method: "PUT",
      body: { apiKey, expectedBaseUrl, expectedProvider },
    }),
  remove: (id: string) => request<void>(providerPath(id, "key"), { method: "DELETE" }),
  test: (id: string) =>
    request<{ status: number }>(providerPath(id, "test"), { method: "POST", body: {} }),
};

const storeSetupPath = (id: string) => `/api/vault/stores/${encodeURIComponent(id)}/setup`;

/**
 * Connecting a vault provider from the Vault (MIPI-112). `begin` sends the non-local fields and answers how to derive
 * the key; `finish` sends them again with the derived key (base64), never the passphrase it came from. `disconnect`
 * forgets the stored credential.
 */
export const storeSetupApi = {
  begin: (id: string, fields: Readonly<Record<string, string>>) =>
    request<{ kdf: PassphraseKdf }>(storeSetupPath(id), {
      method: "POST",
      body: { step: "begin", fields },
    }),
  finish: (id: string, fields: Readonly<Record<string, string>>, key: string) =>
    request<void>(storeSetupPath(id), { method: "POST", body: { step: "finish", fields, key } }),
  disconnect: (id: string) => request<void>(storeSetupPath(id), { method: "DELETE" }),
  /** Turns the provider on or off (MIPI-114, Settings → Vault). */
  setEnabled: (id: string, enabled: boolean) =>
    request<void>(`/api/vault/stores/${encodeURIComponent(id)}/enabled`, {
      method: "PUT",
      body: { enabled },
    }),
  /** The logins or secrets the connected provider offers to pick from (MIPI-114, MIPI-125). */
  choices: (id: string, kind: VaultChoiceKind, signal?: AbortSignal) =>
    request<{ choices: VaultChoice[] }>(
      `/api/vault/stores/${encodeURIComponent(id)}/choices?kind=${kind}`,
      { signal },
    ),
};
