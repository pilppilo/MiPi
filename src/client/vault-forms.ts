/**
 * What the Vault's Login and Secret forms share (MIPI-116): access labels and defaults, which providers each kind may
 * name, how a value is entered, and small parsing helpers. Pure functions, so tests can check them without a browser.
 */
import {
  MIN_LOGIN_PASSWORD_LENGTH,
  MIN_SECRET_LENGTH,
  type BotAccess,
  type ConversationSummary,
  type SecretPolicy,
  type VaultProviderInfo,
} from "../protocol.ts";

/** The access modes as the owner reads them, in the order the forms offer them. */
export const ACCESS_CHOICES: readonly BotAccess[] = ["first-use", "approve", "auto", "none"];

export const accessLabel: Record<BotAccess, string> = {
  "first-use": "Ask on first use",
  approve: "Ask every time",
  auto: "Allow reads without asking",
  none: "No bot access",
};

/** What each mode does, in one line under the choice. */
export const accessHelp: Record<BotAccess, string> = {
  "first-use":
    "MiPi asks the first time on each site. Once you approve a read you started, later reads there go without asking. Changes, reminders, relayed messages and anything after untrusted content still ask.",
  approve: "MiPi asks you before every use.",
  auto: "Reads on the listed sites go without asking, unless the bot read untrusted content first. Changes still ask.",
  none: "No bot can use it until you allow one.",
};

/** A new Login or Secret: MiPi only, asked on first use (MIPI-116). */
export const NEW_ITEM_ACCESS: BotAccess = "first-use";

/** The bots a new item is for: MiPi itself, the main conversation. Others opt in under Advanced. */
export function defaultBots(conversations: readonly ConversationSummary[]): readonly number[] {
  return conversations
    .filter(({ kind, archivedAt }) => kind === "main" && archivedAt === undefined)
    .map(({ id }) => id);
}

/**
 * The modes a policy may use. A Secret with no listed sites goes wherever the core rules allow, so it must ask about
 * each new site: "Allow reads without asking" needs listed sites (the vault refuses it too).
 */
export function accessChoices(hostless: boolean): readonly BotAccess[] {
  return hostless ? ACCESS_CHOICES.filter((access) => access !== "auto") : ACCESS_CHOICES;
}

/**
 * The providers a form offers: MiPi's own always, another only once turned on in Settings → Vault (MIPI-114, MIPI-116).
 * A Login can take its password from any provider, and a login provider gives the username too (MIPI-112); a Secret
 * takes one value, so only from a provider that supplies secrets (MIPI-125).
 */
export function offeredProviders(
  providers: readonly VaultProviderInfo[],
  form: "login" | "secret",
): readonly VaultProviderInfo[] {
  return providers.filter(
    ({ id, secrets, logins, enabled }) =>
      id === "mipi" || (enabled === true && (secrets || (form === "login" && logins))),
  );
}

/**
 * How the form takes a new value from `provider` (MIPI-114): picked by name from what a connected provider lists, a
 * prompt to connect it first, or typed (MiPi's own value, or another provider's reference).
 */
export type ValueEntry = "pick" | "connect-first" | "typed";

export function valueEntry(provider: VaultProviderInfo | undefined): ValueEntry {
  const setup = provider?.setup;
  // A source that is off is never asked for its list (MIPI-116): the form moves the item to Typed here instead.
  if (setup === undefined || provider?.enabled === false) return "typed";
  if (!setup.connected) return "connect-first";
  return setup.choices ? "pick" : "typed";
}

/**
 * What saving without a value from another source says: pick one, connect the source first (no list to pick from
 * yet), or type the reference. A value typed into MiPi itself has its own message in each form.
 */
export function missingSourceValue(
  entry: ValueEntry,
  item: "login" | "secret",
  label: string,
): string {
  switch (entry) {
    case "pick":
      return `Choose the ${item}.`;
    case "connect-first":
      return `Connect ${label} below first, then choose the ${item}.`;
    case "typed":
      return "Enter the reference.";
    default: {
      const _: never = entry;
      return _;
    }
  }
}

/**
 * The shortest value the form takes: a provider reference is any non-empty text, a Login's password may be short
 * (MIPI-109), and a Secret's value is at least `MIN_SECRET_LENGTH`. The vault checks the same again.
 */
export function minValueLength(builtIn: boolean, login: boolean): number {
  if (!builtIn) return 1;
  return login ? MIN_LOGIN_PASSWORD_LENGTH : MIN_SECRET_LENGTH;
}

/** Whether to warn about a short password: a Login's new built-in password, typed and under the usual floor. */
export function warnsShortPassword(builtIn: boolean, valueLength: number): boolean {
  return builtIn && valueLength > 0 && valueLength < MIN_SECRET_LENGTH;
}

/** Where a policy may go, as a card says it. */
export function hostsText(policy: SecretPolicy): string {
  if (policy.hosts.length === 0) return "Any site, asked first on each";
  return policy.hosts
    .map((host) => (policy.port === undefined ? host : `${host}:${policy.port}`))
    .join(", ");
}

/** A comma- or line-separated list, trimmed, without blanks. */
export const lines = (value: string): string[] =>
  value
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter(Boolean);

/** A time as a `datetime-local` input shows it, or "" for none. */
export function localDateTime(at: number | undefined): string {
  if (at === undefined) return "";
  const date = new Date(at);
  const local = new Date(at - date.getTimezoneOffset() * 60_000);
  return Number.isFinite(local.getTime())
    ? local
        .toISOString()
        .slice(0, -1)
        .replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1")
        .replace(/:00$/, "")
    : "";
}

/** The expiry the form saves: the stored one when untouched, none when blank; undefined if it doesn't parse. */
export function expiryOf(
  input: string,
  stored: number | undefined,
): { readonly ok: true; readonly at?: number } | { readonly ok: false } {
  if (input === localDateTime(stored))
    return stored === undefined ? { ok: true } : { ok: true, at: stored };
  if (input === "") return { ok: true };
  const at = new Date(input).getTime();
  return Number.isFinite(at) ? { ok: true, at } : { ok: false };
}

/** A site as typed: a host name, or an address it can be read from (`https://forum.example.com/login`). */
export function siteHost(input: string): string {
  const trimmed = input.trim().toLowerCase();
  if (trimmed === "") return "";
  const parsed = URL.parse(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  return parsed?.hostname ?? trimmed;
}
