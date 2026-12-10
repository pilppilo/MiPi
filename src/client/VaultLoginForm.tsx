/**
 * Add or edit a Login (MIPI-116, redrawn on MIPI-130): a site, a username and a password, like a password manager, on a
 * page of its own. MiPi signs in to the site with them and keeps the session in memory; no bot sees the password or
 * the session. Who may use it sits on the page; how the site's sign-in form works on a page of its own. A Login stays
 * a Login: it never becomes a Secret.
 */
import { type SubmitEvent, useEffect, useId, useState } from "react";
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
  missingSourceValue,
  NEW_ITEM_ACCESS,
  offeredProviders,
  siteHost,
  valueEntry,
  warnsShortPassword,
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
import { VaultChoicePicker } from "./VaultChoicePicker.tsx";
import { type BotNames, lastUsedText, SecretAudit } from "./VaultItems.tsx";

type LoginPage = "bots" | "approved" | "signin" | "audit";

/** Whether a saved Login has settings beyond the defaults, so its Advanced section opens. */
export function loginHasAdvanced(item: BotSecretInfo): boolean {
  const { port, paths, methods, login } = item.policy;
  if (login === undefined || login.mode === "browser") return false;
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
  const names: BotNames = { conversations, label };
  const [dirty, setDirty] = useState(false);
  const { page, stack, open, show, back } = useSubPage<LoginPage>();
  useDirty(dirty);
  const policy = item?.policy;
  const savedLogin = policy?.login;
  const browserLogin = savedLogin?.mode === "browser" ? savedLogin : undefined;
  const login = savedLogin?.mode === "browser" ? undefined : savedLogin;
  const [site, setSite] = useState(policy?.hosts[0] ?? "");
  const [name, setName] = useState(item?.name ?? "");
  const [username, setUsername] = useState(savedLogin?.username ?? "");
  const [provider, setProvider] = useState(item?.provider ?? "mipi");
  const [replace, setReplace] = useState(false);
  const replacing = browserLogin === undefined && (item === undefined || (replace && !locked));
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // A browser login has no sign-in sub-page (MIPI-141 review): an error that would open it stays on this page.
  const showSignIn = (): void => {
    if (browserLogin === undefined) show("signin");
  };
  const offered = offeredProviders(providers, "login");
  const providerInfo = providers.find(({ id }) => id === provider);
  const builtIn = provider === "mipi";
  // A login provider gives the username with the password (MIPI-112): the username here is then only a label.
  // An existing login from an uninstalled source can keep an empty account label during edits.
  const usernameOptional =
    browserLogin !== undefined ||
    providerInfo?.logins === true ||
    (!replacing &&
      !builtIn &&
      providerInfo === undefined &&
      login !== undefined &&
      login.username === undefined);
  const entry = valueEntry(providerInfo);
  const picker = entry === "pick" ? providerInfo : undefined;
  /**
   * Picking a provider's login fills the site and the name when they are still empty. The name is the item's label
   * only: bots see a login's name, and the detail is the item's username, often an email address (MIPI-116 review).
   * Two accounts on one site then share a label, and saving asks for a name that tells them apart.
   */
  const picked = (choice: VaultChoice): void => {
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
  const ticks = useAccessTicks(policy, bots);
  const minValue = minValueLength(builtIn, true);
  const shortPassword = replacing && warnsShortPassword(builtIn, valueLength);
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
    if (host === "") {
      setError("Enter the site, such as forum.example.com.");
      return;
    }
    if (username.trim() === "" && !usernameOptional) {
      setError("Enter the username.");
      return;
    }
    if (replacing && value.length < minValue) {
      setError(
        builtIn
          ? "Enter the password."
          : missingSourceValue(entry, "login", providerInfo?.label ?? provider),
      );
      return;
    }
    if (methods.length === 0) {
      showSignIn();
      setError("Select at least one HTTP method.");
      return;
    }
    if (pathPrefixes.some((path) => !path.startsWith("/"))) {
      showSignIn();
      setError("Start each path prefix with /.");
      return;
    }
    if (csrfFrom !== "none" && (csrfName.trim() === "" || csrfAs.trim() === "")) {
      showSignIn();
      setError("Name where the CSRF token comes from and where it goes.");
      return;
    }
    const expires = expiryOf(expiry, policy?.expiresAt);
    if (!expires.ok) {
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
    const siteLogin: SiteLogin = browserLogin ?? {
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
      hint:
        browserLogin === undefined
          ? String(form.get("hint") ?? "").trim() || null
          : (item?.hint ?? null),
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
      setDirty(false);
      close();
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "Couldn't save the login.";
      // The login page and form address sit on the sign-in page: open it when the server refuses one.
      if (message.includes("login:")) showSignIn();
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  const loginAddresses = siteLoginAddresses({
    page: loginPage,
    action: loginAction,
    csrf: csrfFrom !== "none",
    host: host || "site",
    port,
  });
  const title = item === undefined ? "New login" : item.name;
  const saveLabel = busy ? "Saving…" : item === undefined ? "Add" : "Save";
  const approvedShown = access === "first-use" && (policy?.approvedHosts?.length ?? 0) > 0;

  const valueRows = !replacing ? (
    <MaskedRow
      label="Password"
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
        setValueLength(0);
      }}
    />
  ) : picker !== undefined ? (
    <VaultChoicePicker
      key={picker.id}
      provider={picker}
      kind={picker.logins ? "login" : "secret"}
      invalid={error === "Choose the login."}
      picked={(choice) => {
        if (error === "Choose the login.") setError(undefined);
        picked(choice);
      }}
    />
  ) : entry === "connect-first" && providerInfo !== undefined ? null : (
    <FieldRow label={builtIn ? "Password" : "Reference"}>
      <input
        key={provider}
        name="value"
        type="password"
        autoComplete="new-password"
        spellCheck={false}
        minLength={minValue}
        maxLength={MAX_SECRET_LENGTH}
        aria-label={builtIn ? "Password" : `Reference in ${providerInfo?.label ?? provider}`}
        placeholder={builtIn ? "Required" : `Its reference in ${providerInfo?.label ?? provider}`}
        onChange={(event) => setValueLength(event.currentTarget.value.length)}
        required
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
          MiPi signs in to the site for you and keeps the session in memory. No bot ever sees the
          password or the session.
        </Footnote>
      ) : null}
      <Group label={title}>
        <FieldRow label="Site">
          <input
            name="site"
            value={site}
            readOnly={browserLogin !== undefined}
            onChange={(event) => setSite(event.currentTarget.value)}
            autoComplete="off"
            spellCheck={false}
            inputMode="url"
            aria-label="Site (such as forum.example.com)"
            placeholder="forum.example.com"
            required
          />
        </FieldRow>
        {replacing && offered.length > 1 ? (
          <ChoiceRow
            title="Comes from"
            value={provider}
            onChange={(choiceValue) => {
              setProvider(choiceValue);
              setValueLength(0);
            }}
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
        <FieldRow label={usernameOptional ? "Account label" : "Username"}>
          <input
            name="username"
            value={username}
            readOnly={browserLogin !== undefined}
            onChange={(event) => setUsername(event.currentTarget.value)}
            autoComplete="off"
            spellCheck={false}
            maxLength={256}
            aria-label={
              usernameOptional
                ? providerInfo === undefined
                  ? "Account label (optional)"
                  : `Account label (optional: ${providerInfo.label} gives the username)`
                : "Username"
            }
            placeholder={
              usernameOptional
                ? providerInfo === undefined
                  ? "Optional"
                  : `Optional: ${providerInfo.label} gives the username`
                : "Your username or email"
            }
            required={!usernameOptional}
          />
        </FieldRow>
        {browserLogin === undefined ? valueRows : null}
      </Group>
      {replacing && entry === "connect-first" && providerInfo !== undefined ? (
        <Footnote role="status">
          Connect {providerInfo.label} in the Vault first, then pick the login here.
        </Footnote>
      ) : null}
      {shortPassword ? (
        <Footnote tone="danger" role="status">
          This password is shorter than {MIN_SECRET_LENGTH} characters. It is easier to guess, and
          MiPi can only hide it where it stands alone in a page, not inside a longer word.
        </Footnote>
      ) : null}
      <Group
        label="Name"
        footnote="One name per account, so a bot can tell two accounts on the same site apart."
      >
        <FieldRow label="Name">
          <input
            name="name"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            maxLength={80}
            aria-label="Name (what bots see; give each account on one site its own)"
            placeholder={host === "" ? "What bots see, like Community forum" : host}
          />
        </FieldRow>
      </Group>
      <Group caption="Who may use it" footnote={accessNote(access)}>
        <BotsRow
          ticks={ticks}
          conversations={conversations}
          label={label}
          onOpen={() => open("bots")}
        />
        <AskRow access={access} setAccess={setAccess} hostless={false} />
        <ExpiresRow expiry={expiry} setExpiry={setExpiry} />
        {approvedShown ? (
          <NavRow
            title="Approved sites"
            value={String(ticks.approved.length)}
            onClick={() => open("approved")}
          />
        ) : null}
      </Group>
      {browserLogin === undefined ? null : (
        <Footnote>This login uses a browser. You can edit its name and access here.</Footnote>
      )}
      <Group label="More">
        {browserLogin === undefined ? (
          <NavRow title="How the site signs in" onClick={() => open("signin")} />
        ) : null}
        {item === undefined ? null : (
          <NavRow title="Audit" value={lastUsedText(item)} onClick={() => open("audit")} />
        )}
      </Group>
      {errorNote}
      {item === undefined || remove === undefined ? null : (
        <DeleteRow
          label="Delete login"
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

  const signIn = (
    <Page title="How the site signs in" backLabel={title} onBack={back}>
      <Footnote>Most sites work with the defaults. Change these only if signing in fails.</Footnote>
      <Group caption="Addresses">
        <FieldRow label="Login page">
          <input
            type="url"
            value={loginPage}
            aria-label="Login page (loaded first)"
            placeholder={
              loginAddresses.page === undefined
                ? "None: the form is posted directly"
                : defaultLoginPage(host || "site", port)
            }
            onChange={(event) => setLoginPage(event.currentTarget.value)}
          />
        </FieldRow>
        <FieldRow label="Form address">
          <input
            type="url"
            value={loginAction}
            aria-label="Form address (posted to)"
            placeholder="Same as the login page"
            onChange={(event) => setLoginAction(event.currentTarget.value)}
          />
        </FieldRow>
      </Group>
      <Group caption="The form's fields">
        <FieldRow label="Username">
          <input
            value={usernameField}
            aria-label="Username field"
            onChange={(event) => setUsernameField(event.currentTarget.value)}
          />
        </FieldRow>
        <FieldRow label="Password">
          <input
            value={passwordField}
            aria-label="Password field"
            onChange={(event) => setPasswordField(event.currentTarget.value)}
          />
        </FieldRow>
      </Group>
      <Group caption="CSRF token">
        <ChoiceRow
          title="Read from"
          value={csrfFrom}
          aria-label="CSRF token from"
          onChange={(choiceValue) => {
            const next = choiceValue;
            setCsrfFrom(next === "cookie" || next === "input" ? next : "none");
          }}
          options={[
            { value: "none", label: "None" },
            { value: "input", label: "A hidden input on the login page" },
            { value: "cookie", label: "A cookie" },
          ]}
        />
        {csrfFrom === "none" ? null : (
          <>
            <FieldRow label="Its name">
              <input
                value={csrfName}
                onChange={(event) => setCsrfName(event.currentTarget.value)}
                required
              />
            </FieldRow>
            <ChoiceRow
              title="Sent back as"
              value={csrfTo}
              onChange={(choiceValue) => setCsrfTo(choiceValue === "header" ? "header" : "field")}
              options={[
                { value: "field", label: "A form field" },
                { value: "header", label: "A header" },
              ]}
            />
            <FieldRow label="Named">
              <input
                value={csrfAs}
                onChange={(event) => setCsrfAs(event.currentTarget.value)}
                required
              />
            </FieldRow>
          </>
        )}
      </Group>
      <Group footnote="Optional: the cookie that shows the sign-in worked.">
        <FieldRow label="Session cookie">
          <input
            value={sessionCookie}
            aria-label="Session cookie"
            onChange={(event) => setSessionCookie(event.currentTarget.value)}
          />
        </FieldRow>
      </Group>
      <Group caption="HTTP methods bots may use while signed in">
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
            rows={1}
            value={paths}
            aria-label="Path prefixes (optional, comma or line separated)"
            placeholder="Any path"
            onChange={(event) => setPaths(event.currentTarget.value)}
          />
        </FieldRow>
        <FieldRow label="Port">
          <input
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
      <Group caption="For you">
        <FieldRow label="Note">
          <input
            name="hint"
            defaultValue={item?.hint}
            maxLength={120}
            aria-label="Note (optional, for you)"
            placeholder="Optional"
          />
        </FieldRow>
      </Group>
      {errorNote}
    </Page>
  );

  return (
    <form
      id={formId}
      className="settings-form"
      aria-label={item === undefined ? "Add login" : `Edit ${item.name}`}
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
              "approved",
              <Page title="Approved sites" backLabel={title} onBack={back}>
                <ApprovedSites policy={policy} access={access} ticks={ticks} />
                {errorNote}
              </Page>,
            ],
            ...(browserLogin === undefined ? ([["signin", signIn]] as const) : []),
            ...(item === undefined
              ? []
              : ([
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
