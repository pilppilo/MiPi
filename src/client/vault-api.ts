import type {
  BotSecretPatch,
  NewBotSecret,
  NewPersonalItem,
  PersonalItem,
  PersonalItemWrite,
  PersonalKeyPatch,
  PersonalKeys,
  PersonalStatus,
  VaultApprovalSubmission,
  VaultAudit,
  VaultItem,
  VaultList,
} from "../protocol.ts";

const ITEMS = "/api/vault/items";
const itemPath = (id: string) => `${ITEMS}/${encodeURIComponent(id)}`;

async function request<T>(
  path: string,
  {
    method = "GET",
    body,
    signal,
  }: {
    method?: string;
    body?:
      | VaultApprovalSubmission
      | BotSecretPatch
      | NewPersonalItem
      | PersonalItemWrite
      | PersonalKeyPatch
      | PersonalKeys;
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
  setup: (body: PersonalKeys, signal: AbortSignal) =>
    request<PersonalStatus>(PERSONAL + "/setup", { method: "POST", body, signal }),
  changeKeys: (body: PersonalKeyPatch, signal: AbortSignal) =>
    request<PersonalStatus>(PERSONAL + "/keys", { method: "PUT", body, signal }),
  list: (signal: AbortSignal) => request<{ items: PersonalItem[] }>(PERSONAL_ITEMS, { signal }),
  create: (body: NewPersonalItem, signal: AbortSignal) =>
    request<{ item: PersonalItem }>(PERSONAL_ITEMS, { method: "POST", body, signal }),
  update: (id: string, body: PersonalItemWrite, signal: AbortSignal) =>
    request<{ item: PersonalItem }>(personalPath(id), { method: "PATCH", body, signal }),
  remove: (id: string, signal: AbortSignal) =>
    request<void>(personalPath(id), { method: "DELETE", signal }),
};

export const vaultApi = {
  answerSecretRequest: (id: string, body: VaultApprovalSubmission) =>
    request<VaultItem>(`/api/vault/approvals/${encodeURIComponent(id)}`, { method: "POST", body }),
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
