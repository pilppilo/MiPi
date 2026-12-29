export const MAX_USERNAME_CHARACTERS = 40;

export function normalizeUsername(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[[\]]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(normalized).slice(0, MAX_USERNAME_CHARACTERS).join("");
}

export const ownerName = (owner: string | undefined): string =>
  normalizeUsername(owner ?? "") || "Owner";

export const DEFAULT_AGENT_ID = "default";

type InstallationBindings = {
  MIPI_AGENT_ID?: unknown;
  MIPI_OWNER?: unknown;
};

/** The storage key is independent of the editable profile. Keep legacy keys byte for byte. */
export function agentObjectId(env: InstallationBindings): string {
  for (const id of [env.MIPI_AGENT_ID, env.MIPI_OWNER]) {
    if (typeof id === "string" && id.trim() !== "") return id;
  }
  return DEFAULT_AGENT_ID;
}
