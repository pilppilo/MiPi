/**
 * Settings → Plugs (MIPI-139, slice 1): the remote services (MCP servers) MiPi's bots may call. A plug is an HTTPS
 * address, how MiPi signs in (nothing, or a Vault secret sent in its header), and the bots that may use it. Shown only
 * while the agent advertises the `plugs` capability. A secret's value never comes here: a plug names its secret.
 *
 * Each tool is Allow, Ask first or Block, as with MCP connectors in Claude. Signing in with OAuth (slice 2) and a review
 * of changed tools before they are kept (slice 3) come later.
 */
import { type FormEvent, useEffect, useId, useState } from "react";
import { type ConversationSummary, ROOT_CONVERSATION_ID } from "../protocol.ts";
import type {
  PlugPermission,
  PlugsList,
  PlugToolSummary,
  PlugView,
  ToolPermission,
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

const TOOL_CHOICES: readonly { value: ToolPermission; label: string; detail: string }[] = [
  { value: "allow", label: "Allow", detail: "Runs without asking" },
  { value: "ask", label: "Ask first", detail: "Waits for your approval" },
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
                  value={plug.permission === "allow" ? "Allowed" : undefined}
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
  const [bots, setBots] = useState<readonly number[]>(plug?.bots ?? [ROOT_CONVERSATION_ID]);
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
    try {
      const result = await plugsApi.refresh(plug.id);
      setTools(result.tools);
      const parts = [
        `${result.tools.length} tool${result.tools.length === 1 ? "" : "s"}`,
        ...(result.added.length > 0 ? [`${result.added.length} new`] : []),
        ...(result.removed.length > 0 ? [`${result.removed.length} gone`] : []),
        ...(result.changed.length > 0 ? [`${result.changed.length} changed`] : []),
        ...(result.dropped > 0 ? [`${result.dropped} left out`] : []),
        ...(result.more ? ["the service listed more than MiPi reads"] : []),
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
            }}
          />
        </Group>
        <Footnote>
          For tools without a setting of their own, including any the service adds later. Even an
          allowed tool asks you while the chat holds private data from another site.
        </Footnote>
      </form>

      {plug === undefined ? null : (
        <>
          <Group caption="Tools" footnote={refreshNote}>
            {(tools ?? []).map((tool) => (
              <ChoiceRow
                key={tool.name}
                title={tool.name}
                detail={tool.description.slice(0, 160)}
                value={toolSetting(shown, tool.name)}
                disabled={locked}
                options={TOOL_CHOICES.map(({ value, label: text, detail }) => ({
                  value,
                  label: text,
                  detail,
                }))}
                onChange={(value) => void setTool(tool.name, value)}
              />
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
