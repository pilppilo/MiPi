/**
 * The Vault's bot items as Settings → Vault lists them (MIPI-116): a card for each Login or Secret with its audit, and
 * the lane key helper. Values are never shown back: a card shows only metadata.
 */
import { useEffect, useRef, useState } from "react";
import type { AuditRow, BotSecretInfo, ConversationSummary } from "../protocol.ts";
import { toBase64, VAULT_KEY_BYTES } from "../lib/vault-key.ts";
import { toolName } from "./names.ts";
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

function botName(id: number, { conversations, label }: BotNames, showArchived = false): string {
  const bot = conversations.find((conversation) => conversation.id === id);
  if (bot === undefined) return `#${id}`;
  return label(bot) + (showArchived && bot.archivedAt !== undefined ? " (archived)" : "");
}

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
    <section className="vault-card vault-key" aria-label="Lane key">
      <h3>New lane key</h3>
      <p>
        On Cloudflare: in the MiPi GitHub repository, open <strong>Settings → Environments</strong>,
        choose the lane and add an environment secret named <code>MIPI_VAULT_KEY</code>. Running
        locally: put <code>MIPI_VAULT_KEY=</code> and the key in <code>.dev.vars</code>. Use a
        different key for each lane, and keep it: without it the saved logins and secrets can't be
        opened.
      </p>
      <label>
        Lane key
        <input
          readOnly
          value={value}
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
        />
      </label>
      <div className="vault-actions">
        <button className="pill-button" type="button" onClick={copy}>
          Copy
        </button>
        <button className="pill-button" type="button" onClick={close}>
          Dismiss key
        </button>
        {feedback === undefined ? null : <span role="status">{feedback}</span>}
      </div>
    </section>
  );
}

function SecretAudit({ id, names }: { readonly id: string; readonly names: BotNames }) {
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
      {!loaded && error === undefined ? <p role="status">Loading audit…</p> : null}
      {loaded && rows.length === 0 ? <p className="vault-muted">No audit entries.</p> : null}
      {error === undefined ? null : (
        <p className="vault-error" role="alert">
          {error}
        </p>
      )}
      {error === undefined || loaded ? null : (
        <button
          type="button"
          className="pill-button"
          onClick={() => {
            setError(undefined);
            setFirstPage((attempt) => attempt + 1);
          }}
        >
          Retry audit
        </button>
      )}
      {rows.length === 0 ? null : (
        <ol className="vault-audit-rows">
          {rows.map((row) => (
            <li key={row.id}>
              <div className="vault-audit-heading">
                <time>{dateText(row.at)}</time>
                <span className={`vault-badge vault-badge--${row.decision}`}>{row.decision}</span>
              </div>
              <p>
                {row.conversationId === null ? "Unknown bot" : botName(row.conversationId, names)} ·{" "}
                {toolName(row.tool)}
              </p>
              <p className="vault-audit-target">
                {row.method} {row.host}
                {row.path}
              </p>
              {row.status === null && row.reason === null ? null : (
                <p>{[row.status, row.reason].filter((part) => part !== null).join(" · ")}</p>
              )}
            </li>
          ))}
        </ol>
      )}
      {more ? (
        <button type="button" className="pill-button" disabled={busy} onClick={loadMore}>
          {busy ? "Loading…" : "Load older entries"}
        </button>
      ) : null}
    </section>
  );
}

export function VaultItemCard({
  item,
  names,
  providerLabel,
  edit,
  remove,
}: {
  readonly item: BotSecretInfo;
  readonly names: BotNames;
  /** The provider's name, when the value comes from one. */
  readonly providerLabel?: string;
  readonly edit: () => void;
  readonly remove: () => Promise<void>;
}) {
  const [audit, setAudit] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { policy } = item;
  const deleteSecret = async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await remove();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  // A login's username and site, leaving out the site when the name already says it.
  const subtitle =
    policy.login === undefined
      ? ""
      : [
          policy.login.username,
          item.name.toLowerCase().includes((policy.hosts[0] ?? "").toLowerCase())
            ? undefined
            : policy.hosts[0],
        ]
          .filter((part) => part !== undefined)
          .join(" · ");
  return (
    <article className="vault-card vault-item" aria-label={item.name}>
      <header className="vault-item-heading">
        <div>
          <h3>{item.name}</h3>
          {subtitle === "" ? null : <p className="vault-muted">{subtitle}</p>}
        </div>
        <span className={`vault-badge vault-badge--${policy.botAccess}`}>
          {accessLabel[policy.botAccess]}
        </span>
      </header>
      {item.hint === undefined ? null : <p>{item.hint}</p>}
      <dl>
        {policy.login === undefined ? (
          <>
            <dt>Sites</dt>
            <dd>{hostsText(policy)}</dd>
          </>
        ) : null}
        {item.provider === "mipi" ? null : (
          <>
            <dt>Comes from</dt>
            <dd>{providerLabel ?? item.provider}</dd>
          </>
        )}
        <dt>Bots</dt>
        <dd>
          {policy.bots.length === 0
            ? "None"
            : policy.bots.map((id) => botName(id, names, true)).join(", ")}
        </dd>
        <dt>Expires</dt>
        <dd>{policy.expiresAt === undefined ? "No expiry" : dateText(policy.expiresAt)}</dd>
        <dt>Last used</dt>
        <dd>{item.lastUsedAt === undefined ? "Never used" : dateText(item.lastUsedAt)}</dd>
      </dl>
      <div className="vault-actions">
        <button type="button" className="pill-button" disabled={busy} onClick={edit}>
          Edit
        </button>
        <button
          type="button"
          className="pill-button"
          aria-expanded={audit}
          onClick={() => setAudit(!audit)}
        >
          {audit ? "Hide audit" : "View audit"}
        </button>
        {confirm ? null : (
          <button type="button" className="pill-button" onClick={() => setConfirm(true)}>
            Delete
          </button>
        )}
      </div>
      {confirm ? (
        <div className="vault-delete" role="group" aria-label="Confirm deletion">
          <p>Delete {item.name}? The audit stays.</p>
          <div className="vault-actions">
            <button
              type="button"
              className="pill-button vault-danger"
              disabled={busy}
              onClick={deleteSecret}
            >
              {busy ? "Deleting…" : "Delete"}
            </button>
            <button
              type="button"
              className="pill-button"
              disabled={busy}
              onClick={() => {
                setConfirm(false);
                setError(undefined);
              }}
            >
              Cancel
            </button>
          </div>
          {error === undefined ? null : (
            <p className="vault-error" role="alert">
              {error}
            </p>
          )}
        </div>
      ) : null}
      {audit ? <SecretAudit id={item.id} names={names} /> : null}
    </article>
  );
}
