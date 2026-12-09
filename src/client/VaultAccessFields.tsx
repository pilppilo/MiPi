/**
 * Who may use a Login or a Secret, and when (MIPI-116, redrawn on MIPI-130): Ask me, the bots (on their own page), the
 * sites already approved under "Ask on first use", and an expiry. Shared by both forms. The ticks are real checkboxes
 * the form reads by name (`botAccess`, `bots`, `approvedHosts`, `expiresAt`), kept by the form so their pages can
 * name what is ticked.
 */
import { useState } from "react";
import type { BotAccess, ConversationSummary, SecretPolicy } from "../protocol.ts";
import { CheckRow, ChoiceRow, FieldRow, Footnote, Group, NavRow } from "./settings-ui.tsx";
import { accessChoices, accessHelp, accessLabel } from "./vault-forms.ts";

/** "Ask me": the access modes as the row's value reads them. */
export const askLabel: Record<BotAccess, string> = {
  "first-use": "On first use",
  approve: "Every time",
  auto: "Only for changes",
  none: "No bot may use it",
};

/** The bots a form offers: MiPi and the bots, archived ones only when already ticked, and any grant no longer listed. */
function offeredBots(
  conversations: readonly ConversationSummary[],
  initial: readonly number[],
): { readonly eligible: readonly ConversationSummary[]; readonly missing: readonly number[] } {
  const eligible = conversations.filter(
    ({ kind, archivedAt, id }) =>
      (kind === "main" || kind === "bot") && (archivedAt === undefined || initial.includes(id)),
  );
  return { eligible, missing: initial.filter((id) => !eligible.some((bot) => bot.id === id)) };
}

/** What the access pages tick, kept while the form is open. */
export function useAccessTicks(policy: SecretPolicy | undefined, bots: readonly number[]) {
  const [ticked, setTicked] = useState<readonly number[]>(bots);
  const [approved, setApproved] = useState<readonly string[]>(policy?.approvedHosts ?? []);
  return {
    ticked,
    tickBot: (id: number, on: boolean) =>
      setTicked((current) => (on ? [...current, id] : current.filter((bot) => bot !== id))),
    approved,
    tickSite: (host: string, on: boolean) =>
      setApproved((current) => (on ? [...current, host] : current.filter((site) => site !== host))),
  };
}

export type AccessTicks = ReturnType<typeof useAccessTicks>;

/** The bots' names as the Bots row says them. */
export function botsSummary(
  ticked: readonly number[],
  conversations: readonly ConversationSummary[],
  label: (conversation: ConversationSummary) => string,
): string {
  if (ticked.length === 0) return "None";
  return ticked
    .map((id) => {
      const bot = conversations.find((conversation) => conversation.id === id);
      return bot === undefined ? `#${id}` : label(bot);
    })
    .join(", ");
}

/** The Bots row: who is ticked, opening the page that ticks them. */
export function BotsRow({
  ticks,
  conversations,
  label,
  onOpen,
}: {
  readonly ticks: AccessTicks;
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
  readonly onOpen: () => void;
}) {
  return (
    <NavRow title="Bots" value={botsSummary(ticks.ticked, conversations, label)} onClick={onOpen} />
  );
}

/** The bots that may use it, each a tick. */
export function BotsPicker({
  initial,
  ticks,
  conversations,
  label,
}: {
  /** The bots ticked when the form opened: an archived one stays offered only then. */
  readonly initial: readonly number[];
  readonly ticks: AccessTicks;
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
}) {
  const { eligible, missing } = offeredBots(conversations, initial);
  return (
    <>
      <Group caption="Bots that may use it">
        {eligible.length === 0 && missing.length === 0 ? (
          <div className="ui-row ui-row--plain">
            <span className="ui-row-title ui-muted">No bots available.</span>
          </div>
        ) : null}
        {eligible.map((bot) => (
          <CheckRow
            key={bot.id}
            name="bots"
            value={bot.id}
            title={label(bot) + (bot.archivedAt === undefined ? "" : " (archived)")}
            checked={ticks.ticked.includes(bot.id)}
            onChange={(event) => ticks.tickBot(bot.id, event.currentTarget.checked)}
          />
        ))}
        {missing.map((id) => (
          <CheckRow
            key={id}
            name="bots"
            value={id}
            title={`#${id} (unavailable)`}
            checked={ticks.ticked.includes(id)}
            onChange={(event) => ticks.tickBot(id, event.currentTarget.checked)}
          />
        ))}
      </Group>
      <Footnote>A bot not ticked here can't use it, whatever it asks.</Footnote>
    </>
  );
}

