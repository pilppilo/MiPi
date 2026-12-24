/** Settings → Computers over `/api/computers` (MIPI-153): same-origin JSON. A pairing code is shown once, never stored. */

/** A paired (or once paired) PC, as the list shows it. */
export interface ComputerView {
  readonly id: string;
  readonly name: string;
  readonly roots: readonly string[];
  /** It holds a grant: its tokens work. False after a revoke, until it is paired again. */
  readonly paired: boolean;
  readonly online: boolean;
  readonly connectedAt?: string;
  readonly lastAutoPongAt?: string | null;
  readonly fallbackPings?: number;
  /** The chats that may change files and run commands here now without asking. An older agent sends none. */
  readonly access?: readonly { readonly conversationId: number; readonly expiresAt: string }[];
}

export interface ComputersList {
  /** The master switch: off pauses every PC, and the pairings stay. */
  readonly enabled: boolean;
  readonly computers: readonly ComputerView[];
}

export type DevicePairing =
  | { readonly kind: "new"; readonly id: string }
  | { readonly kind: "repair"; readonly id: string; readonly name: string };

export interface PairingCode {
  readonly code: string;
  readonly expiresAt: string;
  /** The address `pi-env install --gateway` takes: this MiPi's. */
  readonly gateway: string;
  /** The pi-env version MiPi is written against. */
  readonly piEnvVersion?: string;
}

/** A PC's record, as `POST /roots` answers: the folders as the server kept them (each once). */
export interface ComputerRecordView {
  readonly id: string;
  readonly name: string;
  readonly roots: readonly string[];
  readonly createdAt: number;
}

export interface CheckResult {
  readonly hello: {
    readonly version?: unknown;
    readonly expectedVersion?: unknown;
    readonly [key: string]: unknown;
  };
  readonly exec: { readonly exitCode?: number; readonly output?: string; readonly error?: string };
  readonly milliseconds: number;
}

/** A row of the activity list, as `GET /audit` answers it. */
export interface ActivityRow {
  readonly id: number;
  readonly at: string;
  /** Both null when no PC was reached, such as the switch or a call refused before one was picked. */
  readonly computer: string | null;
  readonly computerName: string | null;
  readonly conversationId: number | null;
  readonly kind: string;
  readonly outcome: string;
  readonly summary: string;
}

export interface ActivityPage {
  readonly rows: readonly ActivityRow[];
  readonly hasMore: boolean;
}

/** Enough of a PC's id to tell two with one name apart; the chat card and `computer_setup` name PCs the same way. */
export const shortId = (id: string): string => id.slice(0, 8);

const ROOT = "/api/computers";

export class ComputersRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request<T>(
  path: string,
  { method = "GET", body, signal }: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const response = await fetch(`${ROOT}${path}`, {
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
    throw new ComputersRequestError(
      failure !== null &&
        typeof failure === "object" &&
        "error" in failure &&
        typeof failure.error === "string"
        ? failure.error
        : `Computers request failed (${response.status}).`,
      response.status,
    );
  }
  return (await response.json()) as T;
}

export const computersApi = {
  list: (signal?: AbortSignal) => request<ComputersList>("/computers", { signal }),
  setEnabled: (enabled: boolean) =>
    request<ComputersList>("/switch", { method: "POST", body: { enabled } }),
  /** A one-time code for a new PC, or one bound to `computer` that pairs it again and keeps its record. */
  pair: (input: { readonly name?: string; readonly computer?: string }) =>
    request<PairingCode>("/pair", { method: "POST", body: input }),
  previewDevice: (code: string) =>
    request<DevicePairing>("/device/preview", { method: "POST", body: { code } }),
  approveDevice: (code: string, { id, kind }: DevicePairing, name: string) =>
    request<{ readonly approved: true }>("/device/approve", {
      method: "POST",
      body: { code, id, kind, ...(kind === "new" && name !== "" ? { name } : {}) },
    }),
  check: (computer: string) =>
    request<CheckResult>("/check", { method: "POST", body: { computer } }),
  setRoots: (computer: string, roots: readonly string[]) =>
    request<ComputerRecordView>("/roots", { method: "POST", body: { computer, roots } }),
  /** Folder names in one folder of an online PC; without a path, its home folder. */
  folders: (computer: string, path?: string) =>
    request<FolderListing>("/folders", {
      method: "POST",
      body: { computer, ...(path === undefined ? {} : { path }) },
    }),
  /** Ends every chat's time to change files and run commands on a PC. */
  endAccess: (computer: string) =>
    request<ComputersList>("/end-access", { method: "POST", body: { computer } }),
  revoke: (computer: string) =>
    request<ComputersList>("/revoke", { method: "POST", body: { computer } }),
  remove: (computer: string) =>
    request<ComputersList>("/remove", { method: "POST", body: { computer } }),
  /** What happened on the PCs, or on one, newest first; `before` is the id of the oldest row there already. */
  activity: (
    {
      limit,
      computer,
      before,
    }: { readonly limit: number; readonly computer?: string; readonly before?: number },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (computer !== undefined) query.set("computer", computer);
    if (before !== undefined) query.set("before", String(before));
    return request<ActivityPage>(`/audit?${query}`, { signal });
  },
};

/** One level of folder names on a PC, as `POST /folders` answers: names only, links shown but never entered. */
export interface FolderListing {
  readonly path: string;
  readonly folders: readonly { readonly name: string; readonly link?: true }[];
  readonly truncated: boolean;
}

/** The folder `name` in `path`, written as that PC writes paths. */
export function childPath(path: string, name: string): string {
  const separator = /^[A-Za-z]:/.test(path) ? "\\" : "/";
  return path.endsWith(separator) ? `${path}${name}` : `${path}${separator}${name}`;
}

/** The folder `path` is in; undefined at the top of a drive or of the file system. */
export function parentPath(path: string): string | undefined {
  const windows = /^[A-Za-z]:/.test(path);
  const cut = path.lastIndexOf(windows ? "\\" : "/");
  if (cut < 0 || cut === path.length - 1) return undefined;
  const top = windows ? 2 : 0;
  return cut === top ? path.slice(0, top + 1) : path.slice(0, cut);
}
