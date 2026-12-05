/**
 * Settings → Vault (MIPI-114): turn on the vault providers the owner connects in the Vault, such as a password manager.
 * Each is off until turned on here; off, the Vault shows no Connect card for it, it isn't offered for new secrets, and
 * secrets that use it refuse. The list comes from the provider list, so no provider is named here.
 */
import { useEffect, useState } from "react";
import type { VaultProviderInfo } from "../protocol.ts";
import { storeSetupApi, vaultApi } from "./vault-api.ts";

type Optional = VaultProviderInfo & { readonly setup: NonNullable<VaultProviderInfo["setup"]> };

export function SettingsVaultSection({ disabled }: { readonly disabled: boolean }) {
  const [providers, setProviders] = useState<readonly Optional[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();

  const load = async (signal?: AbortSignal): Promise<void> => {
    try {
      const list = await vaultApi.list(signal);
      setProviders(
        list.providers.flatMap((provider) =>
          provider.setup === undefined ? [] : [{ ...provider, setup: provider.setup }],
        ),
      );
      setError(undefined);
    } catch (failure) {
      if (signal?.aborted === true) return;
      setError(failure instanceof Error ? failure.message : "Couldn't load the vault.");
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, []);

  const toggle = async (provider: Optional, enabled: boolean): Promise<void> => {
    setBusy(provider.id);
    setError(undefined);
    try {
      await storeSetupApi.setEnabled(provider.id, enabled);
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't change it.");
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section className="settings-section" aria-labelledby="vault-settings-heading">
      <header className="settings-section-head">
        <h3 id="vault-settings-heading">Vault</h3>
      </header>
      <p className="vault-muted">
        Optional places MiPi can read logins from. Each is off until you turn it on. Once on,
        connect it in Vault → Bot secrets.
      </p>
      {error === undefined ? null : (
        <p className="vault-error" role="alert">
          {error}
        </p>
      )}
      {providers === undefined && error === undefined ? (
        <p className="vault-muted">Loading…</p>
      ) : null}
      {providers?.length === 0 ? <p className="vault-muted">Nothing optional to turn on.</p> : null}
      {providers?.map((provider) => (
        <label key={provider.id} className="vault-check">
          <input
            type="checkbox"
            checked={provider.setup.enabled}
            disabled={disabled || busy !== undefined}
            onChange={(event) => void toggle(provider, event.currentTarget.checked)}
          />
          {provider.label}
          <span className="vault-muted">
            {provider.setup.enabled
              ? provider.setup.connected
                ? " (on, connected)"
                : " (on, not connected yet)"
              : " (off)"}
          </span>
        </label>
      ))}
    </section>
  );
}
