import { type ReactNode, useEffect } from "react";
import type { Options, ProviderUsage, UsageCounters, UsageReadout } from "../protocol.ts";
import { localTime } from "./diagnostics.ts";
import { readable, toolName } from "./names.ts";
import {
  formatCacheHit,
  formatCost,
  formatPercent,
  formatTokens,
  groupByProvider,
  holdNotices,
} from "./usage.ts";

/** What the Usage section needs from the session (`usePiSession`), when the agent has `usage`. */
export interface UsageProps {
  /** The last readout; undefined until the first one arrives. */
  readonly usage: UsageReadout | undefined;
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly options: Options | undefined;
  readonly onRefresh: () => void;
  /** The section closed: a read not sent yet isn't wanted any more. */
  readonly onLeave: () => void;
}

type UsageSectionProps = UsageProps & { readonly disabled: boolean };

/**
 * Settings → Usage (MIPI-82). The usage is read when the section mounts, when the connection comes back while it is
 * open, and on Refresh; never otherwise, since a read can ask providers over HTTP.
 */
export function SettingsUsageSection({ onLeave, ...view }: UsageSectionProps) {
  const { disabled, onRefresh } = view;
  useEffect(() => {
    if (!disabled) onRefresh();
    return () => onLeave();
    // Only the connection: the callbacks are stable (`usePiSession`), and a read per render would flood.
  }, [disabled]);
  return <SettingsUsageView {...view} />;
}

/** The section as its state draws it. No hooks: tests render it, and call its handlers, directly. */
export function SettingsUsageView({
  usage,
  loading,
  error,
  options,
  disabled,
  onRefresh,
}: Omit<UsageSectionProps, "onLeave">) {
  return (
    <section aria-labelledby="usage-heading" aria-busy={loading} className="settings-section">
      <header className="usage-head">
        <div className="settings-section-head">
          <h3 id="usage-heading">Usage</h3>
          <p className="settings-note">
            What providers allow, and MiPi's own estimate of what it used. Estimates are at list
            prices, whatever the provider bills.
          </p>
        </div>
        <button type="button" disabled={disabled || loading} onClick={onRefresh}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </header>
      {error === undefined ? null : (
        <p className="usage-error" role="alert">
          Usage couldn't be read: {error}
        </p>
      )}
      {usage === undefined ? (
        error !== undefined && !loading ? null : (
          <p className="settings-card settings-empty" role="status">
            {disabled ? "Usage loads once MiPi is connected." : "Loading usage…"}
          </p>
        )
      ) : (
        <>
          <ProviderWindows providers={usage.providers} />
          <Today usage={usage} />
          <ModelUsage usage={usage} options={options} />
          <ToolUsage usage={usage} options={options} />
        </>
      )}
    </section>
  );
}

function UsageCard({
  id,
  title,
  scope,
  children,
}: {
  readonly id: string;
  readonly title: string;
  /** What the figures cover: when, and whose. */
  readonly scope: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="settings-card usage-card" aria-labelledby={id}>
      <header className="usage-card-head">
        <h4 id={id}>{title}</h4>
        <span className="usage-quiet">{scope}</span>
      </header>
      {children}
    </section>
  );
}

function ProviderWindows({ providers }: { readonly providers: readonly ProviderUsage[] }) {
  return (
    <UsageCard
      id="usage-providers-heading"
      title="Provider allowances"
      scope="Live provider windows"
    >
      {providers.length === 0 ? (
        <p className="usage-quiet">No provider in use reports its allowance.</p>
      ) : (
        providers.map((provider) => (
          <div key={provider.provider} className="usage-provider">
            <h5>{provider.label}</h5>
            <ProviderFigures provider={provider} />
          </div>
        ))
      )}
    </UsageCard>
  );
}

