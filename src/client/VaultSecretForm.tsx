/**
 * Add or edit a Secret (MIPI-116): an API key or token with a name, a description and its value. MiPi sends it in a
 * request header (by default `Authorization: Bearer …`), never in the URL, and no bot ever sees it. With no sites
 * listed, MiPi asks before its first use on each site. The header, sites, methods, paths, port, expiry and who may use
 * it wait under Advanced. A Secret stays a Secret: it never becomes a Login.
 */
import { type SubmitEvent, useEffect, useRef, useState } from "react";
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
import { VaultChoicePicker } from "./VaultChoicePicker.tsx";
import { accessFromForm, VaultAccessFields } from "./VaultAccessFields.tsx";

/** The header a new Secret goes in. */
export const DEFAULT_INJECT: SecretPolicy["inject"] = SECRET_AUTH_TYPES.bearer.inject;

/** Whether a saved Secret has settings beyond the defaults, so its Advanced section opens. */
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

export function VaultSecretForm({
  item,
  providers,
  conversations,
  label,
  locked,
  create,
  update,
  close,
}: {
  readonly item?: BotSecretInfo;
  readonly providers: readonly VaultProviderInfo[];
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
  readonly locked: boolean;
  readonly create: (input: NewBotSecret) => Promise<void>;
  readonly update: (id: string, patch: BotSecretPatch) => Promise<void>;
  readonly close: () => void;
}) {
  const policy = item?.policy;
  const [name, setName] = useState(item?.name ?? "");
  const [provider, setProvider] = useState(item?.provider ?? "mipi");
  const [replace, setReplace] = useState(false);
  const replacing = item === undefined || (replace && !locked);
  const [inject, setInject] = useState(policy?.inject ?? DEFAULT_INJECT);
  const [hosts, setHosts] = useState(policy?.hosts.join("\n") ?? "");
  const [methods, setMethods] = useState<readonly HttpMethod[]>(policy?.methods ?? ["GET"]);
  const [paths, setPaths] = useState(policy?.paths?.join("\n") ?? "");
  const [port, setPort] = useState(policy?.port?.toString() ?? "");
  const [access, setAccess] = useState<BotAccess>(policy?.botAccess ?? NEW_ITEM_ACCESS);
  const [expiry, setExpiry] = useState(localDateTime(policy?.expiresAt));
  const [advancedOpen, setAdvancedOpen] = useState(item !== undefined && secretHasAdvanced(item));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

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
  // Unticking Replace value (or the vault locking under the form) puts the saved provider back, and a lock clears the
  // tick so unlocking doesn't re-open Replace. Ticking it on an item whose source is off moves it to Typed here.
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
  const pathPrefixes = lines(paths);
  const setMethod = (method: HttpMethod, checked: boolean): void => {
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
    const header = inject.header.trim();
    if (!HEADER_NAME.test(header)) {
      setAdvancedOpen(true);
      setError("Enter a valid header name under Advanced.");
      return;
    }
    if (inject.template.split("{}").length !== 2) {
      setAdvancedOpen(true);
      setError("Use {} exactly once in the header template, where the value goes.");
      return;
    }
    if (methods.length === 0) {
      setAdvancedOpen(true);
      setError("Select at least one HTTP method under Advanced.");
      return;
    }
    if (pathPrefixes.some((path) => !path.startsWith("/"))) {
      setAdvancedOpen(true);
      setError("Start each path prefix with /.");
      return;
    }
    const expires = expiryOf(expiry, policy?.expiresAt);
    if (!expires.ok) {
      setAdvancedOpen(true);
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
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't save the secret.");
    } finally {
      setBusy(false);
    }
  };

  // The form opens above the list, often off screen when Edit is pressed on a card below: bring it into view.
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    formRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, []);

  return (
    <form
      ref={formRef}
      className="vault-card vault-form"
      aria-label={item === undefined ? "Add secret" : `Edit ${item.name}`}
      onSubmit={save}
    >
      <h3>{item === undefined ? "Add secret" : `Edit ${item.name}`}</h3>
      <p className="vault-muted">
        An API key or token. MiPi sends it in a request header and no bot ever sees it. For a
        website you sign in to with a password, add a Login instead.
      </p>
      <fieldset className="vault-fields" disabled={busy}>
        <label>
          Name
          <input
            name="name"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            maxLength={80}
            required
          />
        </label>
        <label>
          Description <span className="vault-muted">(optional, what it's for)</span>
          <input name="hint" defaultValue={item?.hint} maxLength={120} />
        </label>
        {replacing && offered.length > 1 ? (
          <label>
            Comes from
            <select value={provider} onChange={(event) => setProvider(event.currentTarget.value)}>
              {offered.some(({ id }) => id === provider) ? null : (
                <option value={provider} disabled>
                  {provider} (turned off)
                </option>
              )}
              {offered.map(({ id, label: providerLabel }) => (
                <option key={id} value={id}>
                  {id === "mipi" ? "Typed here" : providerLabel}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {item === undefined ? null : (
          <label className="vault-check">
            <input
              type="checkbox"
              checked={replace && !locked}
              disabled={locked}
              onChange={(event) => setReplace(event.currentTarget.checked)}
            />
            Replace value
          </label>
        )}
        {!replacing ? null : entry === "pick" && providerInfo !== undefined ? (
          <VaultChoicePicker
            key={provider}
            provider={providerInfo}
            kind="secret"
            picked={(choice) => {
              if (name.trim() === "") setName(choice.label.slice(0, 80));
            }}
          />
        ) : entry === "connect-first" && providerInfo !== undefined ? (
          <p className="vault-warning" role="status">
            Connect {providerInfo.label} below first, then pick the secret here.
          </p>
        ) : (
          <label>
            {builtIn ? "Value" : `Reference in ${providerInfo?.label ?? provider}`}
            <input
              key={provider}
              name="value"
              type="password"
              autoComplete="off"
              spellCheck={false}
              minLength={minValue}
              maxLength={MAX_SECRET_LENGTH}
              required
            />
          </label>
        )}
        <details
          className="vault-advanced"
          open={advancedOpen}
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
          onInvalid={(event) => {
            event.currentTarget.open = true;
            setAdvancedOpen(true);
          }}
        >
          <summary>Advanced</summary>
          <div className="vault-fields">
            <label>
              Sites <span className="vault-muted">(optional, comma or line separated)</span>
              <textarea
                name="hosts"
                rows={2}
                value={hosts}
                placeholder="Any site: MiPi asks before the first use on each"
                onChange={(event) => setHosts(event.currentTarget.value)}
              />
            </label>
            <VaultAccessFields
              policy={policy}
              bots={bots}
              access={access}
              setAccess={setAccess}
              hostless={hostless}
              expiry={expiry}
              setExpiry={setExpiry}
              conversations={conversations}
              label={label}
            />
            <div className="vault-field-grid">
              <label>
                Header
                <input
                  name="header"
                  value={inject.header}
                  onChange={(event) => setInject({ ...inject, header: event.currentTarget.value })}
                  required
                />
              </label>
              <label>
                Header template <span className="vault-muted">({"{}"} is the value)</span>
                <input
                  name="template"
                  value={inject.template}
                  onChange={(event) =>
                    setInject({ ...inject, template: event.currentTarget.value })
                  }
                  required
                />
              </label>
            </div>
            <fieldset className="vault-choices">
              <legend>HTTP methods</legend>
              {HTTP_METHODS.map((method) => (
                <label key={method} className="vault-check">
                  <input
                    type="checkbox"
                    name="methods"
                    value={method}
                    checked={methods.includes(method)}
                    onChange={(event) => setMethod(method, event.currentTarget.checked)}
                  />
                  {method}
                </label>
              ))}
            </fieldset>
            <label>
              Path prefixes <span className="vault-muted">(optional, comma or line separated)</span>
              <textarea
                name="paths"
                rows={2}
                value={paths}
                onChange={(event) => setPaths(event.currentTarget.value)}
              />
            </label>
            <label>
              Port <span className="vault-muted">(optional)</span>
              <input
                name="port"
                type="number"
                min={1}
                max={65535}
                placeholder="443"
                value={port}
                onChange={(event) => setPort(event.currentTarget.value)}
              />
            </label>
          </div>
        </details>
      </fieldset>
      {error === undefined ? null : (
        <p className="vault-error" role="alert">
          {error}
        </p>
      )}
      <div className="vault-actions">
        <button
          className="primary-button"
          type="submit"
          disabled={busy || (locked && item === undefined)}
        >
          {busy ? "Saving…" : "Save secret"}
        </button>
        <button className="pill-button" type="button" onClick={close} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}
