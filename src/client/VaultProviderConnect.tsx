/**
 * Connecting a vault provider from the Vault (MIPI-112): one card per provider that has a setup, with its Connect form.
 * The form is built from the fields the provider names, so no provider is named here. A `local` field (a master
 * password) never leaves the browser: the provider says how to derive a key from it, the browser derives it
 * (`passphrase-kdf.ts`) and only that key is sent. Secret fields are masked and cleared after each try.
 */
import { useState, type SubmitEvent } from "react";
import type { VaultProviderInfo } from "../protocol.ts";
import { toBase64 } from "../lib/vault-key.ts";
import { derivePassphraseKey } from "./passphrase-kdf.ts";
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
  const { setup } = provider;
  const [open, setOpen] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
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
      setOpen(false);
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
      setConfirmDisconnect(false);
      changed();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="vault-card" aria-label={provider.label}>
      <h3>{provider.label}</h3>
      <p className="vault-muted">
        {setup.connected
          ? "Connected. Its credential is kept encrypted in this Vault."
          : "Not connected. Secrets that use it refuse until you connect it."}
      </p>
      {open ? (
        <form className="vault-form" aria-label={`Connect ${provider.label}`} onSubmit={connect}>
          {setup.help === undefined ? null : (
            <ul className="vault-muted">
              {setup.help.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          <fieldset className="vault-fields" disabled={busy}>
            {setup.fields.map((field) => (
              <label key={field.name}>
                {field.label}
                {field.local ? <span className="vault-muted"> (stays in this browser)</span> : null}
                <input
                  name={field.name}
                  type={field.secret ? "password" : "text"}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={1024}
                  required
                />
              </label>
            ))}
          </fieldset>
          {status === undefined ? null : <p role="status">{status}</p>}
          {error === undefined ? null : (
            <p className="vault-error" role="alert">
              {error}
            </p>
          )}
          <div className="vault-actions">
            <button className="primary-button" type="submit" disabled={busy || locked}>
              Connect
            </button>
            <button
              className="pill-button"
              type="button"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                setError(undefined);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          {error === undefined ? null : (
            <p className="vault-error" role="alert">
              {error}
            </p>
          )}
          <div className="vault-actions">
            <button
              className={setup.connected ? "pill-button" : "primary-button"}
              type="button"
              disabled={busy || locked}
              onClick={() => setOpen(true)}
            >
              {setup.connected ? "Reconnect" : "Connect"}
            </button>
            {setup.connected && !confirmDisconnect ? (
              <button
                className="pill-button"
                type="button"
                disabled={busy}
                onClick={() => setConfirmDisconnect(true)}
              >
                Disconnect
              </button>
            ) : null}
          </div>
          {setup.connected && confirmDisconnect ? (
            <div className="vault-delete" role="group" aria-label="Confirm disconnect">
              <p>
                Disconnect {provider.label}? Secrets that use it refuse until you connect it again.
                Backups taken before now still hold the connection, encrypted under the lane key. To
                revoke MiPi's access, rotate the account's API key at the provider too.
              </p>
              <div className="vault-actions">
                <button
                  type="button"
                  className="pill-button vault-danger"
                  disabled={busy}
                  onClick={disconnect}
                >
                  {busy ? "Disconnecting…" : "Disconnect"}
                </button>
                <button
                  type="button"
                  className="pill-button"
                  disabled={busy}
                  onClick={() => {
                    setConfirmDisconnect(false);
                    setError(undefined);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
