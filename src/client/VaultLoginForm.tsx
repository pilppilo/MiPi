/**
 * Add or edit a Login (MIPI-116): a site, a username and a password, like a password manager. MiPi signs in to the
 * site with them and keeps the session in memory; no bot sees the password or the session. Everything else (who may use
 * it, and how the site's sign-in form works) waits under Advanced. A Login stays a Login: it never becomes a Secret.
 */
import { type SubmitEvent, useEffect, useRef, useState } from "react";
import {
  HTTP_METHODS,
  MAX_SECRET_LENGTH,
  MIN_SECRET_LENGTH,
  type BotAccess,
  type BotSecretInfo,
  type BotSecretPatch,
  type ConversationSummary,
  type HttpMethod,
  type LoginCsrf,
  type NewBotSecret,
  type SiteLogin,
  type VaultChoice,
  type VaultProviderInfo,
} from "../protocol.ts";
import {
  defaultLoginPage,
  LOGIN_DEFAULTS,
  SECRET_AUTH_TYPES,
  movedLoginAddresses,
  siteLoginAddresses,
} from "./vault-presets.ts";
import {
  defaultBots,
  expiryOf,
  lines,
  localDateTime,
  minValueLength,
  NEW_ITEM_ACCESS,
  offeredProviders,
  siteHost,
  valueEntry,
  warnsShortPassword,
} from "./vault-forms.ts";
import { accessFromForm, VaultAccessFields } from "./VaultAccessFields.tsx";
import { storeSetupApi } from "./vault-api.ts";

/** Whether a saved Login has settings beyond the defaults, so its Advanced section opens. */
export function loginHasAdvanced(item: BotSecretInfo): boolean {
  const { port, paths, methods, login } = item.policy;
  if (login === undefined) return false;
  const host = item.policy.hosts[0] ?? "";
  const page = login.page ?? "";
  return (
    port !== undefined ||
    Boolean(paths?.length) ||
    methods.length !== 1 ||
    methods[0] !== "GET" ||
    page !== defaultLoginPage(host, port) ||
    login.action !== page ||
    login.usernameField !== LOGIN_DEFAULTS.usernameField ||
    login.passwordField !== LOGIN_DEFAULTS.passwordField ||
    login.csrf !== undefined ||
    login.sessionCookie !== undefined ||
    login.fields !== undefined ||
    item.policy.expiresAt !== undefined ||
    item.hint !== undefined
  );
}

