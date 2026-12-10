/**
 * Settings → Vault (MIPI-116, redrawn on MIPI-130): the Logins and Secrets MiPi may use, as two groups of rows, like a
 * password manager. A Login is a site, a username and a password; a Secret is an API key with a name and what it's
 * for. Each opens on a page of its own. Values are never shown back. Below them, the optional places a value can come
 * from (such as a password manager), each a switch that is off until turned on here (MIPI-114): off, it isn't offered,
 * has no Connect page, and items that use it refuse. No provider is named here: the list comes from the vault.
 */
import { useEffect, useState } from "react";
import type {
  BotSecretInfo,
  ConversationSummary,
  VaultItem,
  VaultList,
  VaultProviderInfo,
} from "../protocol.ts";
import { keyedPage, Page, PageStack, usePages } from "./settings-nav.tsx";
import {
  ActionRow,
  Footnote,
  Group,
  InfoRow,
  NavRow,
  Notice,
  Pill,
  SwitchRow,
} from "./settings-ui.tsx";
import { storeSetupApi, vaultApi } from "./vault-api.ts";
import {
  type BotNames,
  itemValue,
  LaneKey,
  loginDetail,
  makeLaneKey,
  secretDetail,
} from "./VaultItems.tsx";
import { PersonalMoveBox } from "./PersonalMoveBox.tsx";
import { VaultLoginForm } from "./VaultLoginForm.tsx";
import { VaultSecretForm } from "./VaultSecretForm.tsx";
import { VaultProviderConnect } from "./VaultProviderConnect.tsx";

type VaultPage =
  | { readonly kind: "add-login" }
  | { readonly kind: "add-secret" }
  | { readonly kind: "item"; readonly id: string }
  | { readonly kind: "connect"; readonly provider: string };

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Vault request failed.";

/** Splits the items into Logins and Secrets: a Login is an item with a sign-in form. */
export function vaultLists(items: readonly BotSecretInfo[]): {
  readonly logins: readonly BotSecretInfo[];
  readonly secrets: readonly BotSecretInfo[];
  /** OAuth sign-ins a plug connected (MIPI-139): shown, never edited here. */
  readonly connected: readonly BotSecretInfo[];
} {
  const byName = (a: BotSecretInfo, b: BotSecretInfo) => a.name.localeCompare(b.name);
  return {
    logins: items.filter(({ policy }) => policy.login !== undefined).sort(byName),
    secrets: items
      .filter(({ policy }) => policy.login === undefined && policy.oauth === undefined)
      .sort(byName),
    connected: items.filter(({ policy }) => policy.oauth !== undefined).sort(byName),
  };
}

/** What an optional source's switch says under its name. */
export function sourceDetail(provider: VaultProviderInfo): string {
  if (provider.enabled !== true) return "Off";
  if (provider.setup === undefined) return "On";
  return provider.setup.connected ? "On, connected" : "On, not connected yet";
}

