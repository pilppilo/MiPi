/**
 * Who may use a Login or a Secret, and when (MIPI-116): the access mode, the bots, the sites already approved under
 * "Ask on first use", and an expiry. Shared by both forms, inside their Advanced section. The checkboxes are read from
 * the form's data (`botAccess`, `bots`, `approvedHosts`); the expiry is controlled by the form, which checks it.
 */
import type { BotAccess, ConversationSummary, SecretPolicy } from "../protocol.ts";
import { accessChoices, accessHelp, accessLabel } from "./vault-forms.ts";

export function VaultAccessFields({
  policy,
  bots,
  access,
  setAccess,
  hostless,
  expiry,
  setExpiry,
  conversations,
  label,
}: {
  /** The stored policy when editing: its approved sites and any grants to bots no longer listed. */
  readonly policy: SecretPolicy | undefined;
  /** The bots ticked when the form opens. */
  readonly bots: readonly number[];
  readonly access: BotAccess;
  readonly setAccess: (access: BotAccess) => void;
  readonly hostless: boolean;
  readonly expiry: string;
  readonly setExpiry: (expiry: string) => void;
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
}) {
  const eligible = conversations.filter(
    ({ kind, archivedAt, id }) =>
      (kind === "main" || kind === "bot") && (archivedAt === undefined || bots.includes(id)),
  );
  const missing = bots.filter((id) => !eligible.some((bot) => bot.id === id));
  const choices = accessChoices(hostless);
  const approved = policy?.approvedHosts ?? [];
  return (
    <>
      <label>
        Bot access
        <select
          name="botAccess"
          value={access}
          onChange={(event) => {
            const next = choices.find((choice) => choice === event.currentTarget.value);
            if (next !== undefined) setAccess(next);
          }}
        >
          {choices.includes(access) ? null : (
            <option value={access} disabled>
              {accessLabel[access]} (needs listed sites)
            </option>
          )}
          {choices.map((choice) => (
            <option key={choice} value={choice}>
              {accessLabel[choice]}
            </option>
          ))}
        </select>
      </label>
      <p className="vault-muted">{accessHelp[access]}</p>
      {access === "first-use" && approved.length > 0 ? (
        <fieldset className="vault-choices">
          <legend>Approved sites</legend>
          <p className="vault-muted">Untick a site to be asked again the next time.</p>
          {approved.map((host) => (
            <label key={host} className="vault-check">
              <input type="checkbox" name="approvedHosts" value={host} defaultChecked />
              {host}
            </label>
          ))}
        </fieldset>
      ) : null}
      <fieldset className="vault-choices">
        <legend>Bots that may use it</legend>
        {eligible.length === 0 && missing.length === 0 ? (
          <p className="vault-muted">No bots available.</p>
        ) : null}
        {eligible.map((bot) => (
          <label key={bot.id} className="vault-check">
            <input
              type="checkbox"
              name="bots"
              value={bot.id}
              defaultChecked={bots.includes(bot.id)}
            />
            {label(bot)}
            {bot.archivedAt === undefined ? "" : " (archived)"}
          </label>
        ))}
        {missing.map((id) => (
          <label key={id} className="vault-check">
            <input type="checkbox" name="bots" value={id} defaultChecked />#{id} (unavailable)
          </label>
        ))}
      </fieldset>
      <label>
        Expires <span className="vault-muted">(optional, local time)</span>
        <input
          name="expiresAt"
          type="datetime-local"
          step="0.001"
          value={expiry}
          onChange={(event) => setExpiry(event.currentTarget.value)}
        />
      </label>
    </>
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
