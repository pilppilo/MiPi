/**
 * Settings → Plugs (MIPI-139): the remote services (MCP servers) MiPi's bots may call. A plug is an HTTPS address,
 * how MiPi signs in (nothing, a Vault secret sent in its header, or OAuth 2.1 in the owner's own browser), and the bots
 * that may use it. Shown only while the agent advertises the `plugs` capability. A secret's value never comes here: a
 * plug names its secret, and an OAuth plug only shows whether it is signed in.
 *
 * Each tool is Allow, Ask first or Block, as with MCP connectors in Claude. A refresh that finds tools added, removed or
 * changed keeps nothing until the owner reviews and accepts it (slice 3).
 *
 * Each plug has a data trust (MIPI-154): Outside, My service or Public results only. Trusting a plug, or letting a
 * trusted plug's new tools run, asks the owner to confirm first and offers to set its publishing tools to Ask first.
 */
import { type FormEvent, useEffect, useId, useState } from "react";
import { type ConversationSummary, ROOT_CONVERSATION_ID } from "../protocol.ts";
import {
  directoryEntryFor,
  type PlugDirectoryEntry,
  type PlugInput,
  PLUG_OAUTH_ERRORS,
  type PlugOAuthError,
  type PlugPermission,
  type PlugRefresh,
  type PlugsList,
  type PlugToolChange,
  type PlugToolSummary,
  type PlugTrust,
  type PlugView,
  permissionSummary,
  type ToolPermission,
  trustBadge,
  trustOf,
} from "../lib/plugs.ts";
import { plugsApi } from "./plugs-api.ts";
import { keyedPage, Page, PageStack, usePages } from "./settings-nav.tsx";
import {
  ActionRow,
  CheckRow,
  ChoiceRow,
  DeleteRow,
  FieldRow,
  Footnote,
  Group,
  InfoRow,
  NavRow,
  Notice,
  Pill,
} from "./settings-ui.tsx";

type PlugsPage = { readonly kind: "add" } | { readonly kind: "plug"; readonly id: string };

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Plugs request failed.";

const PERMISSION_LABELS: Record<PlugPermission, string> = {
  ask: "Ask first",
  allow: "Allow",
};

const TRUST_CHOICES: readonly { value: PlugTrust; label: string; detail: string }[] = [
  {
    value: "outside",
    label: "Outside",
    detail:
      "A third party: what it says is private to it, and an Ask first card warns before other data goes to it",
  },
  {
    value: "mine",
    label: "My service",
    detail:
      "Yours, like your GitHub or Linear: data may move between your services without a warning",
  },
  {
    value: "public",
    label: "Public results only",
    detail: "Answers are public, like web search: reading them never locks the chat",
  },
];

const trustLabel = (trust: PlugTrust): string =>
  TRUST_CHOICES.find(({ value }) => value === trust)?.label ?? "Outside";

/** A plug's row value (MIPI-154): its sign-in when that needs the owner, else its trust and an honest permission count. */
export function plugRowValue(plug: PlugView): string {
  const signIn = signInState(plug);
  if (signIn !== undefined) return signIn;
  const badge = trustBadge(trustOf(plug));
  // A list from a build before MIPI-154 has no counts: its default stands in.
  const summary =
    plug.toolCounts === undefined
      ? plug.permission === "allow"
        ? "Allowed"
        : "Ask first"
      : permissionSummary(plug);
  return badge === undefined ? summary : `${badge} · ${summary}`;
}

/**
 * The tools Settings offers to set to Ask first (MIPI-154): those the directory names as writing somewhere public for
 * this plug's address, among its listed tools, that would run without asking now.
 */
export function publicWriteAllowed(
  directory: readonly PlugDirectoryEntry[],
  url: string,
  tools: readonly PlugToolSummary[],
  settings: Pick<PlugView, "permission" | "toolPermissions">,
): string[] {
  const flagged = new Set(directoryEntryFor(directory, url)?.publicWriteTools ?? []);
  return tools
    .map(({ name }) => name)
    .filter((name) => flagged.has(name) && toolSetting(settings, name) === "allow");
}

/**
 * Whether saving needs the owner to confirm first (MIPI-154): the plug becomes one of their services, or a trusted
 * plug's new tools start running without asking.
 */
export function needsTrustConfirm(
  saved: Pick<PlugView, "permission" | "trust"> | undefined,
  next: { readonly trust: PlugTrust; readonly permission: PlugPermission },
): boolean {
  if (next.trust !== "mine") return false;
  const was = saved === undefined ? "outside" : trustOf(saved);
  return was !== "mine" || (next.permission === "allow" && saved?.permission !== "allow");
}

/** What the trust choice means, and the directory's suggestion for this address when it differs (MIPI-154). */
export function trustNote(
  directory: readonly PlugDirectoryEntry[],
  url: string,
  trust: PlugTrust,
): string {
  const suggested = directoryEntryFor(directory, url)?.suggestedTrust;
  const hint =
    suggested === undefined || suggested === trust
      ? ""
      : ` For this service, MiPi suggests ${trustLabel(suggested)}.`;
  return `Data trust decides what an Ask first card warns about, and what a turn started by another bot or the relay may send. A tool you set to Allow runs on your own turns and reminders whatever you choose here. Vault logins and secrets stay with their own site.${hint}`;
}