function ProviderFigures({ provider }: { readonly provider: ProviderUsage }) {
  switch (provider.status) {
    case "unavailable":
      return <p className="usage-quiet">Unavailable: {provider.reason}</p>;
    case "ok":
      return provider.windows.length === 0 ? (
        <p className="usage-quiet">No windows reported.</p>
      ) : (
        provider.windows.map(({ name, percent, limited, resetsAt }) => {
          const filled = Math.min(100, Math.max(0, percent));
          return (
            <div key={name} className={`usage-window${limited ? " usage-window--limited" : ""}`}>
              <span>{readable(name)}</span>
              <span>
                {formatPercent(percent)} used{limited ? " · limit reached" : ""}
              </span>
              <div
                className="usage-meter"
                role="meter"
                aria-label={`${provider.label} ${name}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(filled)}
              >
                <span style={{ inlineSize: `${filled}%` }} />
              </div>
              <p className="usage-quiet">Resets {localTime(resetsAt)}</p>
            </div>
          );
        })
      );
    default: {
      const _: never = provider;
      return null;
    }
  }
}

function Today({ usage }: { readonly usage: UsageReadout }) {
  const holds = holdNotices(usage);
  return (
    <UsageCard
      id="usage-today-heading"
      title={`Today (${usage.day}, Chicago)`}
      scope="list-price estimate"
    >
      <dl className="usage-today">
        <dt>Spend</dt>
        <dd>
          {usage.cap === undefined
            ? `${formatCost(usage.spent)} · no daily cap`
            : `${formatCost(usage.spent)} of ${formatCost(usage.cap)} daily cap`}
        </dd>
        <dt>Scheduled runs</dt>
        <dd>
          {usage.runs.used} of {usage.runs.cap} rounds
        </dd>
        <dt>Status</dt>
        <dd>
          {holds.length === 0
            ? "Nothing on hold"
            : holds.map(({ key, text }) => <p key={key}>{text}</p>)}
        </dd>
      </dl>
    </UsageCard>
  );
}

/** A usage table's columns after its name; Reasoning only when some row reports it. */
function CounterHeads({ reasoning }: { readonly reasoning: boolean }) {
  return (
    <>
      <th scope="col">Input</th>
      <th scope="col">Output</th>
      {reasoning ? <th scope="col">Reasoning</th> : null}
      <th scope="col" title="How much of the prompt came from the provider's cache">
        Cache hit
      </th>
      <th scope="col">Total tokens</th>
      <th scope="col">Est. cost</th>
    </>
  );
}

function CounterCells({
  row,
  reasoning,
}: {
  readonly row: UsageCounters;
  readonly reasoning: boolean;
}) {
  return (
    <>
      <td>{formatTokens(row.input)}</td>
      <td>{formatTokens(row.output)}</td>
      {reasoning ? (
        <td>{row.reasoning === undefined ? "—" : formatTokens(row.reasoning)}</td>
      ) : null}
      <td>{formatCacheHit(row)}</td>
      <td>{formatTokens(row.totalTokens)}</td>
      <td>{formatCost(row.cost)}</td>
    </>
  );
}

const reportsReasoning = (rows: readonly UsageCounters[]): boolean =>
  rows.some(({ reasoning }) => reasoning !== undefined);

interface TableProps {
  readonly usage: UsageReadout;
  readonly options: Options | undefined;
}

function ModelUsage({ usage, options }: TableProps) {
  const reasoning = reportsReasoning(usage.models);
  return (
    <UsageCard id="usage-models-heading" title="Model usage" scope="All-time · this lane">
      {usage.models.length === 0 ? (
        <p className="usage-quiet">No model usage recorded yet.</p>
      ) : (
        // Scrolls on its own on a narrow screen, as the Diagnostics table does.
        <div
          className="usage-table-scroll"
          tabIndex={0}
          role="region"
          aria-labelledby="usage-models-heading"
        >
          <table className="usage-table">
            <thead>
              <tr>
                <th scope="col">Model</th>
                <CounterHeads reasoning={reasoning} />
              </tr>
            </thead>
            {groupByProvider(usage.models, options, usage.providers).map((group) => (
              <tbody key={group.provider}>
                <tr className="usage-group">
                  <th
                    scope="rowgroup"
                    colSpan={reasoning ? 5 : 4}
                    title={group.provider === "" ? undefined : group.provider}
                  >
                    {group.label}
                  </th>
                  <td>{formatTokens(group.totalTokens)}</td>
                  <td>{formatCost(group.cost)}</td>
                </tr>
                {group.rows.map((row) => (
                  <tr key={row.modelId}>
                    <th scope="row" className="usage-name">
                      {row.modelId}
                    </th>
                    <CounterCells row={row} reasoning={reasoning} />
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </UsageCard>
  );
}

function ToolUsage({ usage, options }: TableProps) {
  const tools = usage.tools ?? [];
  if (tools.length === 0) return null;
  const reasoning = reportsReasoning(tools);
  return (
    <UsageCard id="usage-tools-heading" title="Tool usage" scope="All-time · this lane">
      <div
        className="usage-table-scroll"
        tabIndex={0}
        role="region"
        aria-labelledby="usage-tools-heading"
      >
        <table className="usage-table">
          <thead>
            <tr>
              <th scope="col">Tool</th>
              <CounterHeads reasoning={reasoning} />
            </tr>
          </thead>
          <tbody>
            {tools.map((row) => (
              <tr key={row.tool}>
                <th scope="row" className="usage-name" title={row.tool}>
                  {toolName(row.tool, options)}
                </th>
                <CounterCells row={row} reasoning={reasoning} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </UsageCard>
  );
}
