/**
 * Add or edit a Secret (MIPI-116, redrawn on MIPI-130): an API key or token with a name, what it's for and its value,
 * on a page of its own. MiPi sends it in a request header (by default `Authorization: Bearer …`), never in the URL,
 * and no bot ever sees it. With no sites listed, MiPi asks before its first use on each site. Who may use it sits on
 * the page; the header, methods, paths and port on pages of their own. A Secret stays a Secret: it never becomes a
 * Login.
 */
import { type SubmitEvent, useEffect, useId, useState } from "react";
import {
  HTTP_METHODS,
  MAX_SECRET_LENGTH,
  type BotAccess,
  type BotSecretInfo,
  type BotSecretPatch,
  type ConversationSummary,
  type HttpMethod,
  type NewBotSecret,
  type SecretPolicy,
  type VaultProviderInfo,
} from "../protocol.ts";
import { Page, SubPages, useDirty, useSubPage } from "./settings-nav.tsx";
import {
  ChoiceRow,
  DeleteRow,
  FieldRow,
  Footnote,
  Group,
  MaskedRow,
  NavRow,
  Pill,
  PILL_ICONS,
  SwitchRow,
} from "./settings-ui.tsx";
import { HEADER_NAME, SECRET_AUTH_TYPES } from "./vault-presets.ts";
import {
  defaultBots,
  expiryOf,
  lines,
  localDateTime,
  minValueLength,
  missingSourceValue,
  NEW_ITEM_ACCESS,
  offeredProviders,
  siteHost,
  valueEntry,
} from "./vault-forms.ts";
import {
  accessFromForm,
  accessNote,
  ApprovedSites,
  AskRow,
  BotsPicker,
  BotsRow,
  ExpiresRow,
  useAccessTicks,
} from "./VaultAccessFields.tsx";
import { type BotNames, lastUsedText, SecretAudit } from "./VaultItems.tsx";
import { VaultChoicePicker } from "./VaultChoicePicker.tsx";

/** The header a new Secret goes in. */
export const DEFAULT_INJECT: SecretPolicy["inject"] = SECRET_AUTH_TYPES.bearer.inject;

/** Whether a saved Secret has settings beyond the defaults (its header, sites, methods, paths, port, expiry). */
export function secretHasAdvanced(item: BotSecretInfo): boolean {
  const { port, paths, expiresAt, methods, inject, hosts } = item.policy;
  return (
    hosts.length > 0 ||
    port !== undefined ||
    Boolean(paths?.length) ||
    expiresAt !== undefined ||
    methods.length !== 1 ||
    methods[0] !== "GET" ||
    inject.header !== DEFAULT_INJECT.header ||
    inject.template !== DEFAULT_INJECT.template
  );
}

/** A Secret's category from its header: kept as saved when editing, otherwise a bearer token or an API key. */
export function secretCategory(
  item: BotSecretInfo | undefined,
  inject: SecretPolicy["inject"],
): string {
  if (item !== undefined) return item.category;
  return inject.header.toLowerCase() === "authorization" && inject.template === "Bearer {}"
    ? SECRET_AUTH_TYPES.bearer.category
    : SECRET_AUTH_TYPES["api-key"].category;
}

type HeaderKind = "bearer" | "api-key" | "custom";

/** Which of the header choices a header is: a bearer token, an API key header, or one of its own. */
export function headerKind(inject: SecretPolicy["inject"]): HeaderKind {
  for (const kind of ["bearer", "api-key"] as const) {
    const preset = SECRET_AUTH_TYPES[kind].inject;
    if (preset.header === inject.header && preset.template === inject.template) return kind;
  }
  return "custom";
}

type SecretPage = "bots" | "sites" | "sending" | "audit";

