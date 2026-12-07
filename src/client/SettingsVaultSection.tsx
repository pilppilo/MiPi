/**
 * Settings → Vault (MIPI-116): the Logins and Secrets MiPi may use, as two plain lists, like a password manager. A
 * Login is a site, a username and a password; a Secret is an API key with a name and a description. Values are never
 * shown back. Below them, the optional places a value can come from (such as a password manager), each off until
 * turned on here (MIPI-114): off, it isn't offered, has no Connect card, and items that use it refuse. No provider is
 * named here: the list comes from the vault.
 */
import { useEffect, useState } from "react";
import type {
  BotSecretInfo,
  ConversationSummary,
  VaultItem,
  VaultList,
  VaultProviderInfo,
} from "../protocol.ts";
import { storeSetupApi, vaultApi } from "./vault-api.ts";
import { LaneKey, makeLaneKey, type BotNames, VaultItemCard } from "./VaultItems.tsx";
import { PersonalMoveBox } from "./PersonalMoveBox.tsx";
import { VaultLoginForm } from "./VaultLoginForm.tsx";
import { VaultSecretForm } from "./VaultSecretForm.tsx";
import { VaultProviderConnect } from "./VaultProviderConnect.tsx";

type Editor =
  | { readonly kind: "add-login" }
  | { readonly kind: "add-secret" }
  | { readonly kind: "edit"; readonly id: string };

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Vault request failed.";

/** Splits the items into Logins and Secrets: a Login is an item with a sign-in form. */
export function vaultLists(items: readonly BotSecretInfo[]): {
  readonly logins: readonly BotSecretInfo[];
  readonly secrets: readonly BotSecretInfo[];
} {
  const byName = (a: BotSecretInfo, b: BotSecretInfo) => a.name.localeCompare(b.name);
  return {
    logins: items.filter(({ policy }) => policy.login !== undefined).sort(byName),
    secrets: items.filter(({ policy }) => policy.login === undefined).sort(byName),
  };
}

