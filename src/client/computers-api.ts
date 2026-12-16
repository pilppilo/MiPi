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
  readonly hello: Record<string, unknown>;
  readonly exec: { readonly exitCode?: number; readonly output?: string; readonly error?: string };
  readonly milliseconds: number;
}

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
  revoke: (computer: string) =>
    request<ComputersList>("/revoke", { method: "POST", body: { computer } }),
  remove: (computer: string) =>
    request<ComputersList>("/remove", { method: "POST", body: { computer } }),
};

/**
 * The install command for each system, as `docs/computers.md` gives them. The code goes in on stdin, never as an
 * argument, and every value is single-quoted, so any name is copy-paste safe: in bash and PowerShell nothing inside
 * single quotes expands, and a quote is written `'\''` (bash) or `''` (PowerShell).
 */
export function installCommands(
  pairing: PairingCode,
  /** None: pi-env names the PC after its host name. */
  name?: string,
): { readonly linux: string; readonly windows: string } {
  const bash = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const powershell = (value: string) => `'${value.replaceAll("'", "''")}'`;
  return {
    linux: `printf '%s' ${bash(pairing.code)} | ./pi-env install --gateway ${bash(pairing.gateway)} --code-stdin${name === undefined ? "" : ` --name ${bash(name)}`}`,
    windows: `${powershell(pairing.code)} | .\\pi-env.exe install --gateway ${powershell(pairing.gateway)} --code-stdin${name === undefined ? "" : ` --name ${powershell(name)}`}`,
  };
}