/** The footnote under the optional sources: what each does meanwhile. */
function sourcesNote(optional: readonly VaultProviderInfo[]): string {
  const waiting = optional.find(
    ({ enabled, setup }) => enabled === true && setup !== undefined && !setup.connected,
  );
  if (waiting !== undefined) {
    return `${waiting.label} isn't connected yet. Secrets that use it refuse until you connect it.`;
  }
  return "Places a login or secret can come from instead of being typed here. Each is off until you turn it on, and MiPi works without them.";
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
  const [laneKey, setLaneKey] = useState<string>();
  const [switching, setSwitching] = useState<string>();
  const [switchError, setSwitchError] = useState<string>();
  const { pages, open, back } = usePages<VaultPage>();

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
          remove,
          close: () => back({ discard: true }),
        };
  const row = (item: BotSecretInfo) => (
    <NavRow
      key={item.id}
      title={item.name}
      detail={
        item.policy.login === undefined
          ? secretDetail(item, names, providerLabel(item.provider))
          : loginDetail(item)
      }
      value={itemValue(item)}
      label={`${item.name}: ${itemValue(item)}`}
      onClick={() => open({ kind: "item", id: item.id })}
    />
  );

  const list = (
    <Page title="Vault">
      <section className="vault-settings" aria-labelledby="vault-settings-heading">
        <h3 id="vault-settings-heading" className="visually-hidden">
          Vault
        </h3>
        <Footnote>
          The logins and secrets MiPi may use for you. No bot ever sees a password or a secret: MiPi
          signs in or sends the key itself, and asks you first.
        </Footnote>
        {error === undefined ? null : (
          <Notice tone="danger" role="alert" action={<Pill onClick={refresh}>Retry</Pill>}>
            {error}
          </Notice>
        )}
        {vault === undefined || formProps === undefined ? (
          error === undefined ? (
            <Footnote role="status">Loading Vault…</Footnote>
          ) : null
        ) : (
          <>
            {vault.status.state === "locked" ? (
              <Notice
                tone="waiting"
                role="status"
                action={
                  <Pill disabled={laneKey !== undefined} onClick={() => setLaneKey(makeLaneKey())}>
                    Make a lane key
                  </Pill>
                }
              >
                <strong>Vault locked.</strong> {vault.status.reason}.
              </Notice>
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

            <Group
              caption="Logins"
              footnote={
                lists.logins.length === 0
                  ? "No logins yet. Add one for a website MiPi should sign in to."
                  : undefined
              }
            >
              {lists.logins.map(row)}
              <ActionRow disabled={disabled || locked} onClick={() => open({ kind: "add-login" })}>
                Add login
              </ActionRow>
            </Group>

            <Group
              caption="Secrets"
              footnote={
                lists.secrets.length === 0
                  ? "No secrets yet. Add an API key or token MiPi should use."
                  : undefined
              }
            >
              {lists.secrets.map(row)}
              <ActionRow disabled={disabled || locked} onClick={() => open({ kind: "add-secret" })}>
                Add secret
              </ActionRow>
            </Group>

            {lists.connected.length === 0 ? null : (
              <Group
                caption="Connected sign-ins"
                footnote="Services MiPi signed in to with OAuth. Connect, reconnect or disconnect them in Settings → Plugs."
              >
                {lists.connected.map((item) => (
                  <InfoRow
                    key={item.id}
                    title={item.name}
                    detail={item.policy.hosts.join(", ")}
                    value={item.policy.oauth?.reconnect === true ? "Needs reconnect" : "Connected"}
                  />
                ))}
              </Group>
            )}

            {optional.length === 0 ? null : (
              <Group caption="Optional sources" footnote={sourcesNote(optional)}>
                {optional.map((provider) => (
                  <SourceRows
                    key={provider.id}
                    provider={provider}
                    disabled={disabled || switching !== undefined}
                    onToggle={(enabled) => void toggle(provider, enabled)}
                    onConnect={() => open({ kind: "connect", provider: provider.id })}
                  />
                ))}
              </Group>
            )}
            {switchError === undefined ? null : (
              <Footnote tone="danger" role="alert">
                {switchError}
              </Footnote>
            )}
          </>
        )}
      </section>
    </Page>
  );

  const pageFor = (page: VaultPage) => {
    if (vault === undefined || formProps === undefined) return null;
    switch (page.kind) {
      case "add-login":
        return <VaultLoginForm key="add-login" {...formProps} />;
      case "add-secret":
        return <VaultSecretForm key="add-secret" {...formProps} />;
      case "item": {
        const item = vault.items.find(({ id }) => id === page.id);
        // Deleted, or gone in a reload: the page has nothing left to show.
        if (item === undefined) return null;
        return item.policy.login === undefined ? (
          <VaultSecretForm key={item.id} item={item} {...formProps} />
        ) : (
          <VaultLoginForm key={item.id} item={item} {...formProps} />
        );
      }
      case "connect": {
        const provider = vault.providers.find(({ id }) => id === page.provider);
        if (provider?.setup === undefined) return null;
        return (
          <VaultProviderConnect
            key={provider.id}
            provider={{ ...provider, setup: provider.setup }}
            locked={locked}
            changed={refresh}
          />
        );
      }
      default: {
        const _: never = page;
        return _;
      }
    }
  };

  return (
    <PageStack>
      {[keyedPage("list", list), ...pages.map(({ key, page }) => keyedPage(key, pageFor(page)))]}
    </PageStack>
  );
}

/** An optional source: its switch, and a way to connect it while it is on. */
function SourceRows({
  provider,
  disabled,
  onToggle,
  onConnect,
}: {
  readonly provider: VaultProviderInfo;
  readonly disabled: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly onConnect: () => void;
}) {
  const on = provider.enabled === true;
  return (
    <>
      <SwitchRow
        title={provider.label}
        detail={sourceDetail(provider)}
        checked={on}
        disabled={disabled}
        onChange={onToggle}
      />
      {on && provider.setup !== undefined ? (
        provider.setup.connected ? (
          <NavRow title={`${provider.label} account`} value="Connected" onClick={onConnect} />
        ) : (
          <ActionRow onClick={onConnect}>Connect {provider.label}</ActionRow>
        )
      ) : null}
    </>
  );
}
