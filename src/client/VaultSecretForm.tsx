import { type SubmitEvent, useState } from "react";
import {
  BOT_ACCESS,
  HTTP_METHODS,
  MAX_SECRET_LENGTH,
  MIN_SECRET_LENGTH,
  type BotAccess,
  type BotSecretInfo,
  type BotSecretPatch,
  type ConversationSummary,
  type HttpMethod,
  type NewBotSecret,
  type SecretPolicy,
  type VaultProviderInfo,
} from "../protocol.ts";
import {
  hasAdvancedPolicy,
  HEADER_NAME,
  inferSecretType,
  SECRET_AUTH_TYPES,
  SECRET_AUTH_TYPES_LIST,
  SECRET_PRESETS,
} from "./vault-presets.ts";

const DEFAULT_POLICY: SecretPolicy = {
  botAccess: "none",
  bots: [],
  hosts: [],
  methods: ["GET"],
  inject: SECRET_AUTH_TYPES.bearer.inject,
};

export const accessLabel: Record<BotAccess, string> = {
  none: "No bot access",
  approve: "Ask for approval",
  auto: "Allow eligible reads",
};

const lines = (value: string): string[] =>
  value
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter(Boolean);

function localDateTime(at: number | undefined): string {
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
  const policy = item?.policy ?? DEFAULT_POLICY;
  const [preset, setPreset] = useState("generic");
  const [type, setType] = useState(item === undefined ? "bearer" : inferSecretType(item));
  const [category, setCategory] = useState(item?.category ?? SECRET_AUTH_TYPES.bearer.category);
  const [inject, setInject] = useState(policy.inject);
  const [hosts, setHosts] = useState(policy.hosts.join("\n"));
  const [methods, setMethods] = useState(policy.methods);
  const [paths, setPaths] = useState(policy.paths?.join("\n") ?? "");
  const [port, setPort] = useState(policy.port?.toString() ?? "");
  const [expiry, setExpiry] = useState(localDateTime(policy.expiresAt));
  const [advancedOpen, setAdvancedOpen] = useState(item !== undefined && hasAdvancedPolicy(item));
  const [replace, setReplace] = useState(false);
  const [provider, setProvider] = useState(item?.provider ?? providers[0]?.id ?? "mipi");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const replacing = item === undefined || (replace && !locked);
  const builtIn = provider === "mipi";
  const eligible = conversations.filter(
    ({ kind, archivedAt, id }) =>
      (kind === "main" || kind === "bot") && (archivedAt === undefined || policy.bots.includes(id)),
  );
  const missingBots = policy.bots.filter((id) => !eligible.some((bot) => bot.id === id));

  const editRawHeader = (next: SecretPolicy["inject"]): void => {
    setInject(next);
    if (next.header === inject.header && next.template === inject.template) return;
    setType("custom");
    if (item === undefined) setCategory(SECRET_AUTH_TYPES.custom.category);
  };

  const setMethod = (method: HttpMethod, checked: boolean): void => {
    setMethods((current) =>
      HTTP_METHODS.filter((candidate) =>
        candidate === method ? checked : current.includes(candidate),
      ),
    );
  };

  const pathPrefixes = lines(paths);
  const advancedSummary = [
    methods.length === 1 ? methods[0] + " only" : methods.join(", ") || "No methods",
    inject.header + ": " + inject.template,
    port === "" ? undefined : "Port " + port,
    pathPrefixes.length === 0 ? undefined : "Paths " + pathPrefixes.join(", "),
    expiry === "" ? undefined : "Expires " + expiry.replace("T", " "),
  ]
    .filter(Boolean)
    .join(" · ");

  const save = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy || (locked && item === undefined)) return;
    const form = new FormData(event.currentTarget);
    const field = (name: string): string => String(form.get(name) ?? "");
    const value = field("value");
    if (replacing && value.length < (builtIn ? MIN_SECRET_LENGTH : 1)) {
      setError(
        builtIn ? `Enter at least ${MIN_SECRET_LENGTH} characters.` : "Enter a provider reference.",
      );
      return;
    }
    const botAccess = BOT_ACCESS.find((access) => access === field("botAccess")) ?? "none";
    const allowedHosts = lines(hosts);
    if (methods.length === 0) setAdvancedOpen(true);
    if (allowedHosts.length === 0 || methods.length === 0) {
      setError("Enter at least one host and select at least one method.");
      return;
    }
    const header = inject.header.trim();
    if (!HEADER_NAME.test(header)) {
      if (type !== "api-key") setAdvancedOpen(true);
      setError("Enter a valid header name.");
      return;
    }
    if (inject.template.split("{}").length !== 2) {
      setAdvancedOpen(true);
      setError("Use {} exactly once in the header template.");
      return;
    }
    if (pathPrefixes.some((path) => !path.startsWith("/"))) {
      setAdvancedOpen(true);
      setError("Start each path prefix with /.");
      return;
    }
    const expiresAt =
      expiry === localDateTime(policy.expiresAt)
        ? policy.expiresAt
        : expiry === ""
          ? undefined
          : new Date(expiry).getTime();
    if (expiresAt !== undefined && !Number.isFinite(expiresAt)) {
      setAdvancedOpen(true);
      setError("Enter a valid expiry.");
      return;
    }
    const change = {
      category,
      name: field("name").trim(),
      hint: field("hint").trim() || null,
      policy: {
        botAccess,
        bots: form.getAll("bots").map(Number),
        hosts: allowedHosts,
        methods,
        inject: { header, template: inject.template },
        ...(port === "" ? {} : { port: Number(port) }),
        ...(pathPrefixes.length === 0 ? {} : { paths: pathPrefixes }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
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

  return (
    <form
      className="vault-card vault-form"
      aria-label={item === undefined ? "Add secret" : `Edit ${item.name}`}
      onSubmit={save}
    >
      <h3>{item === undefined ? "Add bot secret" : `Edit ${item.name}`}</h3>
      <p className="vault-muted">
        Bot secrets are API keys and tokens attached to HTTPS request headers. Store website logins
        and cards in Personal.
      </p>
      <fieldset className="vault-fields" disabled={busy}>
        {item === undefined ? (
          <label>
            Preset
            <select
              value={preset}
              onChange={(event) => {
                const selected = SECRET_PRESETS.find(({ id }) => id === event.currentTarget.value);
                if (selected === undefined) return;
                setPreset(selected.id);
                if (selected.id === "generic") return;
                setType(selected.type);
                setCategory(SECRET_AUTH_TYPES[selected.type].category);
                setHosts(selected.host);
                setInject(selected.inject);
              }}
            >
              {SECRET_PRESETS.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label>
          Type
          <select
            value={type}
            onChange={(event) => {
              const selected = SECRET_AUTH_TYPES_LIST.find(
                (key) => key === event.currentTarget.value,
              );
              if (selected === undefined) return;
              setType(selected);
              setCategory(
                selected === "custom" && item !== undefined
                  ? item.category
                  : SECRET_AUTH_TYPES[selected].category,
              );
              if (selected === "custom") setAdvancedOpen(true);
              else setInject(SECRET_AUTH_TYPES[selected].inject);
            }}
          >
            {SECRET_AUTH_TYPES_LIST.map((key) => (
              <option key={key} value={key}>
                {SECRET_AUTH_TYPES[key].label}
              </option>
            ))}
          </select>
        </label>
        {type === "api-key" ? (
          <label>
            Header name
            <input
              value={inject.header}
              onChange={(event) => setInject({ ...inject, header: event.currentTarget.value })}
              required
            />
          </label>
        ) : null}
        <label>
          Name
          <input name="name" defaultValue={item?.name} maxLength={80} required />
        </label>
        {item === undefined ? null : (
          <label className="vault-check">
            <input
              type="checkbox"
              checked={replace && !locked}
              disabled={locked}
              onChange={(event) => {
                setReplace(event.currentTarget.checked);
                if (!event.currentTarget.checked) setProvider(item.provider);
              }}
            />
            Replace value
          </label>
        )}
        {replacing ? (
          <>
            {providers.length < 2 && builtIn ? null : (
              <label>
                Provider
                <select
                  value={provider}
                  onChange={(event) => setProvider(event.currentTarget.value)}
                >
                  {providers.some(({ id }) => id === provider) ? null : (
                    <option value={provider} disabled>
                      {provider} (unavailable)
                    </option>
                  )}
                  {providers.map(({ id, label }) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              {builtIn ? "Secret value" : "Provider reference"}
              <input
                key={provider}
                name="value"
                type="password"
                autoComplete="off"
                spellCheck={false}
                minLength={builtIn ? MIN_SECRET_LENGTH : 1}
                maxLength={MAX_SECRET_LENGTH}
                required
              />
            </label>
          </>
        ) : null}
        <label>
          Allowed hosts <span className="vault-muted">(comma or line separated)</span>
          <textarea
            name="hosts"
            rows={2}
            value={hosts}
            onChange={(event) => setHosts(event.currentTarget.value)}
            required
          />
        </label>
        <label>
          Bot access
          <select name="botAccess" defaultValue={policy.botAccess}>
            {BOT_ACCESS.map((access) => (
              <option key={access} value={access}>
                {accessLabel[access]}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="vault-choices">
          <legend>Granted bots</legend>
          {eligible.length === 0 && missingBots.length === 0 ? (
            <p className="vault-muted">No bots available.</p>
          ) : null}
          {eligible.map((bot) => (
            <label key={bot.id} className="vault-check">
              <input
                type="checkbox"
                name="bots"
                value={bot.id}
                defaultChecked={policy.bots.includes(bot.id)}
              />
              {label(bot)}
              {bot.archivedAt === undefined ? "" : " (archived)"}
            </label>
          ))}
          {missingBots.map((id) => (
            <label key={id} className="vault-check">
              <input type="checkbox" name="bots" value={id} defaultChecked />#{id} (unavailable)
            </label>
          ))}
        </fieldset>
        <details
          className="vault-advanced"
          open={advancedOpen}
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
          onInvalid={(event) => {
            event.currentTarget.open = true;
            setAdvancedOpen(true);
          }}
        >
          <summary>
            Advanced <span className="vault-muted">· {advancedSummary}</span>
          </summary>
          <div className="vault-fields">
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
            <div className="vault-field-grid">
              <label>
                Header
                <input
                  name="header"
                  value={inject.header}
                  onChange={(event) =>
                    editRawHeader({ ...inject, header: event.currentTarget.value })
                  }
                  required
                />
              </label>
              <label>
                Header template
                <input
                  name="template"
                  value={inject.template}
                  onChange={(event) =>
                    editRawHeader({ ...inject, template: event.currentTarget.value })
                  }
                  required
                />
              </label>
            </div>
            <label>
              Path prefixes <span className="vault-muted">(optional, comma or line separated)</span>
              <textarea
                name="paths"
                rows={2}
                value={paths}
                onChange={(event) => setPaths(event.currentTarget.value)}
              />
            </label>
            <div className="vault-field-grid">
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
            </div>
            <label>
              Hint <span className="vault-muted">(optional)</span>
              <input name="hint" defaultValue={item?.hint} maxLength={120} />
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
