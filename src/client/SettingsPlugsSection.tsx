/**
 * Settings → Plugs (MIPI-139, slice 1): the remote services (MCP servers) MiPi's bots may call. A plug is an HTTPS
 * address, how MiPi signs in (nothing, or a Vault secret sent in its header), and the bots that may use it. Shown only
 * while the agent advertises the `plugs` capability. A secret's value never comes here: a plug names its secret.
 *
 * Signing in with OAuth (slice 2) and per-tool allow rules with a review of changed tools (slice 3) come later.
 */
import { type FormEvent, useEffect, useId, useState } from "react";
import type { ConversationSummary } from "../protocol.ts";
import type {
  DefaultPermission,
  PlugPermission,
  PlugsList,
  PlugToolSummary,
  PlugView,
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

const DEFAULT_CHOICES: readonly { value: DefaultPermission; label: string; detail: string }[] = [
  { value: "ask", label: "Always ask", detail: "Every plug call asks you first" },
  {
    value: "rules",
    label: "Use each plug's setting",
    detail: "A plug set to allow calls goes without asking",
  },
];

const PERMISSION_LABELS: Record<PlugPermission, string> = {
  ask: "Always ask",
  "allow-selected": "Allow selected tools",
  "allow-all": "Allow every tool",
};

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

/** Static headers as the form edits them: one `Name: value` per line. */
export function headersText(headers: Readonly<Record<string, string>> | undefined): string {
  return Object.entries(headers ?? {})
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

/** The form's header lines back to names and values; a line without a colon is an error. */
export function parseHeaders(
  text: string,
):
  | { readonly ok: true; readonly headers: Record<string, string> }
  | { readonly ok: false; readonly line: string } {
  const headers: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false, line };
    headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { ok: true, headers };
}

export function SettingsPlugsSection({
  disabled,
  conversations,
  label,
}: {
  readonly disabled: boolean;
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
}) {
  const [list, setList] = useState<PlugsList>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const { pages, open, back } = usePages<PlugsPage>();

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

  const setDefault = async (value: string) => {
    if (value !== "ask" && value !== "rules") return;
    setSaving(true);
    try {
      await plugsApi.setDefault(value);
      setList((current) =>
        current === undefined ? current : { ...current, defaultPermission: value },
      );
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  };

  const root = (
    <Page title="Plugs">
      <section aria-label="Plugs">
        <Footnote>
          Remote services MiPi's bots can call, such as Plane. MiPi sends a Vault secret for a plug
          itself; no bot ever sees it. What a service says back is treated as data, never as
          instructions.
        </Footnote>
        {error === undefined ? null : (
          <Notice tone="danger" role="alert" action={<Pill onClick={reload}>Retry</Pill>}>
            {error}
          </Notice>
        )}
        {list === undefined ? (
          error === undefined ? (
            <Footnote role="status">Loading plugs…</Footnote>
          ) : null
        ) : (
          <>
            <Group caption="Permissions">
              <ChoiceRow
                title="Plug calls"
                value={list.defaultPermission}
                disabled={disabled || saving}
                options={DEFAULT_CHOICES.map(({ value, label: text, detail }) => ({
                  value,
                  label: text,
                  detail,
                }))}
                onChange={(value) => void setDefault(value)}
              />
            </Group>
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
                  value={PERMISSION_LABELS[plug.permission]}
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
          <PlugForm key={plug.id} plug={plug} {...common} changed={reload} />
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
}: {
  readonly plug?: PlugView;
  readonly list: PlugsList;
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
  readonly disabled: boolean;
  readonly saved: () => void;
  readonly changed?: () => void;
}) {
  const ids = { name: useId(), url: useId(), headers: useId() };
  const [name, setName] = useState(plug?.name ?? "");
  const [url, setUrl] = useState(plug?.url ?? "https://");
  const [auth, setAuth] = useState<"none" | "secret">(plug?.auth.kind ?? "none");
  const [secretId, setSecretId] = useState(plug?.auth.kind === "secret" ? plug.auth.secretId : "");
  const [headers, setHeaders] = useState(
    headersText(plug?.auth.kind === "secret" ? plug.auth.staticHeaders : undefined),
  );
  const [bots, setBots] = useState<readonly number[]>(plug?.bots ?? [1]);
  const [permission, setPermission] = useState<PlugPermission>(plug?.permission ?? "ask");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [tools, setTools] = useState<readonly PlugToolSummary[]>();
  const [refreshNote, setRefreshNote] = useState<string>();

  useEffect(() => {
    if (plug === undefined || plug.fetchedAt === undefined) return;
    const controller = new AbortController();
    void plugsApi.tools(plug.id, controller.signal).then(
      ({ tools: listed }) => {
        if (!controller.signal.aborted) setTools(listed);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [plug?.id, plug?.fetchedAt]);

  const offered = conversations.filter(
    ({ kind, archivedAt, id }) =>
      (kind === "main" || kind === "bot") && (archivedAt === undefined || bots.includes(id)),
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(undefined);
    const parsed = parseHeaders(headers);
    if (!parsed.ok) {
      setError(`"${parsed.line}" isn't a header: write Name: value`);
      return;
    }
    if (auth === "secret" && secretId === "") {
      setError("Choose the Vault secret MiPi signs in with");
      return;
    }
    const input = {
      name,
      url,
      auth:
        auth === "none"
          ? { kind: "none" as const }
          : {
              kind: "secret" as const,
              secretId,
              ...(Object.keys(parsed.headers).length === 0
                ? {}
                : { staticHeaders: parsed.headers }),
            },
      bots,
      permission,
    };
    setBusy(true);
    try {
      if (plug === undefined) await plugsApi.create(input);
      else await plugsApi.update(plug.id, input);
      saved();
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
    try {
      const result = await plugsApi.refresh(plug.id);
      setTools(result.tools);
      const parts = [
        `${result.tools.length} tool${result.tools.length === 1 ? "" : "s"}`,
        ...(result.added.length > 0 ? [`${result.added.length} new`] : []),
        ...(result.removed.length > 0 ? [`${result.removed.length} gone`] : []),
        ...(result.changed.length > 0 ? [`${result.changed.length} changed`] : []),
        ...(result.dropped > 0 ? [`${result.dropped} left out`] : []),
      ];
      setRefreshNote(`Refreshed: ${parts.join(", ")}.`);
      changed?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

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
        {error === undefined ? null : (
          <Notice tone="danger" role="alert">
            {error}
          </Notice>
        )}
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
            ]}
            onChange={(value) => setAuth(value === "secret" ? "secret" : "none")}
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

        <Group caption="Permission">
          <ChoiceRow
            title="Calls"
            value={permission}
            disabled={locked}
            detail={
              permission !== "ask" && list.defaultPermission === "ask"
                ? "Plug calls are set to always ask, so this asks too"
                : undefined
            }
            options={(Object.keys(PERMISSION_LABELS) as PlugPermission[])
              .filter((value) => value !== "allow-selected" || permission === "allow-selected")
              .map((value) => ({ value, label: PERMISSION_LABELS[value] }))}
            onChange={(value) => {
              if (value === "ask" || value === "allow-all" || value === "allow-selected")
                setPermission(value);
            }}
          />
        </Group>
        <Footnote>
          Even when allowed, a call asks you if the chat read outside content, didn't start with
          you, or holds private data from another site.
        </Footnote>
      </form>

      {plug === undefined ? null : (
        <>
          <Group caption="Tools" footnote={refreshNote}>
            {(tools ?? []).map((tool) => (
              <InfoRow key={tool.name} title={tool.name} detail={tool.description.slice(0, 160)} />
            ))}
            <ActionRow disabled={locked} onClick={() => void refresh()}>
              {plug.fetchedAt === undefined ? "Get tools" : "Refresh tools"}
            </ActionRow>
          </Group>
          <DeleteRow
            label="Remove plug"
            verb="Remove"
            name={plug.name}
            note="Its tools go with it. The Vault secret it used stays."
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
