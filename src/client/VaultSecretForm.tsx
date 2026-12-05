import { type SubmitEvent, useEffect, useRef, useState } from "react";
import {
  BOT_ACCESS,
  HTTP_METHODS,
  MAX_SECRET_LENGTH,
  MIN_LOGIN_PASSWORD_LENGTH,
  MIN_SECRET_LENGTH,
  type BotAccess,
  type BotSecretInfo,
  type BotSecretPatch,
  type ConversationSummary,
  type HttpMethod,
  type LoginCsrf,
  type NewBotSecret,
  type SecretPolicy,
  type SiteLogin,
  type VaultChoice,
  type VaultProviderInfo,
} from "../protocol.ts";
import {
  defaultLoginPage,
  hasAdvancedPolicy,
  HEADER_NAME,
  LOGIN_DEFAULTS,
  inferSecretType,
  SECRET_AUTH_TYPES,
  SECRET_AUTH_TYPES_LIST,
  SECRET_PRESETS,
  type SecretAuthType,
  siteLoginAddresses,
} from "./vault-presets.ts";
import { storeSetupApi } from "./vault-api.ts";

// A new secret is for MiPi, asking each time (MIPI-115): saved with no bot and no access, it did nothing until the owner
// found both fields, and nothing said so.
const DEFAULT_POLICY: SecretPolicy = {
  botAccess: "approve",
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

/**
 * The shortest value the form takes: a provider reference is any non-empty text, a site login's password may be short
 * (MIPI-109), and every other built-in value is at least `MIN_SECRET_LENGTH`. The vault checks the same again.
 */
export function minValueLength(builtIn: boolean, siteLogin: boolean): number {
  if (!builtIn) return 1;
  return siteLogin ? MIN_LOGIN_PASSWORD_LENGTH : MIN_SECRET_LENGTH;
}

/** Whether to warn about a short password: a built-in site login's new password, typed and under the usual floor. */
export function warnsShortPassword(input: {
  readonly replacing: boolean;
  readonly siteLogin: boolean;
  readonly builtIn: boolean;
  readonly valueLength: number;
}): boolean {
  const { replacing, siteLogin, builtIn, valueLength } = input;
  return replacing && siteLogin && builtIn && valueLength > 0 && valueLength < MIN_SECRET_LENGTH;
}

/** The parts of the form a type sets: the type itself, the category and the header. */
export type SecretTypeState = {
  readonly type: SecretAuthType;
  readonly category: string;
  readonly inject: SecretPolicy["inject"];
};

/** The header a custom type starts from when the old one was a site login's placeholder, which isn't a header. */
const CUSTOM_INJECT: SecretPolicy["inject"] = { header: "", template: "{}" };

/**
 * The types the Type list offers. A new secret, or a saved one that can take a new value, can be any type: the kind
 * may change only with a new value (MIPI-110), so picking the other kind ticks Replace value (MIPI-114). While the
 * vault is locked a saved secret keeps its kind: a header secret's value isn't a password, and the reverse.
 */
export function secretTypeOptions(
  item: BotSecretInfo | undefined,
  canReplace: boolean,
): readonly SecretAuthType[] {
  if (item === undefined || canReplace) return SECRET_AUTH_TYPES_LIST;
  const savedLogin = item.policy.login !== undefined;
  return SECRET_AUTH_TYPES_LIST.filter((key) => (key === "site-login") === savedLogin);
}

/**
 * Bot access after picking a type (MIPI-114 review): crossing between a header secret and a site login turns a saved
 * "auto" into "approve" (the vault does the same), and coming back to the saved kind restores what was saved.
 */
/**
 * Where a site login's fields go (MIPI-115). With a login provider the login is chosen first, then named, and a login
 * picked from a new secret's list needs no account label, since its name already says whose it is.
 */
export function loginLayout(form: {
  readonly siteLogin: boolean;
  readonly loginProvider: boolean;
  readonly replacing: boolean;
  readonly entry: ReturnType<typeof valueEntry>;
  readonly adding: boolean;
}): { readonly providerFirst: boolean; readonly hideLabel: boolean } {
  return {
    providerFirst: form.siteLogin && form.loginProvider && form.replacing,
    hideLabel: form.entry === "pick" && form.adding,
  };
}

/**
 * The account label a site login saves. A hidden label is never saved, since it may hold text typed before the
 * provider changed (MIPI-115); with a login provider the label is optional (MIPI-112).
 */
export function savedAccountLabel(
  username: string,
  hidden: boolean,
): { readonly username?: string } {
  const label = username.trim();
  return hidden || label === "" ? {} : { username: label };
}

export function accessAfterType(
  item: BotSecretInfo | undefined,
  selected: SecretAuthType,
  current: BotAccess,
  reset: boolean,
): { readonly botAccess: BotAccess; readonly reset: boolean } {
  if (item === undefined) return { botAccess: current, reset: false };
  if (crossesKind(item, selected)) {
    return current === "auto"
      ? { botAccess: "approve", reset: true }
      : { botAccess: current, reset };
  }
  return reset ? { botAccess: item.policy.botAccess, reset: false } : { botAccess: current, reset };
}

/**
 * The providers a secret can name: a login provider backs site logins only, and a provider the owner connects is
 * offered only once turned on in Settings (MIPI-114).
 */
export function offeredProviders(
  providers: readonly VaultProviderInfo[],
  siteLogin: boolean,
): readonly VaultProviderInfo[] {
  return providers.filter(
    ({ kind, setup }) => (siteLogin || kind === "secret") && (setup === undefined || setup.enabled),
  );
}

/**
 * How the form takes a new value from `provider` (MIPI-114): picked by name from what a connected provider lists, a
 * prompt to connect it first, or typed (MiPi's own value, or another provider's reference).
 */
export function valueEntry(
  provider: VaultProviderInfo | undefined,
): "pick" | "connect-first" | "typed" {
  const setup = provider?.setup;
  if (setup === undefined) return "typed";
  if (!setup.connected) return "connect-first";
  return setup.choices ? "pick" : "typed";
}

/** The type, category and header a saved secret starts from, and goes back to when its new value is dropped. */
export function savedTypeState(item: BotSecretInfo): SecretTypeState {
  return { type: inferSecretType(item), category: item.category, inject: item.policy.inject };
}

/** Whether a type is of the other kind than the saved secret: header secret against site login. */
export function crossesKind(item: BotSecretInfo, type: SecretAuthType): boolean {
  return (type === "site-login") !== (item.policy.login !== undefined);
}

/**
 * What picking a type sets. A custom header keeps the header being edited and a saved header secret's category, but
 * leaving a site login drops its placeholder header and category, which a header secret can't use.
 */
export function selectSecretType(
  selected: SecretAuthType,
  current: SecretTypeState,
  item: BotSecretInfo | undefined,
): SecretTypeState {
  switch (selected) {
    case "custom":
      return {
        type: selected,
        category:
          item !== undefined && item.policy.login === undefined
            ? item.category
            : SECRET_AUTH_TYPES.custom.category,
        inject: current.type === "site-login" ? CUSTOM_INJECT : current.inject,
      };
    case "bearer":
    case "api-key":
    case "site-login":
      return {
        type: selected,
        category: SECRET_AUTH_TYPES[selected].category,
        inject: SECRET_AUTH_TYPES[selected].inject,
      };
    default: {
      const _: never = selected;
      return _;
    }
  }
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
  const [type, setType] = useState<SecretAuthType>(
    item === undefined ? "bearer" : inferSecretType(item),
  );
  const [category, setCategory] = useState(item?.category ?? SECRET_AUTH_TYPES.bearer.category);
  const [inject, setInject] = useState(policy.inject);
  const [hosts, setHosts] = useState(policy.hosts.join("\n"));
  const [methods, setMethods] = useState(policy.methods);
  const [paths, setPaths] = useState(policy.paths?.join("\n") ?? "");
  const [port, setPort] = useState(policy.port?.toString() ?? "");
  const [expiry, setExpiry] = useState(localDateTime(policy.expiresAt));
  const [advancedOpen, setAdvancedOpen] = useState(item !== undefined && hasAdvancedPolicy(item));
  const [replace, setReplace] = useState(false);
  const [botAccess, setBotAccess] = useState<BotAccess>(policy.botAccess);
  // Whether a kind change just reset "auto" to "approve", to say so beside Bot access.
  const [accessReset, setAccessReset] = useState(false);
  const [provider, setProvider] = useState(item?.provider ?? providers[0]?.id ?? "mipi");
  const login = policy.login;
  const [username, setUsername] = useState(login?.username ?? "");
  const [loginPage, setLoginPage] = useState(login?.page ?? "");
  const [loginAction, setLoginAction] = useState(login?.action ?? "");
  const [usernameField, setUsernameField] = useState(
    login?.usernameField ?? LOGIN_DEFAULTS.usernameField,
  );
  const [passwordField, setPasswordField] = useState(
    login?.passwordField ?? LOGIN_DEFAULTS.passwordField,
  );
  const [csrfFrom, setCsrfFrom] = useState<"none" | LoginCsrf["from"]>(login?.csrf?.from ?? "none");
  const [csrfName, setCsrfName] = useState(login?.csrf?.name ?? "");
  const [csrfTo, setCsrfTo] = useState<LoginCsrf["to"]>(login?.csrf?.to ?? "field");
  const [csrfAs, setCsrfAs] = useState(login?.csrf?.as ?? "");
  const [sessionCookie, setSessionCookie] = useState(login?.sessionCookie ?? "");
  const siteLogin = type === "site-login";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Only the length of what is typed, for the short-password warning: the value itself never enters React state.
  const [valueLength, setValueLength] = useState(0);
  const replacing = item === undefined || (replace && !locked);
  const builtIn = provider === "mipi";
  // A login provider (MIPI-112) resolves a site login's username and password together: it backs site logins only,
  // and their username is then an optional label.
  const loginProvider = providers.find(({ id }) => id === provider)?.kind === "login";
  // A saved site login with no username keeps working for metadata edits even while its provider is off (MIPI-112):
  // only a new value under a provider that can't supply one needs a username.
  const usernameOptional =
    loginProvider || (!replacing && login !== undefined && login.username === undefined);
  const offered = offeredProviders(providers, siteLogin);
  const providerInfo = providers.find(({ id }) => id === provider);
  const entry = valueEntry(providerInfo);
  // A connected provider that lists its entries: the owner picks one by name, never typing a reference (MIPI-114).
  const picker = entry === "pick" ? providerInfo : undefined;
  const [choices, setChoices] = useState<
    | { readonly kind: "loading" }
    | { readonly kind: "ready"; readonly choices: readonly VaultChoice[] }
    | { readonly kind: "failed"; readonly reason: string }
  >({ kind: "loading" });
  // Controlled, because the name field moves when providerFirst flips and an uncontrolled input would reset (MIPI-115).
  const [name, setName] = useState(item?.name ?? "");
  const { providerFirst, hideLabel } = loginLayout({
    siteLogin,
    loginProvider,
    replacing,
    entry,
    adding: item === undefined,
  });
  useEffect(() => {
    if (!replacing || picker === undefined) return;
    const controller = new AbortController();
    setChoices({ kind: "loading" });
    storeSetupApi.choices(picker.id, controller.signal).then(
      ({ choices: listed }) => setChoices({ kind: "ready", choices: listed }),
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        setChoices({
          kind: "failed",
          reason: failure instanceof Error ? failure.message : "Couldn't list the logins.",
        });
      },
    );
    return () => controller.abort();
  }, [replacing, picker?.id]);
  /** Picking an entry fills the name and the site when they are still empty. */
  const picked = (reference: string): void => {
    if (choices.kind !== "ready") return;
    const choice = choices.choices.find((entry) => entry.reference === reference);
    if (choice === undefined) return;
    if (name.trim() === "") {
      setName(
        (choice.detail === undefined ? choice.label : `${choice.label} (${choice.detail})`).slice(
          0,
          80,
        ),
      );
    }
    if (hosts.trim() === "" && choice.site !== undefined) setHosts(choice.site);
  };
  // A header secret can't use a login provider: switching the type away from site login falls back to MiPi's own.
  useEffect(() => {
    if (!siteLogin && loginProvider && replacing) setProvider("mipi");
  }, [siteLogin, loginProvider, replacing]);
  // Dropping the new value (Replace value unticked, or the vault locked) forgets its length and provider, and puts back
  // a kind that only a new value could change (MIPI-110), so the list never holds a hidden type. Replace value stays
  // off, so it doesn't tick itself again when the vault unlocks.
  const dropNewValue = (): void => {
    setReplace(false);
    setValueLength(0);
    if (item === undefined) return;
    setProvider(item.provider);
    if (!crossesKind(item, type)) return;
    if (accessReset) {
      setBotAccess(item.policy.botAccess);
      setAccessReset(false);
    }
    const saved = savedTypeState(item);
    setType(saved.type);
    setCategory(saved.category);
    setInject(saved.inject);
  };
  // The checkbox drops the value in the same render; this catches the vault locking under an open form.
  useEffect(() => {
    if (!replacing) dropNewValue();
  }, [replacing]);
  const minValue = minValueLength(builtIn, siteLogin);
  const shortPassword = warnsShortPassword({ replacing, siteLogin, builtIn, valueLength });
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
  const loginAddresses = siteLoginAddresses({
    page: loginPage,
    action: loginAction,
    csrf: csrfFrom !== "none",
    host: lines(hosts)[0] ?? "<site>",
    port,
  });
  const advancedSummary = [
    methods.length === 1 ? methods[0] + " only" : methods.join(", ") || "No methods",
    siteLogin
      ? loginAddresses.page === undefined
        ? "Login form " + loginAddresses.action
        : "Login " + loginAddresses.page
      : inject.header + ": " + inject.template,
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
    if (replacing && value.length < minValue) {
      setError(
        !builtIn
          ? "Enter a provider reference."
          : minValue === 1
            ? "Enter the password."
            : `Enter at least ${minValue} characters.`,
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
    if (!siteLogin && !HEADER_NAME.test(header)) {
      if (type !== "api-key") setAdvancedOpen(true);
      setError("Enter a valid header name.");
      return;
    }
    if (!siteLogin && inject.template.split("{}").length !== 2) {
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
    let siteLoginPolicy: SiteLogin | undefined;
    if (siteLogin) {
      if (allowedHosts.length !== 1) {
        setError("A site login is for one site: enter one host.");
        return;
      }
      if (username.trim() === "" && !usernameOptional) {
        setError("Enter the username.");
        return;
      }
      if (csrfFrom !== "none" && (csrfName.trim() === "" || csrfAs.trim() === "")) {
        setAdvancedOpen(true);
        setError("Name where the CSRF token comes from and where it goes.");
        return;
      }
      siteLoginPolicy = {
        ...savedAccountLabel(username, hideLabel),
        // A direct-POST login (a form address, no login page, no CSRF token) keeps no login page.
        ...siteLoginAddresses({
          page: loginPage,
          action: loginAction,
          csrf: csrfFrom !== "none",
          host: allowedHosts[0]!,
          port,
        }),
        usernameField: usernameField.trim() || LOGIN_DEFAULTS.usernameField,
        passwordField: passwordField.trim() || LOGIN_DEFAULTS.passwordField,
        // No editor for fixed fields yet: a saved login keeps the ones it has.
        ...(login?.fields === undefined ? {} : { fields: login.fields }),
        ...(csrfFrom === "none"
          ? {}
          : {
              csrf: { from: csrfFrom, name: csrfName.trim(), to: csrfTo, as: csrfAs.trim() },
            }),
        ...(sessionCookie.trim() === "" ? {} : { sessionCookie: sessionCookie.trim() }),
      };
    }
    const change = {
      category,
      name: name.trim(),
      hint: field("hint").trim() || null,
      policy: {
        botAccess,
        bots: form.getAll("bots").map(Number),
        hosts: allowedHosts,
        methods,
        inject: siteLogin
          ? SECRET_AUTH_TYPES["site-login"].inject
          : { header, template: inject.template },
        ...(siteLoginPolicy === undefined ? {} : { login: siteLoginPolicy }),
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

  const identityFields = (
    <>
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
      {siteLogin && !hideLabel ? (
        <label>
          {usernameOptional ? (
            <>
              Account label{" "}
              <span className="vault-muted">
                (optional: the provider supplies the username; this tells accounts apart)
              </span>
            </>
          ) : (
            "Username"
          )}
          <input
            value={username}
            onChange={(event) => setUsername(event.currentTarget.value)}
            autoComplete="off"
            spellCheck={false}
            maxLength={256}
            required={!usernameOptional}
          />
        </label>
      ) : null}
    </>
  );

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
      <h3>{item === undefined ? "Add bot secret" : `Edit ${item.name}`}</h3>
      <p className="vault-muted">
        {siteLogin && loginProvider
          ? "MiPi reads the login item's username and password from the provider each time it signs in, and keeps the session in memory. Bots never see the password or the session."
          : siteLogin
            ? "MiPi signs in to the site with this username and password and keeps the session in memory. Bots never see the password or the session."
            : "Bot secrets are API keys and tokens attached to HTTPS request headers. A site login lets a bot use a website you sign in to. Store your own logins and cards in Personal."}
      </p>
      <fieldset className="vault-fields" disabled={busy}>
        {item === undefined && !siteLogin ? (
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
              const next = selectSecretType(selected, { type, category, inject }, item);
              // The other kind needs a new value (MIPI-110): take one rather than hide the type (MIPI-114).
              if (item !== undefined && !replace && crossesKind(item, selected)) {
                setReplace(true);
                setValueLength(0);
              }
              // "Allow eligible reads" doesn't carry across kinds: the vault resets it too (MIPI-114 review).
              const access = accessAfterType(item, selected, botAccess, accessReset);
              setBotAccess(access.botAccess);
              setAccessReset(access.reset);
              setType(next.type);
              setCategory(next.category);
              setInject(next.inject);
              if (selected === "custom") setAdvancedOpen(true);
              if (selected === "site-login") setPreset("generic");
            }}
          >
            {secretTypeOptions(item, !locked).map((key) => (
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
        {providerFirst ? null : identityFields}
        {item === undefined ? null : (
          <label className="vault-check">
            <input
              type="checkbox"
              checked={replace && !locked}
              disabled={locked}
              onChange={(event) => {
                if (!event.currentTarget.checked) {
                  dropNewValue();
                  return;
                }
                setReplace(true);
                setValueLength(0);
              }}
            />
            Replace value
          </label>
        )}
        {replacing ? (
          <>
            {offered.length < 2 && builtIn ? null : (
              <label>
                Provider
                <select
                  value={provider}
                  onChange={(event) => {
                    setProvider(event.currentTarget.value);
                    setValueLength(0);
                  }}
                >
                  {offered.some(({ id }) => id === provider) ? null : (
                    <option value={provider} disabled>
                      {provider} (unavailable)
                    </option>
                  )}
                  {offered.map(({ id, label }) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {picker !== undefined ? (
              <label>
                Login
                {choices.kind === "loading" ? (
                  <span className="vault-muted"> Loading your {picker.label}…</span>
                ) : null}
                {choices.kind === "failed" ? (
                  <span className="vault-error" role="alert">
                    {" "}
                    {choices.reason}
                  </span>
                ) : null}
                <select
                  key={provider}
                  name="value"
                  defaultValue=""
                  required
                  disabled={choices.kind !== "ready"}
                  onChange={(event) => picked(event.currentTarget.value)}
                >
                  <option value="" disabled>
                    {choices.kind === "ready" && choices.choices.length === 0
                      ? "No logins found in the account"
                      : "Choose a login"}
                  </option>
                  {choices.kind === "ready"
                    ? choices.choices.map((choice) => (
                        <option key={choice.reference} value={choice.reference}>
                          {choice.detail === undefined
                            ? choice.label
                            : `${choice.label} · ${choice.detail}`}
                        </option>
                      ))
                    : null}
                </select>
              </label>
            ) : entry === "connect-first" && providerInfo !== undefined ? (
              <p className="vault-warning" role="status">
                Connect {providerInfo.label} above first, then pick the login here.
              </p>
            ) : (
              <label>
                {builtIn
                  ? siteLogin
                    ? "Password"
                    : "Secret value"
                  : loginProvider
                    ? "Login item reference"
                    : "Provider reference"}
                <input
                  key={provider}
                  name="value"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  minLength={minValue}
                  maxLength={MAX_SECRET_LENGTH}
                  onChange={(event) => setValueLength(event.currentTarget.value.length)}
                  required
                />
              </label>
            )}
            {shortPassword ? (
              <p className="vault-warning" role="status">
                This password is shorter than {MIN_SECRET_LENGTH} characters. It is easier to guess,
                and MiPi can only hide it where it stands alone in a page, not inside a longer word.
              </p>
            ) : null}
          </>
        ) : null}
        {providerFirst ? identityFields : null}
        <label>
          {siteLogin ? (
            <>
              Site <span className="vault-muted">(host name, such as forum.example.com)</span>
            </>
          ) : (
            <>
              Allowed hosts <span className="vault-muted">(comma or line separated)</span>
            </>
          )}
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
          <select
            name="botAccess"
            value={botAccess}
            onChange={(event) => {
              const next = BOT_ACCESS.find((access) => access === event.currentTarget.value);
              if (next === undefined) return;
              setBotAccess(next);
              setAccessReset(false);
            }}
          >
            {BOT_ACCESS.map((access) => (
              <option
                key={access}
                value={access}
                // The vault won't carry a saved "auto" across kinds in one edit: allow it again after saving.
                disabled={
                  access === "auto" && item?.policy.botAccess === "auto" && crossesKind(item, type)
                }
              >
                {accessLabel[access]}
              </option>
            ))}
          </select>
        </label>
        {accessReset ? (
          <p className="vault-muted" role="status">
            Bot access went back to {accessLabel.approve} because the type changed: allowing reads
            of a header secret doesn't allow signing in to a site, or the reverse. You can allow it
            again after saving.
          </p>
        ) : null}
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
                defaultChecked={
                  item === undefined ? bot.kind === "main" : policy.bots.includes(bot.id)
                }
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
            {siteLogin ? (
              <>
                <div className="vault-field-grid">
                  <label>
                    Login page <span className="vault-muted">(loaded first)</span>
                    <input
                      type="url"
                      value={loginPage}
                      placeholder={
                        loginAddresses.page === undefined
                          ? "None: the form is POSTed directly"
                          : defaultLoginPage(lines(hosts)[0] ?? "site", port)
                      }
                      onChange={(event) => setLoginPage(event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    Form address <span className="vault-muted">(POSTed to)</span>
                    <input
                      type="url"
                      value={loginAction}
                      placeholder="Same as the login page"
                      onChange={(event) => setLoginAction(event.currentTarget.value)}
                    />
                  </label>
                </div>
                <div className="vault-field-grid">
                  <label>
                    Username field
                    <input
                      value={usernameField}
                      onChange={(event) => setUsernameField(event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    Password field
                    <input
                      value={passwordField}
                      onChange={(event) => setPasswordField(event.currentTarget.value)}
                    />
                  </label>
                </div>
                <div className="vault-field-grid">
                  <label>
                    CSRF token from
                    <select
                      value={csrfFrom}
                      onChange={(event) => {
                        const next = event.currentTarget.value;
                        setCsrfFrom(next === "cookie" || next === "input" ? next : "none");
                      }}
                    >
                      <option value="none">None</option>
                      <option value="input">A hidden input on the login page</option>
                      <option value="cookie">A cookie</option>
                    </select>
                  </label>
                  {csrfFrom === "none" ? null : (
                    <label>
                      Its name
                      <input
                        value={csrfName}
                        onChange={(event) => setCsrfName(event.currentTarget.value)}
                        required
                      />
                    </label>
                  )}
                </div>
                {csrfFrom === "none" ? null : (
                  <div className="vault-field-grid">
                    <label>
                      Sent back as
                      <select
                        value={csrfTo}
                        onChange={(event) =>
                          setCsrfTo(event.currentTarget.value === "header" ? "header" : "field")
                        }
                      >
                        <option value="field">A form field</option>
                        <option value="header">A header</option>
                      </select>
                    </label>
                    <label>
                      Named
                      <input
                        value={csrfAs}
                        onChange={(event) => setCsrfAs(event.currentTarget.value)}
                        required
                      />
                    </label>
                  </div>
                )}
                <label>
                  Session cookie{" "}
                  <span className="vault-muted">
                    (optional: the cookie that shows the sign-in worked)
                  </span>
                  <input
                    value={sessionCookie}
                    onChange={(event) => setSessionCookie(event.currentTarget.value)}
                  />
                </label>
              </>
            ) : (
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
            )}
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
