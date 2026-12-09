/**
 * Connecting a vault provider from the Vault (MIPI-112, redrawn on MIPI-130): a page per provider that has a setup,
 * with its fields as rows. The form is built from the fields the provider names, so no provider is named here. A
 * `local` field (a master password) never leaves the browser: the provider says how to derive a key from it, the
 * browser derives it (`passphrase-kdf.ts`) and only that key is sent. Secret fields are masked and cleared after each
 * try. The server it talks to is chosen per lane, never here.
 */
import { useId, useState, type SubmitEvent } from "react";
import type { VaultProviderInfo } from "../protocol.ts";
import { toBase64 } from "../lib/vault-key.ts";
import { derivePassphraseKey } from "./passphrase-kdf.ts";
import { Page } from "./settings-nav.tsx";
import {
  ActionRow,
  DeleteRow,
  FieldRow,
  Footnote,
  Group,
  InfoRow,
  Pill,
  PILL_ICONS,
} from "./settings-ui.tsx";
import { storeSetupApi } from "./vault-api.ts";

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Couldn't connect the provider.";

export function VaultProviderConnect({
  provider,
  locked,
  changed,
}: {
  readonly provider: VaultProviderInfo & {
    readonly setup: NonNullable<VaultProviderInfo["setup"]>;
  };
  readonly locked: boolean;
  /** Called after connecting or disconnecting, so the list reloads. */
  readonly changed: () => void;
}) {
  const formId = useId();
  const { setup } = provider;
  // Not connected: the fields at once. Connected: Reconnect shows them again. Read from the provider each render, so
  // a Disconnect that lands shows the fields, not a stale "Connected" (MIPI-130 review).
  const [reconnecting, setReconnecting] = useState(false);
  const open = !setup.connected || reconnecting;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();

  const connect = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const value = (name: string) => String(form.get(name) ?? "");
    const fields: Record<string, string> = {};
    let passphrase: string | undefined;
    for (const field of setup.fields) {
      if (field.local) passphrase = value(field.name);
      else fields[field.name] = field.secret ? value(field.name) : value(field.name).trim();
    }
    // The secret inputs are cleared at once: what was typed now lives only in this call.
    for (const field of setup.fields) {
      if (!field.secret) continue;
      const input = formElement.elements.namedItem(field.name);
      if (input instanceof HTMLInputElement) input.value = "";
    }
    setBusy(true);
    setError(undefined);
    try {
      setStatus("Checking the account…");
      const { kdf } = await storeSetupApi.begin(provider.id, fields);
      let key = "";
      if (passphrase !== undefined) {
        setStatus(
          kdf.kind === "argon2id"
            ? "Deriving the key in this browser (Argon2id, a few seconds)…"
            : "Deriving the key in this browser…",
        );
        const derived = await derivePassphraseKey(passphrase, kdf, (progress) =>
          setStatus(`Deriving the key in this browser… ${Math.round(progress * 100)}%`),
        );
        key = toBase64(derived);
        derived.fill(0);
      }
      setStatus("Connecting…");
      await storeSetupApi.finish(provider.id, fields, key);
      setReconnecting(false);
      changed();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      passphrase = undefined;
      setStatus(undefined);
      setBusy(false);
    }
  };

  const disconnect = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await storeSetupApi.disconnect(provider.id);
      setReconnecting(false);
      changed();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={setup.connected ? provider.label : `Connect ${provider.label}`}
      backLabel="Vault"
      actions={
        open ? (
          <Pill
            primary
            icon={PILL_ICONS.save}
            type="submit"
            form={formId}
            disabled={busy || locked}
          >
            {setup.connected ? "Reconnect" : "Connect"}
          </Pill>
        ) : undefined
      }
    >
      <section aria-label={provider.label}>
        <Footnote>
          {setup.connected
            ? "Connected. Its credential is kept encrypted in this Vault."
            : "Not connected. Secrets that use it refuse until you connect it."}
        </Footnote>
        {open ? (
          <form id={formId} aria-label={`Connect ${provider.label}`} onSubmit={connect}>
            <fieldset className="ui-fieldset" disabled={busy}>
              <Group label={`${provider.label} account`} className="ui-group--wide-keys">
                {setup.fields.map((field) => (
                  <FieldRow key={field.name} label={field.label}>
                    <input
                      name={field.name}
                      type={field.secret ? "password" : "text"}
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={1024}
                      aria-label={
                        field.local ? `${field.label} (stays in this browser)` : field.label
                      }
                      placeholder={field.local ? "Stays in this browser" : "Required"}
                      required
                    />
                  </FieldRow>
                ))}
              </Group>
            </fieldset>
            {setup.help === undefined ? null : (
              <ul className="ui-footnote ui-footnote-list">
                {setup.help.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            {status === undefined ? null : <Footnote role="status">{status}</Footnote>}
          </form>
        ) : (
          <Group label="Connection">
            <InfoRow title="Status" value="Connected" />
            <ActionRow disabled={busy || locked} onClick={() => setReconnecting(true)}>
              Reconnect
            </ActionRow>
          </Group>
        )}
        {error === undefined ? null : (
          <Footnote tone="danger" role="alert">
            {error}
          </Footnote>
        )}
        {setup.connected ? (
          <DeleteRow
            label="Disconnect"
            verb="Disconnect"
            name={provider.label}
            note="Secrets that use it refuse until you connect it again. Backups taken before now still hold the connection, encrypted under the lane key. To revoke MiPi's access, rotate the account's API key at the provider too."
            disabled={busy}
            onDelete={disconnect}
          />
        ) : null}
      </section>
    </Page>
  );
}