const TOOL_CHOICES: readonly { value: ToolPermission; label: string; detail: string }[] = [
  { value: "allow", label: "Allow", detail: "Changes run without asking" },
  { value: "ask", label: "Ask first", detail: "Reading runs; changes wait for you" },
  { value: "block", label: "Block", detail: "Never runs" },
];

/** A tool's setting: its own, or the plug's default. */
export const toolSetting = (
  plug: Pick<PlugView, "permission" | "toolPermissions">,
  tool: string,
): ToolPermission =>
  Object.hasOwn(plug.toolPermissions, tool) ? plug.toolPermissions[tool]! : plug.permission;

/**
 * The tool settings to save when the owner sets one tool: the saved ones for tools the plug lists now, plus this one.
 * A setting for a tool that's gone is left out, so an edit never brings back what a refresh dropped.
 */
export function nextToolPermissions(
  saved: Readonly<Record<string, ToolPermission>>,
  listed: readonly string[],
  tool: string,
  choice: ToolPermission,
): Record<string, ToolPermission> {
  const kept = new Set(listed);
  return {
    ...Object.fromEntries(Object.entries(saved).filter(([name]) => kept.has(name))),
    [tool]: choice,
  };
}

/** Where Connect sends the browser: the page itself, so tests can watch it without leaving. */
export const browser = { go: (url: string): void => window.location.assign(url) };

/** What a sign-in's return says, as Settings → Plugs opens on the plug (`?settings=plugs&plug=…&oauth=…`). */
export type PlugOAuthNotice =
  | { readonly kind: "ok" }
  | { readonly kind: "error"; readonly reason: PlugOAuthError | undefined };

/** The sign-in return's notice, from its query: MiPi's own codes only, anything else read as no reason. */
export function oauthNoticeOf(params: URLSearchParams): PlugOAuthNotice | undefined {
  const outcome = params.get("oauth");
  if (outcome === "ok") return { kind: "ok" };
  if (outcome !== "error") return undefined;
  const reason = params.get("reason");
  return {
    kind: "error",
    reason:
      reason !== null && Object.hasOwn(PLUG_OAUTH_ERRORS, reason)
        ? (reason as PlugOAuthError)
        : undefined,
  };
}

/** The notice's words: MiPi's own, never the service's. */
export const oauthNoticeText = (notice: PlugOAuthNotice): string =>
  notice.kind === "ok"
    ? "Signed in."
    : `Signing in failed. ${notice.reason === undefined ? "Try again." : PLUG_OAUTH_ERRORS[notice.reason]}`;

/** An OAuth plug's sign-in, in a word, for its row; nothing for a plug that signs in some other way or is signed in. */
export function signInState(plug: PlugView): string | undefined {
  switch (plug.oauth?.status) {
    case "needs-sign-in":
      return "Sign in";
    case "needs-reconnect":
      return "Reconnect";
    default:
      return undefined;
  }
}

/** What a kept refresh says under the tools: how many, and what changed. */
export function refreshSummary(result: Exclude<PlugRefresh, { kind: "review" }>): string {
  const count = `${result.tools.length} tool${result.tools.length === 1 ? "" : "s"}`;
  const extra = [
    ...(result.dropped > 0 ? [`${result.dropped} left out`] : []),
    ...(result.more ? ["the service listed more than MiPi reads"] : []),
  ];
  if (result.kind === "unchanged") {
    return `No tool changes: ${[count, ...extra].join(", ")}.`;
  }
  const parts = [
    count,
    ...(result.added.length > 0 ? [`${result.added.length} new`] : []),
    ...(result.removed.length > 0 ? [`${result.removed.length} gone`] : []),
    ...(result.changed.length > 0 ? [`${result.changed.length} changed`] : []),
    ...extra,
  ];
  return `Refreshed: ${parts.join(", ")}.`;
}

/** A changed tool's second line: what changed, its new description when that did. */
export function changeDetail(change: PlugToolChange): string {
  const what = [
    ...(change.description === undefined ? [] : ["description"]),
    ...(change.schemaChanged ? ["arguments"] : []),
  ].join(" and ");
  return change.description === undefined
    ? `Changed: ${what}.`
    : `Changed: ${what}. Was: ${change.description.before || "(none)"} Now: ${change.description.after || "(none)"}`;
}

/**
 * A refresh that found changes (slice 3): what the service added, removed and changed, the allowed tools that changed
 * called out first, and Accept or Discard. Nothing is kept until the owner accepts.
 */