export function VaultLoginForm({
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
  const login = policy?.login;
  const [site, setSite] = useState(policy?.hosts[0] ?? "");
  const [name, setName] = useState(item?.name ?? "");
  const [username, setUsername] = useState(login?.username ?? "");
  const [provider, setProvider] = useState(item?.provider ?? "mipi");
  const [replace, setReplace] = useState(false);
  const replacing = item === undefined || (replace && !locked);
  // Only the length of what is typed, for the short-password warning: the password never enters React state.
  const [valueLength, setValueLength] = useState(0);
  const [access, setAccess] = useState<BotAccess>(policy?.botAccess ?? NEW_ITEM_ACCESS);
  const [expiry, setExpiry] = useState(localDateTime(policy?.expiresAt));
  const [methods, setMethods] = useState<readonly HttpMethod[]>(policy?.methods ?? ["GET"]);
  const [paths, setPaths] = useState(policy?.paths?.join("\n") ?? "");
  const [port, setPort] = useState(policy?.port?.toString() ?? "");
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
  const [advancedOpen, setAdvancedOpen] = useState(item !== undefined && loginHasAdvanced(item));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const offered = offeredProviders(providers, "login");
  const providerInfo = providers.find(({ id }) => id === provider);
  const builtIn = provider === "mipi";
  // A login provider gives the username with the password (MIPI-112): the username here is then only a label.
  // An existing login from an uninstalled source can keep an empty account label during edits.
  const usernameOptional =
    providerInfo?.logins === true ||
    (!replacing &&
      !builtIn &&
      providerInfo === undefined &&
      login !== undefined &&
      login.username === undefined);
  const entry = valueEntry(providerInfo);
  const picker = entry === "pick" ? providerInfo : undefined;
  const [choices, setChoices] = useState<
    | { readonly kind: "loading" }
    | { readonly kind: "ready"; readonly choices: readonly VaultChoice[] }
    | { readonly kind: "failed"; readonly reason: string }
  >({ kind: "loading" });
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
  /**
   * Picking a provider's login fills the site and the name when they are still empty. The name is the item's label
   * only: bots see a login's name, and the detail is the item's username, often an email address (MIPI-116 review).
   * Two accounts on one site then share a label, and saving asks for a name that tells them apart.
   */
  const picked = (reference: string): void => {
    if (choices.kind !== "ready") return;
    const choice = choices.choices.find((entry) => entry.reference === reference);
    if (choice === undefined) return;
    if (site.trim() === "" && choice.site !== undefined) setSite(choice.site);
    if (name.trim() === "") setName(choice.label.slice(0, 80));
  };
  // Unticking Replace password (or the vault locking under the form) puts the saved provider back, and a lock clears
  // the tick so unlocking doesn't re-open Replace. Ticking it on an item whose source is off moves it to Typed here,
  // the only place a new password can come from until that source is turned back on.
  useEffect(() => {
    if (item === undefined) return;
    if (!replacing) {
      if (locked) setReplace(false);
      setProvider(item.provider);
      setValueLength(0);
    } else if (!offered.some(({ id }) => id === item.provider)) {
      setProvider("mipi");
    }
  }, [replacing]);

  const host = siteHost(site);
  const bots = policy?.bots ?? defaultBots(conversations);
  const minValue = minValueLength(builtIn, true);
  const shortPassword = replacing && warnsShortPassword(builtIn, valueLength);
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
    if (host === "") {
      setError("Enter the site, such as forum.example.com.");
      return;
    }
    if (username.trim() === "" && !usernameOptional) {
      setError("Enter the username.");
      return;
    }
    if (replacing && value.length < minValue) {
      setError(builtIn ? "Enter the password." : "Choose the login.");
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
    if (csrfFrom !== "none" && (csrfName.trim() === "" || csrfAs.trim() === "")) {
      setAdvancedOpen(true);
      setError("Name where the CSRF token comes from and where it goes.");
      return;
    }
    const expires = expiryOf(expiry, policy?.expiresAt);
    if (!expires.ok) {
      setAdvancedOpen(true);
      setError("Enter a valid expiry.");
      return;
    }
    // A new site or port moves login addresses still at the old site's default with it (MIPI-116 review).
    const addresses = movedLoginAddresses({
      page: loginPage,
      action: loginAction,
      from:
        policy?.hosts[0] === undefined
          ? undefined
          : { host: policy.hosts[0], port: policy.port?.toString() ?? "" },
      host,
      port,
    });
    const siteLogin: SiteLogin = {
      ...(username.trim() === "" ? {} : { username: username.trim() }),
      // A direct-POST login (a form address, no login page, no CSRF token) keeps no login page.
      ...siteLoginAddresses({ ...addresses, csrf: csrfFrom !== "none", host, port }),
      usernameField: usernameField.trim() || LOGIN_DEFAULTS.usernameField,
      passwordField: passwordField.trim() || LOGIN_DEFAULTS.passwordField,
      // No editor for fixed fields: a saved login keeps the ones it has.
      ...(login?.fields === undefined ? {} : { fields: login.fields }),
      ...(csrfFrom === "none"
        ? {}
        : { csrf: { from: csrfFrom, name: csrfName.trim(), to: csrfTo, as: csrfAs.trim() } }),
      ...(sessionCookie.trim() === "" ? {} : { sessionCookie: sessionCookie.trim() }),
    };
    const change = {
      category: SECRET_AUTH_TYPES["site-login"].category,
      // The name tells accounts apart; left blank, it's the site.
      name: (name.trim() || host).slice(0, 80),
      hint: String(form.get("hint") ?? "").trim() || null,
      policy: {
        ...accessFromForm(form, access, policy),
        hosts: [host],
        methods,
        inject: SECRET_AUTH_TYPES["site-login"].inject,
        login: siteLogin,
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
      const message = failure instanceof Error ? failure.message : "Couldn't save the login.";
      // The login page and form address sit under Advanced: open it when the server refuses one.
      if (message.includes("login:")) setAdvancedOpen(true);
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  // The form opens above the list, often off screen when Edit is pressed on a card below: bring it into view.
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    formRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, []);
  const loginAddresses = siteLoginAddresses({
    page: loginPage,
    action: loginAction,
    csrf: csrfFrom !== "none",
    host: host || "site",
    port,
  });

  return (
    <form
      ref={formRef}
      className="vault-card vault-form"
      aria-label={item === undefined ? "Add login" : `Edit ${item.name}`}
      onSubmit={save}
    >
      <h3>{item === undefined ? "Add login" : `Edit ${item.name}`}</h3>
      <p className="vault-muted">
        MiPi signs in to the site for you and keeps the session in memory. No bot ever sees the
        password or the session.
      </p>
      <fieldset className="vault-fields" disabled={busy}>
        <label>
          Site <span className="vault-muted">(such as forum.example.com)</span>
          <input
            name="site"
            value={site}
            onChange={(event) => setSite(event.currentTarget.value)}
            autoComplete="off"
            spellCheck={false}
            inputMode="url"
            required
          />
        </label>
        {replacing && offered.length > 1 ? (
          <label>
            Comes from
            <select
              value={provider}
              onChange={(event) => {
                setProvider(event.currentTarget.value);
                setValueLength(0);
              }}
            >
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
        <label>
          {usernameOptional ? (
            <>
              Account label{" "}
              <span className="vault-muted">
                {providerInfo === undefined
                  ? "(optional)"
                  : `(optional: ${providerInfo.label} gives the username)`}
              </span>
            </>
          ) : (
            "Username"
          )}
          <input
            name="username"
            value={username}
            onChange={(event) => setUsername(event.currentTarget.value)}
            autoComplete="off"
            spellCheck={false}
            maxLength={256}
            required={!usernameOptional}
          />
        </label>
        {item === undefined ? null : (
          <label className="vault-check">
            <input
              type="checkbox"
              checked={replace && !locked}
              disabled={locked}
              onChange={(event) => {
                setReplace(event.currentTarget.checked);
                setValueLength(0);
              }}
            />
            Replace password
          </label>
        )}
        {!replacing ? null : picker !== undefined ? (
          <label>
            Login in {picker.label}
            {choices.kind === "loading" ? <span className="vault-muted"> Loading…</span> : null}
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
                  ? "No logins found"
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
            Connect {providerInfo.label} below first, then pick the login here.
          </p>
        ) : (
          <label>
            {builtIn ? "Password" : `Reference in ${providerInfo?.label ?? provider}`}
            <input
              key={provider}
              name="value"
              type="password"
              autoComplete="new-password"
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
            This password is shorter than {MIN_SECRET_LENGTH} characters. It is easier to guess, and
            MiPi can only hide it where it stands alone in a page, not inside a longer word.
          </p>
        ) : null}
        <label>
          Name{" "}
          <span className="vault-muted">
            (what bots see; give each account on one site its own)
          </span>
          <input
            name="name"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            maxLength={80}
            placeholder={host}
          />
        </label>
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
            <VaultAccessFields
              policy={policy}
              bots={bots}
              access={access}
              setAccess={setAccess}
              hostless={false}
              expiry={expiry}
              setExpiry={setExpiry}
              conversations={conversations}
              label={label}
            />
            <h4>How the site signs in</h4>
            <p className="vault-muted">
              Most sites work with the defaults. Change these only if signing in fails.
            </p>
            <div className="vault-field-grid">
              <label>
                Login page <span className="vault-muted">(loaded first)</span>
                <input
                  type="url"
                  value={loginPage}
                  placeholder={
                    loginAddresses.page === undefined
                      ? "None: the form is posted directly"
                      : defaultLoginPage(host || "site", port)
                  }
                  onChange={(event) => setLoginPage(event.currentTarget.value)}
                />
              </label>
              <label>
                Form address <span className="vault-muted">(posted to)</span>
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
            <fieldset className="vault-choices">
              <legend>HTTP methods bots may use while signed in</legend>
              {HTTP_METHODS.map((method) => (
                <label key={method} className="vault-check">
                  <input
                    type="checkbox"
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
                rows={2}
                value={paths}
                onChange={(event) => setPaths(event.currentTarget.value)}
              />
            </label>
            <label>
              Port <span className="vault-muted">(optional)</span>
              <input
                type="number"
                min={1}
                max={65535}
                placeholder="443"
                value={port}
                onChange={(event) => setPort(event.currentTarget.value)}
              />
            </label>
            <label>
              Note <span className="vault-muted">(optional, for you)</span>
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
          {busy ? "Saving…" : "Save login"}
        </button>
        <button className="pill-button" type="button" onClick={close} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}
