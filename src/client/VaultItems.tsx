/**
 * The Vault's bot items as Settings → Vault lists them (MIPI-116, redrawn on MIPI-130): what a Login's or a Secret's
 * row says, its audit on a page of its own, and the lane key helper. Values are never shown back: a row shows only
 * metadata.
 */
import { useEffect, useRef, useState } from "react";
import type { AuditRow, BotSecretInfo, ConversationSummary } from "../protocol.ts";
import { toBase64, VAULT_KEY_BYTES } from "../lib/vault-key.ts";
import { toolName } from "./names.ts";
import { FieldRow, Footnote, Group, InfoRow, Pill } from "./settings-ui.tsx";
import { vaultApi } from "./vault-api.ts";
import { accessLabel, hostsText } from "./vault-forms.ts";

const AUDIT_PAGE_SIZE = 25;
const dateText = (at: number) => new Date(at).toLocaleString();
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Vault request failed.";

export type BotNames = {
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
};

export function botName(
  id: number,
  { conversations, label }: BotNames,
  showArchived = false,
): string {
  const bot = conversations.find((conversation) => conversation.id === id);
  if (bot === undefined) return `#${id}`;
  return label(bot) + (showArchived && bot.archivedAt !== undefined ? " (archived)" : "");
}

/** A login's second line: its username and site, leaving out the site when the name already says it. */
export function loginDetail(item: BotSecretInfo): string {
  const { policy } = item;
  if (policy.login === undefined) return "";
  return [
    policy.login.username,
    item.name.toLowerCase().includes((policy.hosts[0] ?? "").toLowerCase())
      ? undefined
      : policy.hosts[0],
  ]
    .filter((part) => part !== undefined)
    .join(" · ");
}

/** A secret's second line: who may use it, then where it goes or where its value comes from. */
export function secretDetail(item: BotSecretInfo, names: BotNames, providerLabel?: string): string {
  const { policy } = item;
  const bots =
    policy.bots.length === 0
      ? "No bots"
      : policy.bots.map((id) => botName(id, names, true)).join(", ");
  const where =
    item.provider === "mipi" ? hostsText(policy) : `from ${providerLabel ?? item.provider}`;
  return `${bots} · ${where}`;
}

/** A row's value: when MiPi asks. */
export const itemValue = (item: BotSecretInfo): string => accessLabel[item.policy.botAccess];

/** The Audit row's value. */
export const lastUsedText = (item: BotSecretInfo): string =>
  item.lastUsedAt === undefined ? "Never used" : `Last used ${dateText(item.lastUsedAt)}`;

/** Generated on demand in this tab and cleared when the panel is dismissed or unmounted. */
export function makeLaneKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(VAULT_KEY_BYTES));
  const key = toBase64(bytes);
  bytes.fill(0);
  return key;
}

export function LaneKey({ value, close }: { readonly value: string; readonly close: () => void }) {
  const [feedback, setFeedback] = useState<string>();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("Copied.");
    } catch {
      setFeedback("Select and copy the key manually.");
    }
  };
  return (
    <section className="vault-key" aria-label="Lane key">
      <Group caption="New lane key">
        <FieldRow label="Lane key">
          <input
            readOnly
            value={value}
            spellCheck={false}
            className="ui-mono"
            onFocus={(event) => event.currentTarget.select()}
          />
        </FieldRow>
        <InfoRow title={feedback ?? "Copy it now: it isn't shown again."}>
          <span className="ui-row-pills">
            <Pill onClick={copy}>Copy</Pill>
            <Pill onClick={close}>Dismiss key</Pill>
          </span>
        </InfoRow>
      </Group>
      <Footnote>
        On Cloudflare: in the MiPi GitHub repository, open <strong>Settings → Environments</strong>,
        choose the lane and add an environment secret named <code>MIPI_VAULT_KEY</code>. Running
        locally: put <code>MIPI_VAULT_KEY=</code> and the key in <code>.dev.vars</code>. Use a
        different key for each lane, and keep it: without it the saved logins and secrets can't be
        opened.
      </Footnote>
    </section>
  );
}

/** Every use of a Login or a Secret, newest first, a page at a time. */
export function SecretAudit({ id, names }: { readonly id: string; readonly names: BotNames }) {
  const [rows, setRows] = useState<readonly AuditRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [firstPage, setFirstPage] = useState(0);
  const auditRequest = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    auditRequest.current = controller;
    void vaultApi.audit(id, AUDIT_PAGE_SIZE, undefined, controller.signal).then(
      ({ rows }) => {
        if (controller.signal.aborted) return;
        setRows(rows);
        setMore(rows.length === AUDIT_PAGE_SIZE);
        setLoaded(true);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(errorText(failure));
      },
    );
    return () => controller.abort();
  }, [id, firstPage]);

  const loadMore = async () => {
    const before = rows.at(-1)?.id;
    const signal = auditRequest.current?.signal;
    if (busy || before === undefined || signal === undefined || signal.aborted) return;
    setBusy(true);
    setError(undefined);
    try {
      const page = await vaultApi.audit(id, AUDIT_PAGE_SIZE, before, signal);
      if (signal.aborted) return;
      setRows((current) => [...current, ...page.rows]);
      setMore(page.rows.length === AUDIT_PAGE_SIZE);
    } catch (failure) {
      if (!signal.aborted) setError(errorText(failure));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  return (
    <section className="vault-audit" aria-label="Secret audit">
      {!loaded && error === undefined ? <Footnote role="status">Loading audit…</Footnote> : null}
      {loaded && rows.length === 0 ? <Footnote>No audit entries.</Footnote> : null}
      {error === undefined ? null : (
        <Footnote tone="danger" role="alert">
          {error}
        </Footnote>
      )}
      {error === undefined || loaded ? null : (
        <Pill
          onClick={() => {
            setError(undefined);
            setFirstPage((attempt) => attempt + 1);
          }}
        >
          Retry audit
        </Pill>
      )}
      {rows.length === 0 ? null : (
        <Group label="Uses">
          {rows.map((row) => (
            <div key={row.id} className="ui-row ui-row--plain vault-audit-row">
              <span className="ui-row-text">
                <span className="ui-row-title">
                  {row.conversationId === null ? "Unknown bot" : botName(row.conversationId, names)}{" "}
                  · {toolName(row.tool)}
                </span>
                <small className="ui-row-detail ui-mono">
                  {row.method} {row.host}
                  {row.path}
                </small>
                {row.status === null && row.reason === null ? null : (
                  <small className="ui-row-detail">
                    {[row.status, row.reason].filter((part) => part !== null).join(" · ")}
                  </small>
                )}
              </span>
              <span className="vault-audit-when">
                <time>{dateText(row.at)}</time>
                <span className={`vault-badge vault-badge--${row.decision}`}>{row.decision}</span>
              </span>
            </div>
          ))}
        </Group>
      )}
      {more ? (
        <div className="ui-pill-row">
          <Pill disabled={busy} onClick={loadMore}>
            {busy ? "Loading…" : "Load older entries"}
          </Pill>
        </div>
      ) : null}
    </section>
  );
}