function RefreshReview({
  review,
  askChanged,
  onAskChanged,
  askPublicWrite,
  onAskPublicWrite,
  disabled,
  onAnswer,
}: {
  readonly review: Extract<PlugRefresh, { kind: "review" }>;
  readonly askChanged: boolean;
  readonly onAskChanged: (value: boolean) => void;
  readonly askPublicWrite: boolean;
  readonly onAskPublicWrite: (value: boolean) => void;
  readonly disabled: boolean;
  readonly onAnswer: (accept: boolean) => void;
}) {
  const allowedChanged = review.changed.filter(({ allowed }) => allowed);
  const allowedAdded = review.added.filter(({ allowed }) => allowed);
  // New tools that publish and would run without asking (MIPI-154): offered back to Ask first.
  const publishing = allowedAdded.filter(({ publicWrite }) => publicWrite === true);
  // Allowed ones first: they would run changed without a card.
  const changes = [...review.changed].sort((a, b) => Number(b.allowed) - Number(a.allowed));
  return (
    <section aria-label="Review tool changes">
      {allowedChanged.length === 0 ? null : (
        <Notice tone="danger" role="alert">
          {allowedChanged.length === 1
            ? `${allowedChanged[0]!.name} is allowed and changed: it runs without asking. Check it before you accept.`
            : `${allowedChanged.length} allowed tools changed: they run without asking. Check them before you accept.`}
        </Notice>
      )}
      <Group
        caption="Review tool changes"
        footnote={[
          ...(review.dropped > 0
            ? [
                `${review.dropped} tool${review.dropped === 1 ? "" : "s"} the service listed can't be kept (no usable name, too large, or past MiPi's limit).`,
              ]
            : []),
          ...(review.more
            ? ["The service listed more tools than MiPi reads: the rest are left out."]
            : []),
          `Nothing changes until you accept. This review lasts until ${new Date(review.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`,
        ].join(" ")}
      >
        {changes.map((change) => (
          <InfoRow
            key={`changed:${change.name}`}
            title={change.name}
            detail={changeDetail(change)}
            value={change.allowed ? "Allowed · changed" : "Changed"}
            {...(change.allowed ? { valueTone: "danger" as const } : {})}
          />
        ))}
        {review.added.map((tool) => (
          <InfoRow
            key={`added:${tool.name}`}
            title={tool.name}
            detail={tool.description.slice(0, 160)}
            value={
              tool.allowed
                ? tool.publicWrite === true
                  ? "New · Allowed · publishes"
                  : "New · Allowed"
                : "New"
            }
            {...(tool.allowed && tool.publicWrite === true ? { valueTone: "danger" as const } : {})}
          />
        ))}
        {review.removed.map((name) => (
          <InfoRow key={`removed:${name}`} title={name} value="Gone" />
        ))}
        {allowedChanged.length === 0 ? null : (
          <CheckRow
            title="Ask first for the allowed tools that changed"
            checked={askChanged}
            disabled={disabled}
            onChange={(event) => onAskChanged(event.currentTarget.checked)}
          />
        )}
        {publishing.length === 0 ? null : (
          <CheckRow
            title="Set new write / publishing tools to Ask first"
            detail={publishing.map(({ name }) => name).join(", ")}
            checked={askPublicWrite}
            disabled={disabled}
            onChange={(event) => onAskPublicWrite(event.currentTarget.checked)}
          />
        )}
        <ActionRow disabled={disabled} onClick={() => onAnswer(true)}>
          Accept changes
        </ActionRow>
        <ActionRow disabled={disabled} onClick={() => onAnswer(false)}>
          Discard
        </ActionRow>
      </Group>
      {allowedAdded.length === 0 ? null : (
        <Footnote>
          {`New tools follow the plug's default, Allow: ${allowedAdded.map(({ name }) => name).join(", ")} would run without asking. Set them after you accept.`}
        </Footnote>
      )}
    </section>
  );
}

/** A plug's second line: where it is and how much it offers. */
export function plugDetail(plug: PlugView): string {
  const tools =
    plug.fetchedAt === undefined
      ? "not refreshed yet"
      : plug.toolCount === 1
        ? "1 tool"
        : `${plug.toolCount} tools`;
  return `${plug.host} · ${tools}`;
}

/**
 * What a directory entry fills in on the Add plug form (MIPI-144): its name, address and sign-in, and a line for each
 * header it needs besides its secret, left empty for the owner to fill.
 */
export function presetForm(entry: PlugDirectoryEntry): {
  readonly name: string;
  readonly url: string;
  readonly auth: PlugView["auth"]["kind"];
  readonly headers: string;
} {
  return {
    name: entry.name,
    url: entry.url,
    auth: entry.auth,
    headers: (entry.requiredHeaders ?? []).map(({ name }) => `${name}: `).join("\n"),
  };
}

/** What the owner needs to know about a directory entry before saving it. */
export function presetNote(entry: PlugDirectoryEntry): string {
  const how =
    entry.auth === "none"
      ? "A public service: nothing to sign in with."
      : entry.auth === "oauth"
        ? "Signs in with OAuth: save, then Connect."
        : `Signs in with a Vault secret${entry.secretHint === undefined ? "" : ` (${entry.secretHint})`}: add it in Settings → Vault first, allowing POST to ${URL.parse(entry.url)?.hostname ?? "its host"}.`;
  const headers = (entry.requiredHeaders ?? []).map(
    ({ name, placeholder, hint }) =>
      `Fill in ${name} under Other headers: ${placeholder}${hint === undefined ? "" : ` (${hint})`}.`,
  );
  return [how, ...headers, `Docs: ${entry.docsUrl}`].join(" ");
}

/** Static headers as the form edits them: one `Name: value` per line. */
export function headersText(headers: Readonly<Record<string, string>> | undefined): string {
  return Object.entries(headers ?? {})
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

/**
 * The form's header lines back to names and values. A line without a colon is an error, and so is one with nothing
 * after it: a quick-add header left unfilled (MIPI-144) would otherwise be saved empty and break every call.
 */
export function parseHeaders(
  text: string,
):
  | { readonly ok: true; readonly headers: Record<string, string> }
  | { readonly ok: false; readonly line: string; readonly problem: "format" | "empty" } {
  const headers: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false, line, problem: "format" };
    const value = line.slice(colon + 1).trim();
    if (value === "") return { ok: false, line, problem: "empty" };
    headers[line.slice(0, colon).trim()] = value;
  }
  return { ok: true, headers };
}