export function SettingsVaultSection({
  disabled,
  conversations,
  label,
}: {
  readonly disabled: boolean;
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
}) {
  const names: BotNames = { conversations, label };
  const [vault, setVault] = useState<VaultList>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [editor, setEditor] = useState<Editor>();
  const [laneKey, setLaneKey] = useState<string>();
  const [switching, setSwitching] = useState<string>();
  const [switchError, setSwitchError] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    void vaultApi.list(controller.signal).then(
      (list) => {
        if (!controller.signal.aborted) setVault(list);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(errorText(failure));
      },
    );
    return () => controller.abort();
  }, [attempt]);

  const refresh = () => {
    setError(undefined);
    setAttempt((current) => current + 1);
  };
  const storeItem = ({ item }: VaultItem) => {
    setVault((current) =>
      current === undefined
        ? current
        : {
            ...current,
            items: current.items.some(({ id }) => id === item.id)
              ? current.items.map((entry) => (entry.id === item.id ? item : entry))
              : [...current.items, item],
          },
    );
  };
  const remove = async (id: string) => {
    await vaultApi.remove(id);
    setEditor((current) => (current?.kind === "edit" && current.id === id ? undefined : current));
    setVault((current) =>
      current === undefined
        ? current
        : { ...current, items: current.items.filter((entry) => entry.id !== id) },
    );
  };
  const toggle = async (provider: VaultProviderInfo, enabled: boolean): Promise<void> => {
    setSwitching(provider.id);
    setSwitchError(undefined);
    try {
      await storeSetupApi.setEnabled(provider.id, enabled);
      refresh();
    } catch (failure) {
      setSwitchError(errorText(failure));
    } finally {
      setSwitching(undefined);
    }
  };

  const locked = vault?.status.state === "locked";
  const edited =
    editor?.kind === "edit" ? vault?.items.find(({ id }) => id === editor.id) : undefined;
  const lists = vaultLists(vault?.items ?? []);
  const optional = (vault?.providers ?? []).filter(({ id }) => id !== "mipi");
  const providerLabel = (id: string) => vault?.providers.find((entry) => entry.id === id)?.label;
  const formProps =
    vault === undefined
      ? undefined
      : {
          providers: vault.providers,
          conversations,
          label,
          locked,
          create: async (input: Parameters<typeof vaultApi.create>[0]) =>
            storeItem(await vaultApi.create(input)),
          update: async (id: string, patch: Parameters<typeof vaultApi.update>[1]) =>
            storeItem(await vaultApi.update(id, patch)),
          close: () => setEditor(undefined),
        };
  const card = (item: BotSecretInfo) => (
    <VaultItemCard
      key={item.id}
      item={item}
      names={names}
      {...(item.provider === "mipi"
        ? {}
        : { providerLabel: providerLabel(item.provider) ?? item.provider })}
      edit={() => setEditor({ kind: "edit", id: item.id })}
      remove={() => remove(item.id)}
    />
  );

  return (
    <section className="settings-section vault-settings" aria-labelledby="vault-settings-heading">
      <header className="settings-section-head">
        <h3 id="vault-settings-heading">Vault</h3>
      </header>
      <p className="vault-muted">
        The logins and secrets MiPi may use for you. No bot ever sees a password or a secret: MiPi
        signs in or sends the key itself, and asks you first.
      </p>
      {error === undefined ? null : (
        <div className="vault-card">
          <p className="vault-error" role="alert">
            {error}
          </p>
          <button className="pill-button" type="button" onClick={refresh}>
            Retry
          </button>
        </div>
      )}
      {vault === undefined || formProps === undefined ? (
        error === undefined ? (
          <p role="status">Loading Vault…</p>
        ) : null
      ) : (
        <>
          {vault.status.state === "locked" ? (
            <div className="vault-card vault-locked" role="status">
              <p>
                <strong>Vault locked.</strong> {vault.status.reason}.
              </p>
              <button
                className="pill-button"
                type="button"
                disabled={laneKey !== undefined}
                onClick={() => setLaneKey(makeLaneKey())}
              >
                Make a lane key
              </button>
            </div>
          ) : null}
          {laneKey === undefined ? null : (
            <LaneKey value={laneKey} close={() => setLaneKey(undefined)} />
          )}

          <PersonalMoveBox
            status={vault.status}
            existing={vault.items}
            conversations={conversations}
            disabled={disabled}
            onMoved={storeItem}
          />
          <section className="vault-list" aria-labelledby="vault-logins-heading">
            <header className="vault-toolbar">
              <h4 id="vault-logins-heading">Logins</h4>
              <button
                className="primary-button"
                type="button"
                disabled={disabled || locked || editor !== undefined}
                onClick={() => setEditor({ kind: "add-login" })}
              >
                Add login
              </button>
            </header>
            {editor?.kind === "add-login" ? <VaultLoginForm {...formProps} /> : null}
            {edited?.policy.login !== undefined ? (
              <VaultLoginForm key={edited.id} item={edited} {...formProps} />
            ) : null}
            {lists.logins.length === 0 ? (
              <p className="vault-muted">
                No logins yet. Add one for a website MiPi should sign in to.
              </p>
            ) : (
              <div className="vault-items">{lists.logins.map(card)}</div>
            )}
          </section>

          <section className="vault-list" aria-labelledby="vault-secrets-heading">
            <header className="vault-toolbar">
              <h4 id="vault-secrets-heading">Secrets</h4>
              <button
                className="primary-button"
                type="button"
                disabled={disabled || locked || editor !== undefined}
                onClick={() => setEditor({ kind: "add-secret" })}
              >
                Add secret
              </button>
            </header>
            {editor?.kind === "add-secret" ? <VaultSecretForm {...formProps} /> : null}
            {edited !== undefined && edited.policy.login === undefined ? (
              <VaultSecretForm key={edited.id} item={edited} {...formProps} />
            ) : null}
            {lists.secrets.length === 0 ? (
              <p className="vault-muted">
                No secrets yet. Add an API key or token MiPi should use.
              </p>
            ) : (
              <div className="vault-items">{lists.secrets.map(card)}</div>
            )}
          </section>

          {optional.length === 0 ? null : (
            <section className="vault-list" aria-labelledby="vault-sources-heading">
              <header className="vault-toolbar">
                <h4 id="vault-sources-heading">Optional sources</h4>
              </header>
              <p className="vault-muted">
                Places a login or secret can come from instead of being typed here. Each is off
                until you turn it on, and MiPi works without them.
              </p>
              {switchError === undefined ? null : (
                <p className="vault-error" role="alert">
                  {switchError}
                </p>
              )}
              {optional.map((provider) => (
                <div key={provider.id} className="vault-source">
                  <label className="vault-check">
                    <input
                      type="checkbox"
                      checked={provider.enabled === true}
                      disabled={disabled || switching !== undefined}
                      onChange={(event) => void toggle(provider, event.currentTarget.checked)}
                    />
                    {provider.label}
                    <span className="vault-muted">
                      {provider.enabled !== true
                        ? " (off)"
                        : provider.setup === undefined
                          ? " (on)"
                          : provider.setup.connected
                            ? " (on, connected)"
                            : " (on, not connected yet)"}
                    </span>
                  </label>
                  {provider.enabled === true && provider.setup !== undefined ? (
                    <VaultProviderConnect
                      provider={{ ...provider, setup: provider.setup }}
                      locked={locked}
                      changed={refresh}
                    />
                  ) : null}
                </div>
              ))}
            </section>
          )}
        </>
      )}
    </section>
  );
}