export function VaultSecretForm({
  item,
  providers,
  conversations,
  label,
  locked,
  create,
  update,
  remove,
  close,
}: {
  readonly item?: BotSecretInfo;
  readonly providers: readonly VaultProviderInfo[];
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
  readonly locked: boolean;
  readonly create: (input: NewBotSecret) => Promise<void>;
  readonly update: (id: string, patch: BotSecretPatch) => Promise<void>;
  /** Deletes the item (an edit page's red row). */
  readonly remove?: (id: string) => Promise<void>;
  /** Back to the Vault: after a save, a delete or Cancel. */
  readonly close: () => void;
}) {
  const formId = useId();
  const policy = item?.policy;
  const names: BotNames = { conversations, label };
  const [name, setName] = useState(item?.name ?? "");
  const [provider, setProvider] = useState(item?.provider ?? "mipi");
  const [replace, setReplace] = useState(false);
  const replacing = item === undefined || (replace && !locked);
  const [inject, setInject] = useState(policy?.inject ?? DEFAULT_INJECT);
  const [custom, setCustom] = useState(headerKind(policy?.inject ?? DEFAULT_INJECT) === "custom");
  const [hosts, setHosts] = useState(policy?.hosts.join("\n") ?? "");
  const [methods, setMethods] = useState<readonly HttpMethod[]>(policy?.methods ?? ["GET"]);
  const [paths, setPaths] = useState(policy?.paths?.join("\n") ?? "");
  const [port, setPort] = useState(policy?.port?.toString() ?? "");
  const [access, setAccess] = useState<BotAccess>(policy?.botAccess ?? NEW_ITEM_ACCESS);
  const [expiry, setExpiry] = useState(localDateTime(policy?.expiresAt));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const { page, stack, open, show, back } = useSubPage<SecretPage>();
  useDirty(dirty);

  const offered = offeredProviders(providers, "secret");
  const providerInfo = providers.find(({ id }) => id === provider);
  const builtIn = provider === "mipi";
  const entry = valueEntry(providerInfo);
  const minValue = minValueLength(builtIn, false);
  const allowedHosts = lines(hosts).map(siteHost);
  const hostless = allowedHosts.length === 0;
  // A Secret with no listed sites must ask about each new one: "Allow reads without asking" needs listed sites.
  useEffect(() => {
    if (hostless && access === "auto") setAccess(NEW_ITEM_ACCESS);
  }, [hostless]);
  // Leaving Replace (or the vault locking under the form) puts the saved provider back, and a lock clears it, so
  // unlocking doesn't re-open Replace. Replacing an item whose source is off moves it to Typed here.
  useEffect(() => {
    if (item === undefined) return;
    if (!replacing) {
      if (locked) setReplace(false);
      setProvider(item.provider);
    } else if (!offered.some(({ id }) => id === item.provider)) {
      setProvider("mipi");
    }
  }, [replacing]);
  const bots = policy?.bots ?? defaultBots(conversations);
  const ticks = useAccessTicks(policy, bots);
  const pathPrefixes = lines(paths);
  const setMethod = (method: HttpMethod, checked: boolean): void => {
    setDirty(true);
    setMethods((current) =>
      HTTP_METHODS.filter((candidate) =>
        candidate === method ? checked : current.includes(candidate),
      ),
    );
  };

  const save = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy || (locked && item === undefined)) return;
    const form = new FormData(event.currentTarget);
    const value = String(form.get("value") ?? "");
    if (name.trim() === "") {
      setError("Enter a name.");
      return;
    }
    if (replacing && value.length < minValue) {
      setError(
        builtIn
          ? `Enter at least ${minValue} characters.`
          : missingSourceValue(entry, "secret", providerInfo?.label ?? provider),
      );
      return;
    }
    // A check that fails brings up the page its field is on: the header is on this page for a new secret and under
    // How it's sent for a saved one; the expiry the other way round (MIPI-130 review).
    const header = inject.header.trim();
    if (!HEADER_NAME.test(header)) {
      if (item !== undefined) show("sending");
      setError("Enter a valid header name.");
      return;
    }
    if (inject.template.split("{}").length !== 2) {
      if (item !== undefined) show("sending");
      setError("Use {} exactly once in the header template, where the value goes.");
      return;
    }
    if (methods.length === 0) {
      show("sending");
      setError("Select at least one HTTP method.");
      return;
    }
    if (pathPrefixes.some((path) => !path.startsWith("/"))) {
      show("sending");
      setError("Start each path prefix with /.");
      return;
    }
    const expires = expiryOf(expiry, policy?.expiresAt);
    if (!expires.ok) {
      if (item === undefined) show("sending");
      setError("Enter a valid expiry.");
      return;
    }
    const nextInject = { header, template: inject.template };
    const change = {
      category: secretCategory(item, nextInject),
      name: name.trim(),
      hint: String(form.get("hint") ?? "").trim() || null,
      policy: {
        ...accessFromForm(form, access, policy),
        hosts: allowedHosts,
        methods,
        inject: nextInject,
        ...(port === "" ? {} : { port: Number(port) }),
        ...(pathPrefixes.length === 0 ? {} : { paths: pathPrefixes }),
        ...(expires.at === undefined ? {} : { expiresAt: expires.at }),
      },
    };
    setBusy(true);
    setError(undefined);
    try {
      if (item === undefined) await create({ ...change, provider, value });
      else await update(item.id, { ...change, ...(replacing ? { provider, value } : {}) });
      setDirty(false);
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't save the secret.");
    } finally {
      setBusy(false);
    }
  };

  const title = item === undefined ? "New secret" : item.name;
  const kind = custom ? "custom" : headerKind(inject);
  const saveLabel = busy ? "Saving…" : item === undefined ? "Add" : "Save";
  const sentIn = `MiPi sends it in the ${inject.header.trim() || "request"} header. No bot ever sees it.`;

  const valueRows = (
    <>
      {replacing && offered.length > 1 ? (
        <ChoiceRow
          title="Comes from"
          value={provider}
          onChange={(choiceValue) => setProvider(choiceValue)}
          options={[
            ...(offered.some(({ id }) => id === provider)
              ? []
              : [{ value: provider, label: `${provider} (turned off)`, disabled: true }]),
            ...offered.map(({ id, label: providerLabel }) => ({
              value: id,
              label: id === "mipi" ? "Typed here" : providerLabel,
            })),
          ]}
        />
      ) : null}
      {!replacing ? null : entry === "pick" && providerInfo !== undefined ? (
        <VaultChoicePicker
          key={provider}
          provider={providerInfo}
          kind="secret"
          invalid={error === "Choose the secret."}
          picked={(choice) => {
            if (error === "Choose the secret.") setError(undefined);
            if (name.trim() === "") setName(choice.label.slice(0, 80));
          }}
        />
      ) : entry === "connect-first" && providerInfo !== undefined ? null : (
        <FieldRow label={builtIn ? "Value" : "Reference"}>
          <input
            key={provider}
            name="value"
            type="password"
            autoComplete="off"
            spellCheck={false}
            minLength={minValue}
            maxLength={MAX_SECRET_LENGTH}
            placeholder={
              builtIn ? "Paste it here" : `Its reference in ${providerInfo?.label ?? provider}`
            }
            aria-label={builtIn ? "Value" : `Reference in ${providerInfo?.label ?? provider}`}
            required
          />
        </FieldRow>
      )}
      {replacing ? null : (
        <MaskedRow
          label="Value"
          value={
            item !== undefined && item.provider !== "mipi"
              ? `From ${providerInfo?.label ?? item.provider}`
              : "••••••••••"
          }
          action="Replace"
          disabled={locked}
          onAction={() => {
            setDirty(true);
            setReplace(true);
          }}
        />
      )}
    </>
  );

  const sitesField = (
    <FieldRow label="Sites">
      <textarea
        name="hosts"
        rows={1}
        value={hosts}
        aria-label="Sites (optional, comma or line separated)"
        placeholder="Any site: MiPi asks before the first use on each"
        onChange={(event) => setHosts(event.currentTarget.value)}
      />
    </FieldRow>
  );

  // On every page, so it shows wherever the owner is when a check fails or the save is refused (MIPI-130 review).
  const errorNote =
    error === undefined ? null : (
      <Footnote tone="danger" role="alert">
        {error}
      </Footnote>
    );

  const main = (
    <Page
      title={title}
      backLabel="Vault"
      actions={
        <Pill
          primary
          type="submit"
          form={formId}
          icon={PILL_ICONS.save}
          disabled={busy || !dirty || (locked && item === undefined)}
        >
          {saveLabel}
        </Pill>
      }
    >
      {item === undefined ? (
        <Footnote>
          An API key or token. MiPi sends it in a request header and no bot ever sees it. For a
          website you sign in to with a password, add a login instead.
        </Footnote>
      ) : null}
      <Group label={title}>
        <FieldRow label="Name">
          <input
            name="name"
            value={name}
            placeholder="GitHub token"
            onChange={(event) => setName(event.currentTarget.value)}
            maxLength={80}
            required
          />
        </FieldRow>
        <FieldRow label="For">
          <input
            name="hint"
            defaultValue={item?.hint}
            maxLength={120}
            aria-label="Description (optional, what it's for)"
            placeholder="What it's for (optional)"
          />
        </FieldRow>
        {valueRows}
      </Group>
      {replacing && entry === "connect-first" && providerInfo !== undefined ? (
        <Footnote role="status">
          Connect {providerInfo.label} in the Vault first, then pick the secret here.
        </Footnote>
      ) : null}
      {item === undefined ? null : <Footnote>{sentIn}</Footnote>}
      {item === undefined ? (
        <Group caption="How it's sent">
          <HeaderRows kind={kind} inject={inject} setInject={setInject} setCustom={setCustom} />
          {sitesField}
        </Group>
      ) : null}
      <Group caption="Who may use it" footnote={accessNote(access)}>
        <BotsRow
          ticks={ticks}
          conversations={conversations}
          label={label}
          onOpen={() => open("bots")}
        />
        {item === undefined ? null : (
          <NavRow
            title="Sites"
            value={hostless ? "Any, asked first" : allowedHosts.join(", ")}
            onClick={() => open("sites")}
          />
        )}
        <AskRow access={access} setAccess={setAccess} hostless={hostless} />
        {item === undefined ? null : <ExpiresRow expiry={expiry} setExpiry={setExpiry} />}
      </Group>
      <Group label="More">
        <NavRow
          title={item === undefined ? "More options" : "How it's sent"}
          value={
            item === undefined
              ? undefined
              : `${inject.header}${methods.length === 1 && methods[0] === "GET" ? "" : ` · ${methods.join(", ")}`}`
          }
          onClick={() => open("sending")}
        />
        {item === undefined ? null : (
          <NavRow title="Audit" value={lastUsedText(item)} onClick={() => open("audit")} />
        )}
      </Group>
      {errorNote}
      {item === undefined || remove === undefined ? null : (
        <DeleteRow
          label="Delete secret"
          name={item.name}
          note="The audit stays."
          disabled={busy}
          onDelete={async () => {
            await remove(item.id);
            setDirty(false);
            close();
          }}
        />
      )}
    </Page>
  );

  return (
    <form
      id={formId}
      className="settings-form"
      aria-label={item === undefined ? "Add secret" : `Edit ${item.name}`}
      onSubmit={save}
      onChange={() => setDirty(true)}
      onInput={() => setDirty(true)}
    >
      <fieldset className="ui-fieldset" disabled={busy}>
        <SubPages
          stack={stack}
          main={main}
          onReveal={show}
          pages={[
            [
              "bots",
              <Page title="Bots" backLabel={title} onBack={back}>
                <BotsPicker
                  initial={bots}
                  ticks={ticks}
                  conversations={conversations}
                  label={label}
                />
                {errorNote}
              </Page>,
            ],
            [
              "sending",
              <Page
                title={item === undefined ? "More options" : "How it's sent"}
                backLabel={title}
                onBack={back}
              >
                {item === undefined ? null : (
                  <Group label="Header">
                    <HeaderRows
                      kind={kind}
                      inject={inject}
                      setInject={setInject}
                      setCustom={setCustom}
                    />
                  </Group>
                )}
                {item === undefined ? (
                  <Group label="Expiry">
                    <ExpiresRow expiry={expiry} setExpiry={setExpiry} />
                  </Group>
                ) : null}
                <Group caption="HTTP methods">
                  {HTTP_METHODS.map((method) => (
                    <SwitchRow
                      key={method}
                      title={method}
                      checked={methods.includes(method)}
                      onChange={(checked) => setMethod(method, checked)}
                    />
                  ))}
                </Group>
                <Group caption="Where on the site">
                  <FieldRow label="Paths">
                    <textarea
                      name="paths"
                      rows={1}
                      value={paths}
                      aria-label="Path prefixes (optional, comma or line separated)"
                      placeholder="Any path (or /v1, /repos)"
                      onChange={(event) => setPaths(event.currentTarget.value)}
                    />
                  </FieldRow>
                  <FieldRow label="Port">
                    <input
                      name="port"
                      type="number"
                      min={1}
                      max={65535}
                      placeholder="443"
                      aria-label="Port (optional)"
                      value={port}
                      onChange={(event) => setPort(event.currentTarget.value)}
                    />
                  </FieldRow>
                </Group>
                {errorNote}
              </Page>,
            ],
            ...(item === undefined
              ? []
              : ([
                  [
                    "sites",
                    <Page title="Sites" backLabel={title} onBack={back}>
                      <Group
                        label="Sites"
                        footnote="With no sites listed, MiPi asks before its first use on each site."
                      >
                        {sitesField}
                      </Group>
                      <ApprovedSites policy={policy} access={access} ticks={ticks} />
                      {errorNote}
                    </Page>,
                  ],
                  [
                    "audit",
                    <Page title="Audit" backLabel={title} onBack={back}>
                      {page === "audit" ? <SecretAudit id={item.id} names={names} /> : null}
                      {errorNote}
                    </Page>,
                  ],
                ] as const)),
          ]}
        />
      </fieldset>
    </form>
  );
}