export function SettingsPlugsSection({
  disabled,
  conversations,
  label,
  initialPlug,
  oauthNotice,
}: {
  readonly disabled: boolean;
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
  /** The plug to open at once: the one a sign-in just returned to. */
  readonly initialPlug?: string;
  /** How that sign-in went. */
  readonly oauthNotice?: PlugOAuthNotice;
}) {
  const [list, setList] = useState<PlugsList>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const { pages, open, back } = usePages<PlugsPage>();
  // Opened once, when the list first arrives: going back to the list afterwards stays there.
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (opened || list === undefined) return;
    setOpened(true);
    if (initialPlug !== undefined && list.plugs.some(({ id }) => id === initialPlug)) {
      open({ kind: "plug", id: initialPlug });
    }
  }, [list, opened, initialPlug, open]);

  useEffect(() => {
    const controller = new AbortController();
    void plugsApi.list(controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setList(next);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(errorText(failure));
      },
    );
    return () => controller.abort();
  }, [attempt]);
  const reload = () => {
    setError(undefined);
    setAttempt((current) => current + 1);
  };

  const root = (
    <Page title="Plugs">
      <section aria-label="Plugs">
        <Footnote>
          Remote MCP servers MiPi's bots can call. MiPi sends a Vault secret for a plug itself; no
          bot ever sees it. What a service says back is treated as data, never as instructions.
        </Footnote>
        {error === undefined ? null : (
          <Notice tone="danger" role="alert" action={<Pill onClick={reload}>Retry</Pill>}>
            {error}
          </Notice>
        )}
        {oauthNotice === undefined ||
        (initialPlug !== undefined &&
          list?.plugs.some(({ id }) => id === initialPlug) === true) ? null : (
          <Notice {...(oauthNotice.kind === "ok" ? {} : { tone: "danger" as const })} role="status">
            {oauthNoticeText(oauthNotice)}
          </Notice>
        )}
        {list === undefined ? (
          error === undefined ? (
            <Footnote role="status">Loading plugs…</Footnote>
          ) : null
        ) : (
          <>
            <Group
              caption="Plugs"
              footnote={
                list.plugs.length === 0 ? "No plugs yet. Add a service's MCP address." : undefined
              }
            >
              {list.plugs.map((plug) => (
                <NavRow
                  key={plug.id}
                  title={plug.name}
                  detail={plugDetail(plug)}
                  value={plugRowValue(plug)}
                  onClick={() => open({ kind: "plug", id: plug.id })}
                />
              ))}
              <ActionRow disabled={disabled} onClick={() => open({ kind: "add" })}>
                Add plug
              </ActionRow>
            </Group>
          </>
        )}
      </section>
    </Page>
  );

  const pageFor = (page: PlugsPage) => {
    if (list === undefined) return null;
    const common = {
      list,
      conversations,
      label,
      disabled,
      saved: () => {
        reload();
        back({ discard: true });
      },
    };
    switch (page.kind) {
      case "add":
        return <PlugForm key="add" {...common} />;
      case "plug": {
        const plug = list.plugs.find(({ id }) => id === page.id);
        return plug === undefined ? null : (
          <PlugForm
            key={plug.id}
            plug={plug}
            {...common}
            changed={reload}
            {...(plug.id === initialPlug && oauthNotice !== undefined
              ? { notice: oauthNotice }
              : {})}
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
      {[keyedPage("list", root), ...pages.map(({ key, page }) => keyedPage(key, pageFor(page)))]}
    </PageStack>
  );
}

function PlugForm({
  plug,
  list,
  conversations,
  label,
  disabled,
  saved,
  changed,
  notice,
}: {
  readonly plug?: PlugView;
  /** How a sign-in that just returned here went. */
  readonly notice?: PlugOAuthNotice;
  readonly list: PlugsList;
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
  readonly disabled: boolean;
  readonly saved: () => void;
  readonly changed?: () => void;
}) {
  const ids = {
    name: useId(),
    url: useId(),
    headers: useId(),
    clientId: useId(),
    clientSecret: useId(),
  };
  const [name, setName] = useState(plug?.name ?? "");
  const [url, setUrl] = useState(plug?.url ?? "https://");
  const [auth, setAuth] = useState<PlugView["auth"]["kind"]>(plug?.auth.kind ?? "none");
  // OAuth's Advanced: a client the owner registered by hand. Its secret is never saved with the plug: it goes with
  // Connect, straight to the Vault, and the field starts empty every time.
  const savedClientId = plug?.auth.kind === "oauth" ? (plug.auth.manualClientId ?? "") : "";
  const [clientId, setClientId] = useState(savedClientId);
  const [clientSecret, setClientSecret] = useState("");
  const [advanced, setAdvanced] = useState(savedClientId !== "");
  const [secretId, setSecretId] = useState(plug?.auth.kind === "secret" ? plug.auth.secretId : "");
  const [headers, setHeaders] = useState(
    headersText(plug?.auth.kind === "secret" ? plug.auth.staticHeaders : undefined),
  );
  const [bots, setBots] = useState<readonly number[]>(plug?.bots ?? [ROOT_CONVERSATION_ID]);
  const [permission, setPermission] = useState<PlugPermission>(plug?.permission ?? "ask");
  // Every plug starts outside (MIPI-154); a directory entry may only suggest otherwise.
  const [trust, setTrust] = useState<PlugTrust>(plug === undefined ? "outside" : trustOf(plug));
  // Whether the owner chose a trust in this form. Until they do, an edit never sends one, so the server's reset on a
  // move to another host stands (MIPI-154).
  const [trustTouched, setTrustTouched] = useState(false);
  // Trusting a plug waits for the owner to confirm, with its publishing tools offered back to Ask first.
  const [confirming, setConfirming] = useState(false);
  const [askPublishing, setAskPublishing] = useState(true);
  // Quick add (MIPI-144): a directory entry the owner picked, which filled in the form.
  const [preset, setPreset] = useState<PlugDirectoryEntry>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [tools, setTools] = useState<readonly PlugToolSummary[]>();
  const [refreshNote, setRefreshNote] = useState<string>();
  // A refresh that found changes (slice 3): shown for review, kept only once the owner accepts it.
  const [review, setReview] = useState<Extract<PlugRefresh, { kind: "review" }>>();
  const [askChanged, setAskChanged] = useState(true);
  const [askPublicWrite, setAskPublicWrite] = useState(true);

  useEffect(() => {
    if (plug === undefined || plug.fetchedAt === undefined) return;
    const controller = new AbortController();
    void plugsApi.tools(plug.id, controller.signal).then(
      ({ tools: listed }) => {
        if (!controller.signal.aborted) setTools(listed);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(`Couldn't load the tools: ${errorText(failure)}`);
      },
    );
    return () => controller.abort();
  }, [plug?.id, plug?.fetchedAt]);

  const offered = conversations.filter(
    ({ kind, archivedAt, id }) =>
      (kind === "main" || kind === "bot") && (archivedAt === undefined || bots.includes(id)),
  );

  /** The sign-in as the form sends it. An OAuth plug's Vault link is never sent: only signing in sets it. */
  const authInput = (): PlugInput["auth"] => {
    switch (auth) {
      case "none":
        return { kind: "none" };
      case "secret": {
        const parsed = parseHeaders(headers);
        return {
          kind: "secret",
          secretId,
          ...(parsed.ok && Object.keys(parsed.headers).length > 0
            ? { staticHeaders: parsed.headers }
            : {}),
        };
      }
      case "oauth":
        return {
          kind: "oauth",
          ...(advanced && clientId.trim() !== "" ? { manualClientId: clientId.trim() } : {}),
        };
      default: {
        const _: never = auth;
        return _;
      }
    }
  };

  /** Save, from the form (`event`), or from the confirm's own button (no event): only that one skips the confirm. */
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    setError(undefined);
    const confirmed = event === undefined && confirming;
    // Other headers only show (and are only sent) for a Vault secret: never refuse a hidden field.
    if (auth === "secret") {
      const parsed = parseHeaders(headers);
      if (!parsed.ok) {
        setError(
          parsed.problem === "empty"
            ? `Fill in a value for "${parsed.line.replace(/:$/, "")}", or remove that line`
            : `"${parsed.line}" isn't a header: write Name: value`,
        );
        return;
      }
    }
    if (auth === "secret" && secretId === "") {
      setError("Choose the Vault secret MiPi signs in with");
      return;
    }
    // Becoming one of the owner's services, or letting a trusted plug's new tools run, waits for a confirm (MIPI-154).
    if (!confirmed && needsTrustConfirm(trustBefore, { trust: shownTrust, permission })) {
      // The confirm lists the tools that run without asking: it waits until they are known.
      if (toolsLoading) {
        setError("The plug's tools are still loading: save again in a moment");
        return;
      }
      setAskPublishing(true);
      setConfirming(true);
      return;
    }
    const askFor =
      confirmed && askPublishing && plug !== undefined ? publishingAllowed : ([] as string[]);
    const input = {
      name,
      url,
      auth: authInput(),
      bots,
      permission,
      // Only a trust the owner chose: an untouched one would undo the reset when the plug moves host.
      ...(plug === undefined || trustTouched ? { trust } : {}),
      ...(askFor.length === 0
        ? {}
        : {
            toolPermissions: askFor.reduce(
              (next, tool) =>
                nextToolPermissions(
                  next,
                  (tools ?? []).map(({ name: one }) => one),
                  tool,
                  "ask",
                ),
              toolPermissions,
            ),
          }),
    };
    setBusy(true);
    try {
      if (plug === undefined) await plugsApi.create(input);
      else await plugsApi.update(plug.id, input);
      setConfirming(false);
      saved();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  // A tool's setting saves at once, as in Claude's connector settings. The saved settings follow the plug as it
  // reloads (a refresh drops a gone tool's setting on the server), so an edit never writes back a stale one.
  const savedTools = plug?.toolPermissions;
  const [toolPermissions, setToolPermissions] = useState<Readonly<Record<string, ToolPermission>>>(
    savedTools ?? {},
  );
  const savedToolsKey = JSON.stringify(savedTools ?? {});
  useEffect(() => {
    setToolPermissions(JSON.parse(savedToolsKey) as Record<string, ToolPermission>);
  }, [savedToolsKey]);
  // Tool rows show the default as the form has it now, saved or not.
  const shown = { permission, toolPermissions };
  // Another host is another service: the server resets its trust unless the owner chooses one (MIPI-154).
  const hostMoved =
    plug !== undefined &&
    URL.parse(url.trim()) !== null &&
    URL.parse(url.trim())!.hostname.toLowerCase() !== plug.host;
  const shownTrust: PlugTrust =
    plug === undefined || trustTouched ? trust : hostMoved ? "outside" : trustOf(plug);
  const trustBefore: Pick<PlugView, "permission" | "trust"> | undefined =
    plug === undefined ? undefined : hostMoved ? { permission: plug.permission } : plug;
  const toolsLoading = plug?.fetchedAt !== undefined && tools === undefined;
  // A confirm answers the form as it was shown: any edit closes it, and the next Save asks again.
  useEffect(() => {
    setConfirming(false);
  }, [name, url, auth, secretId, headers, bots, clientId, advanced]);
  const allowedNow = (tools ?? []).filter(({ name: one }) => toolSetting(shown, one) === "allow");
  const publishingAllowed = publicWriteAllowed(list.directory, url, tools ?? [], shown);
  const setTool = async (tool: string, value: string) => {
    const choice = TOOL_CHOICES.find((option) => option.value === value)?.value;
    if (plug === undefined || choice === undefined) return;
    const next = nextToolPermissions(
      toolPermissions,
      (tools ?? []).map(({ name: one }) => one),
      tool,
      choice,
    );
    setBusy(true);
    setError(undefined);
    try {
      const updated = await plugsApi.update(plug.id, { toolPermissions: next });
      setToolPermissions(updated.toolPermissions);
      changed?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    if (plug === undefined) return;
    setBusy(true);
    setError(undefined);
    setRefreshNote(undefined);
    setReview(undefined);
    try {
      const result = await plugsApi.refresh(plug.id);
      switch (result.kind) {
        case "saved":
        case "unchanged":
          setTools(result.tools);
          setRefreshNote(refreshSummary(result));
          changed?.();
          break;
        case "review":
          // Nothing is kept yet: the owner reads what changed, then accepts or discards it.
          setReview(result);
          setAskChanged(true);
          setAskPublicWrite(true);
          break;
        default: {
          const _: never = result;
          return _;
        }
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const answerReview = async (accept: boolean) => {
    if (plug === undefined || review === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      if (accept) {
        const result = await plugsApi.acceptRefresh(plug.id, {
          previewToken: review.previewToken,
          // Only ever about allowed tools that changed: with none, the box isn't shown and nothing is reset.
          askChanged: askChanged && review.changed.some(({ allowed }) => allowed),
          // Sent only when a new allowed tool publishes and the box is ticked (MIPI-154).
          ...(askPublicWrite &&
          review.added.some(({ allowed, publicWrite }) => allowed && publicWrite === true)
            ? { askPublicWrite: true }
            : {}),
        });
        // The settings as the accept left them, so a tool set back to Ask first never shows Allow meanwhile.
        setToolPermissions(result.toolPermissions);
        setTools(result.tools);
        setRefreshNote(refreshSummary(result));
        changed?.();
      } else {
        await plugsApi.discardRefresh(plug.id, review.previewToken);
        setRefreshNote("Changes discarded: the tools stay as they were.");
      }
      setReview(undefined);
    } catch (failure) {
      // An expired or stale review can't be answered: it goes, and the owner refreshes again.
      setReview(undefined);
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  /** Sends the owner's browser to the service to sign in; it comes back to this plug. */
  const connect = async () => {
    if (plug === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const { authorizeUrl } = await plugsApi.oauthStart(
        plug.id,
        advanced && clientSecret !== "" ? clientSecret : undefined,
      );
      setClientSecret("");
      browser.go(authorizeUrl);
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (plug === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      await plugsApi.oauthDisconnect(plug.id);
      // A review made under the old sign-in can't be accepted any more.
      setReview(undefined);
      changed?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  // Connect signs in as the plug is saved: a form changed since then is saved first.
  const savedOAuth =
    plug?.auth.kind === "oauth" &&
    auth === "oauth" &&
    url.trim() === plug.url &&
    (advanced ? clientId.trim() : "") === savedClientId.trim();

  const locked = disabled || busy;
  return (
    <Page
      title={plug?.name ?? "Add plug"}
      backLabel="Plugs"
      actions={
        <Pill primary type="submit" form={ids.name + "-form"} disabled={locked}>
          Save
        </Pill>
      }
    >
      <form id={ids.name + "-form"} onSubmit={(event) => void submit(event)}>
        {notice === undefined ? null : (
          <Notice {...(notice.kind === "ok" ? {} : { tone: "danger" as const })} role="status">
            {oauthNoticeText(notice)}
          </Notice>
        )}
        {error === undefined ? null : (
          <Notice tone="danger" role="alert">
            {error}
          </Notice>
        )}
        {plug === undefined && list.directory.length > 0 ? (
          <>
            <Group caption="Quick add">
              <ChoiceRow
                title="Service"
                value={preset?.id ?? ""}
                disabled={locked}
                options={[
                  { value: "", label: "Other", detail: "Type the address yourself" },
                  ...list.directory.map((entry) => ({
                    value: entry.id,
                    label: entry.name,
                    detail: entry.description,
                  })),
                ]}
                onChange={(value) => {
                  const entry = list.directory.find(({ id }) => id === value);
                  setPreset(entry);
                  if (entry === undefined) return;
                  const filled = presetForm(entry);
                  setName(filled.name);
                  setUrl(filled.url);
                  setAuth(filled.auth);
                  setHeaders(filled.headers);
                }}
              />
            </Group>
            {preset === undefined ? null : <Footnote>{presetNote(preset)}</Footnote>}
          </>
        ) : null}
        <Group>
          <FieldRow label="Name" htmlFor={ids.name}>
            <input
              id={ids.name}
              value={name}
              maxLength={80}
              required
              disabled={locked}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </FieldRow>
          <FieldRow label="Address" htmlFor={ids.url}>
            <input
              id={ids.url}
              type="url"
              inputMode="url"
              value={url}
              required
              disabled={locked}
              onChange={(event) => setUrl(event.currentTarget.value)}
            />
          </FieldRow>
        </Group>
        <Footnote>The service's MCP address, starting with https://.</Footnote>

        <Group caption="Sign in">
          <ChoiceRow
            title="With"
            value={auth}
            disabled={locked}
            options={[
              { value: "none", label: "Nothing", detail: "A public service" },
              { value: "secret", label: "A Vault secret", detail: "An API key sent in its header" },
              { value: "oauth", label: "OAuth 2.1", detail: "You sign in to the service" },
            ]}
            onChange={(value) => setAuth(value === "secret" || value === "oauth" ? value : "none")}
          />
          {auth === "secret" ? (
            <ChoiceRow
              title="Secret"
              value={secretId}
              disabled={locked || list.secrets.length === 0}
              detail={
                list.secrets.length === 0 ? "Add a secret in Settings → Vault first" : undefined
              }
              options={list.secrets.map((secret) => ({
                value: secret.id,
                label: secret.name,
                detail: `${secret.header} · ${secret.hosts.length === 0 ? "any site you approve" : secret.hosts.join(", ")}`,
              }))}
              onChange={setSecretId}
            />
          ) : null}
        </Group>
        {auth === "oauth" ? (
          <>
            <Group caption="Advanced">
              <CheckRow
                title="Use my own client"
                checked={advanced}
                disabled={locked}
                onChange={(event) => setAdvanced(event.currentTarget.checked)}
              />
              {advanced ? (
                <>
                  <FieldRow label="Client ID" htmlFor={ids.clientId}>
                    <input
                      id={ids.clientId}
                      value={clientId}
                      maxLength={512}
                      autoComplete="off"
                      disabled={locked}
                      onChange={(event) => setClientId(event.currentTarget.value)}
                    />
                  </FieldRow>
                  {plug === undefined ? null : (
                    <FieldRow label="Client secret" htmlFor={ids.clientSecret}>
                      <input
                        id={ids.clientSecret}
                        type="password"
                        value={clientSecret}
                        autoComplete="off"
                        placeholder="Only if the client has one"
                        disabled={locked}
                        onChange={(event) => setClientSecret(event.currentTarget.value)}
                      />
                    </FieldRow>
                  )}
                </>
              ) : null}
            </Group>
            <Footnote>
              {advanced
                ? "For a service that doesn't let MiPi register itself. Register a client there with the address below as its redirect URI. A client secret goes to the Vault when you connect, and is never shown again."
                : "MiPi registers itself with the service when you connect. Save the plug, then connect it."}
              {advanced ? (
                <>
                  {" "}
                  <code>{`${window.location.origin}/api/plugs/oauth/callback`}</code>
                </>
              ) : null}
            </Footnote>
          </>
        ) : null}
        {auth === "secret" ? (
          <>
            <Group caption="Other headers">
              <FieldRow label="Headers" htmlFor={ids.headers}>
                <textarea
                  id={ids.headers}
                  rows={2}
                  value={headers}
                  placeholder="X-Workspace-Slug: acme"
                  disabled={locked}
                  onChange={(event) => setHeaders(event.currentTarget.value)}
                />
              </FieldRow>
            </Group>
            <Footnote>
              Headers that aren't secret, one per line. The secret must allow POST to this address,
              and its bots must include the bots ticked below.
            </Footnote>
          </>
        ) : null}

        <Group caption="Bots that may use it">
          {offered.map((bot) => (
            <CheckRow
              key={bot.id}
              title={label(bot) + (bot.archivedAt === undefined ? "" : " (archived)")}
              checked={bots.includes(bot.id)}
              disabled={locked}
              onChange={(event) => {
                const on = event.currentTarget.checked;
                setBots((current) =>
                  on ? [...current, bot.id] : current.filter((id) => id !== bot.id),
                );
              }}
            />
          ))}
        </Group>

        <Group caption="Permissions">
          <ChoiceRow
            title="New tools"
            value={permission}
            disabled={locked}
            options={(Object.keys(PERMISSION_LABELS) as PlugPermission[]).map((value) => ({
              value,
              label: PERMISSION_LABELS[value],
            }))}
            onChange={(value) => {
              if (value === "ask" || value === "allow") setPermission(value);
              setConfirming(false);
            }}
          />
        </Group>
        <Footnote>
          For tools without a setting of their own, including any the service adds later. A call
          that only reads never waits for you, unless you block the tool. An allowed tool runs
          without asking on your own turns and reminders, also when the chat holds private data. If
          a web page or a service tricks the bot, that tool could change something or send that data
          out. Choose Ask first for a tool you're unsure about.
        </Footnote>

        <Group caption="Data trust">
          <ChoiceRow
            title="This service is"
            value={shownTrust}
            disabled={locked}
            options={TRUST_CHOICES.map(({ value, label: text, detail }) => ({
              value,
              label: text,
              detail,
            }))}
            onChange={(value) => {
              const next = TRUST_CHOICES.find((choice) => choice.value === value)?.value;
              if (next !== undefined) {
                setTrust(next);
                setTrustTouched(true);
              }
              setConfirming(false);
            }}
          />
        </Group>
        <Footnote>
          {trustNote(list.directory, url, shownTrust)}
          {hostMoved && !trustTouched && plug !== undefined && trustOf(plug) !== "outside"
            ? " A new host is another service: its trust goes back to Outside unless you choose it again."
            : ""}
        </Footnote>
        {!confirming ? null : (
          <section aria-label="Confirm data trust">
            <Notice tone="danger" role="alert">
              {shownTrust === "mine" && trustOf(trustBefore ?? {}) !== "mine"
                ? `Set ${name || "this plug"} as your service? Ask first cards then stop warning when data from your other services goes to it, and work from another bot or the relay may ask to send that data instead of being refused.`
                : `Let ${name || "this plug"}'s new tools run without asking? On your own turns and reminders, anything private in the chat may then go to them, also what the bot read on your computer.`}
            </Notice>
            <Group
              caption="Runs without asking"
              footnote={
                permission === "allow"
                  ? "New tools follow the plug's default, Allow, and run without asking too."
                  : "New tools follow the plug's default, Ask first."
              }
            >
              {allowedNow.length === 0 ? (
                <InfoRow title="No tools are allowed now" />
              ) : (
                allowedNow.map((tool) => (
                  <InfoRow
                    key={tool.name}
                    title={tool.name}
                    value={publishingAllowed.includes(tool.name) ? "Publishes" : "Allowed"}
                    {...(publishingAllowed.includes(tool.name)
                      ? { valueTone: "danger" as const }
                      : {})}
                  />
                ))
              )}
              {publishingAllowed.length === 0 ? null : (
                <CheckRow
                  title="Set write / publishing tools to Ask first"
                  detail={publishingAllowed.join(", ")}
                  checked={askPublishing}
                  disabled={locked}
                  onChange={(event) => setAskPublishing(event.currentTarget.checked)}
                />
              )}
              <ActionRow disabled={locked || toolsLoading} onClick={() => void submit()}>
                Confirm and save
              </ActionRow>
              <ActionRow disabled={locked} onClick={() => setConfirming(false)}>
                Cancel
              </ActionRow>
            </Group>
          </section>
        )}
      </form>

      {plug?.oauth === undefined ? null : (
        <Group
          caption="Connection"
          footnote={
            savedOAuth
              ? "You sign in on the service's own page; MiPi keeps the sign-in in the Vault and no bot ever sees it."
              : "Save your changes first, then connect."
          }
        >
          <InfoRow
            title="Status"
            value={
              plug.oauth.status === "connected"
                ? "Connected"
                : plug.oauth.status === "needs-reconnect"
                  ? "Needs reconnect"
                  : "Not signed in"
            }
            {...(plug.oauth.scopes === undefined || plug.oauth.scopes.length === 0
              ? {}
              : { detail: `Scopes: ${plug.oauth.scopes.join(" ")}` })}
          />
          <ActionRow disabled={locked || !savedOAuth} onClick={() => void connect()}>
            {plug.oauth.status === "needs-sign-in" ? "Connect" : "Reconnect"}
          </ActionRow>
          {plug.oauth.status === "needs-sign-in" ? null : (
            <ActionRow disabled={locked} onClick={() => void disconnect()}>
              Disconnect
            </ActionRow>
          )}
        </Group>
      )}
      {plug === undefined || review === undefined ? null : (
        <RefreshReview
          review={review}
          askChanged={askChanged}
          onAskChanged={setAskChanged}
          askPublicWrite={askPublicWrite}
          onAskPublicWrite={setAskPublicWrite}
          disabled={locked}
          onAnswer={(accept) => void answerReview(accept)}
        />
      )}
      {plug === undefined ? null : (
        <>
          <Group caption="Tools" footnote={refreshNote}>
            {(tools ?? []).map((tool) => (
              <ChoiceRow
                key={tool.name}
                title={tool.name}
                detail={tool.description.slice(0, 160)}
                value={toolSetting(shown, tool.name)}
                // Settings wait while a review does: a change now would change what the review flags as allowed.
                disabled={locked || review !== undefined}
                options={TOOL_CHOICES.map(({ value, label: text, detail }) => ({
                  value,
                  label: text,
                  detail,
                }))}
                onChange={(value) => void setTool(tool.name, value)}
              />
            ))}
            <ActionRow disabled={locked || review !== undefined} onClick={() => void refresh()}>
              {plug.fetchedAt === undefined ? "Get tools" : "Refresh tools"}
            </ActionRow>
          </Group>
          <DeleteRow
            label="Remove plug"
            verb="Remove"
            name={plug.name}
            note={
              plug.auth.kind === "oauth"
                ? "Its tools and its sign-in go with it."
                : "Its tools go with it. The Vault secret it used stays."
            }
            disabled={locked}
            onDelete={async () => {
              await plugsApi.remove(plug.id);
              saved();
            }}
          />
        </>
      )}
    </Page>
  );
}