/** "Ask me": when MiPi asks before a bot uses it. */
export function AskRow({
  access,
  setAccess,
  hostless,
}: {
  readonly access: BotAccess;
  readonly setAccess: (access: BotAccess) => void;
  readonly hostless: boolean;
}) {
  const choices = accessChoices(hostless);
  return (
    <ChoiceRow
      title="Ask me"
      name="botAccess"
      value={access}
      aria-label="Bot access"
      onChange={(event) => {
        const next = choices.find((choice) => choice === event.currentTarget.value);
        if (next !== undefined) setAccess(next);
      }}
    >
      {choices.includes(access) ? null : (
        <option value={access} disabled>
          {askLabel[access]} (needs listed sites)
        </option>
      )}
      {choices.map((choice) => (
        <option key={choice} value={choice}>
          {askLabel[choice]}
        </option>
      ))}
    </ChoiceRow>
  );
}

/** What the chosen mode does, under the group. */
export const accessNote = (access: BotAccess): string => accessHelp[access];

/** The list rows' value for an item's access mode. */
export const accessValue = (access: BotAccess): string => accessLabel[access];

/** The sites already approved under "Ask on first use": untick one to be asked again. */
export function ApprovedSites({
  policy,
  access,
  ticks,
}: {
  readonly policy: SecretPolicy | undefined;
  readonly access: BotAccess;
  readonly ticks: AccessTicks;
}) {
  const stored = policy?.approvedHosts ?? [];
  if (access !== "first-use" || stored.length === 0) return null;
  return (
    <>
      <Group caption="Approved sites">
        {stored.map((host) => (
          <CheckRow
            key={host}
            name="approvedHosts"
            value={host}
            title={host}
            checked={ticks.approved.includes(host)}
            onChange={(event) => ticks.tickSite(host, event.currentTarget.checked)}
          />
        ))}
      </Group>
      <Footnote>Untick a site to be asked again the next time.</Footnote>
    </>
  );
}

/** When it stops working: local time, or never. */
export function ExpiresRow({
  expiry,
  setExpiry,
}: {
  readonly expiry: string;
  readonly setExpiry: (expiry: string) => void;
}) {
  return (
    <FieldRow label="Expires">
      <input
        name="expiresAt"
        type="datetime-local"
        step="0.001"
        aria-label="Expires (optional, local time)"
        value={expiry}
        onChange={(event) => setExpiry(event.currentTarget.value)}
      />
    </FieldRow>
  );
}

/**
 * The access fields as the form's data holds them. Approved sites go back only when the list was shown (the ones left
 * ticked) or the mode left "Ask on first use" (none): otherwise they're left out, and the vault keeps what it has,
 * including a site approved while the form was open. The vault never takes a site from here that it hadn't approved.
 */
export function accessFromForm(
  form: FormData,
  access: BotAccess,
  stored: SecretPolicy | undefined,
): Pick<SecretPolicy, "botAccess" | "bots" | "approvedHosts"> {
  const shown = access === "first-use" && (stored?.approvedHosts?.length ?? 0) > 0;
  return {
    botAccess: access,
    bots: form.getAll("bots").map(Number),
    ...(access !== "first-use"
      ? { approvedHosts: [] }
      : shown
        ? { approvedHosts: form.getAll("approvedHosts").map(String) }
        : {}),
  };
}