/** The header the value goes in: a bearer token, an API key header, or one of its own (its name and template). */
function HeaderRows({
  kind,
  inject,
  setInject,
  setCustom,
}: {
  readonly kind: HeaderKind;
  readonly inject: SecretPolicy["inject"];
  readonly setInject: (inject: SecretPolicy["inject"]) => void;
  readonly setCustom: (custom: boolean) => void;
}) {
  return (
    <>
      <ChoiceRow
        title="Header"
        value={kind}
        onChange={(choiceValue) => {
          const next = choiceValue;
          if (next === "bearer" || next === "api-key") {
            setCustom(false);
            setInject(SECRET_AUTH_TYPES[next].inject);
          } else {
            setCustom(true);
          }
        }}
        options={[
          { value: "bearer", label: SECRET_AUTH_TYPES.bearer.label },
          { value: "api-key", label: SECRET_AUTH_TYPES["api-key"].label },
          { value: "custom", label: SECRET_AUTH_TYPES.custom.label },
        ]}
      />
      {kind === "custom" ? (
        <>
          <FieldRow label="Name">
            <input
              name="header"
              value={inject.header}
              aria-label="Header"
              onChange={(event) => setInject({ ...inject, header: event.currentTarget.value })}
              required
            />
          </FieldRow>
          <FieldRow label="Template">
            <input
              name="template"
              value={inject.template}
              aria-label="Header template ({} is the value)"
              onChange={(event) => setInject({ ...inject, template: event.currentTarget.value })}
              required
            />
          </FieldRow>
        </>
      ) : null}
    </>
  );
}
