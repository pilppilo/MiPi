import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import type {
  DailyCapsChange,
  Options,
  ProviderUsage,
  UsageCounters,
  UsageReadout,
} from "../protocol.ts";
import type { MutationResult } from "./session/session-client.ts";
import { localTime } from "./diagnostics.ts";
import { readable, toolName } from "./names.ts";
import { type CapKind, capSummary, DailyCapPage } from "./DailyCapPage.tsx";
import { keyedPage, Page, PageStack, usePages } from "./settings-nav.tsx";
import {
  Caption,
  Footnote,
  Group,
  InfoRow,
  Meter,
  NavRow,
  Notice,
  Pill,
  PILL_ICONS,
} from "./settings-ui.tsx";
import {
  formatCacheHit,
  formatCost,
  formatPercent,
  formatRowCost,
  formatTokens,
  groupByProvider,
  holdNotices,
  roundCapNotice,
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
  /** Saves the daily caps (MIPI-180). Absent from an agent without `usage.configure`: the caps are only shown. */
  readonly onSaveCaps?: (change: DailyCapsChange) => Promise<MutationResult>;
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
  return <UsagePages {...view} />;
}

/** The section, and a cap's edit page above it. */
function UsagePages({ onSaveCaps, ...view }: Omit<UsageSectionProps, "onLeave">) {
  const { pages, open, back } = usePages<CapKind>();
  const { usage, disabled } = view;
  // The page on top, and none once the section is gone: a save can end after its page was left, and must not take off
  // whatever is there by then (another cap's page, Usage itself, Settings).
  const top = useRef<number | undefined>(undefined);
  const topKey = pages.at(-1)?.key;
  useLayoutEffect(() => {
    top.current = topKey;
    return () => {
      top.current = undefined;
    };
  }, [topKey]);
  return (
    <PageStack>
      {[
        keyedPage(
          "usage",
          <SettingsUsageView
            {...view}
            {...(onSaveCaps === undefined ? {} : { onEditCap: open })}
          />,
        ),
        ...pages.map(({ key, page }) =>
          keyedPage(
            key,
            usage === undefined || onSaveCaps === undefined ? (
              <Page title="Daily cap" backLabel="Usage">
                <Footnote role="status">The caps can't be changed right now.</Footnote>
              </Page>
            ) : (
              <DailyCapPage
                kind={page}
                usage={usage}
                disabled={disabled}
                onSave={onSaveCaps}
                onDone={() => {
                  if (top.current === key) back({ discard: true });
                }}
              />
            ),
          ),
        ),
      ]}
    </PageStack>
  );
}

/** The section as its state draws it. No hooks: tests render it, and call its handlers, directly. */
export function SettingsUsageView({
  usage,
  loading,
  error,
  options,
  disabled,
  onRefresh,
  onEditCap,
}: Omit<UsageSectionProps, "onLeave" | "onSaveCaps"> & {
  /** Opens a cap's edit page. Absent: the caps are only shown. */
  readonly onEditCap?: (kind: CapKind) => void;
}) {
  return (
    <Page
      title="Usage"
      actions={
        <Pill icon={PILL_ICONS.refresh} disabled={disabled || loading} onClick={onRefresh}>
          {loading ? "Refreshing…" : "Refresh"}
        </Pill>
      }
    >
      <section aria-labelledby="usage-heading" aria-busy={loading} className="usage">
        <h3 id="usage-heading" className="visually-hidden">
          Usage
        </h3>
        <Footnote>
          What providers allow, and MiPi's own estimate of what it used. Estimates are at list
          prices, whatever the provider bills.
        </Footnote>
        {error === undefined ? null : (
          <Notice tone="danger" role="alert">
            Usage couldn't be read: {error}
          </Notice>
        )}
        {usage === undefined ? (
          error !== undefined && !loading ? null : (
            <div className="ui-group ui-group--plain settings-empty" role="status">
              {disabled ? "Usage loads once MiPi is connected." : "Loading usage…"}
            </div>
          )
        ) : (
          <>
            <Summary usage={usage} />
            <ProviderWindows providers={usage.providers} />
            <Today usage={usage} />
            {onEditCap === undefined ? null : <DailyCaps usage={usage} onEdit={onEditCap} />}
            <ModelUsage usage={usage} options={options} />
            <ToolUsage usage={usage} options={options} />
          </>
        )}
      </section>
    </Page>
  );
}

/** The one line that says whether MiPi is within today's cap. */
function Summary({ usage }: { readonly usage: UsageReadout }) {
  const runs = `${usage.runs.used} of ${usage.runs.cap} rounds of reminders and bot work used`;
  const text =
    usage.cap === undefined
      ? `No daily cap: ${formatCost(usage.spent)} so far today, with ${runs}.`
      : usage.spent >= usage.cap
        ? `Today's cap is reached: ${formatCost(usage.spent)} of ${formatCost(usage.cap)}, with ${runs}.`
        : `Under today's cap: ${formatCost(usage.spent)} of ${formatCost(usage.cap)}, with ${runs}.`;
  return <div className="ui-group ui-group--plain usage-summary">{text}</div>;
}

/** A caption naming what the figures cover, then the figures in a group. */
function UsageCard({
  id,
  title,
  scope,
  footnote,
  children,
}: {
  readonly id: string;
  readonly title: string;
  /** What the figures cover: when, and whose. */
  readonly scope: string;
  readonly footnote?: string;
  readonly children: ReactNode;
}) {
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="ui-caption">
        {title} · {scope}
      </h3>
      <div className="ui-group">{children}</div>
      {footnote === undefined ? null : <Footnote>{footnote}</Footnote>}
    </section>
  );
}

function ProviderWindows({ providers }: { readonly providers: readonly ProviderUsage[] }) {
  return (
    <section aria-labelledby="usage-providers-heading">
      <h3 id="usage-providers-heading" className="visually-hidden">
        Provider allowances · Live provider windows
      </h3>
      {providers.length === 0 ? (
        <Footnote>No provider in use reports its allowance.</Footnote>
      ) : (
        providers.map((provider) => (
          <div key={provider.provider} className="usage-provider">
            <Caption>{provider.label}</Caption>
            <ProviderFigures provider={provider} />
          </div>
        ))
      )}
    </section>
  );
}

function ProviderFigures({ provider }: { readonly provider: ProviderUsage }) {
  switch (provider.status) {
    case "unavailable":
      return (
        <div className="ui-group ui-group--plain ui-muted">Unavailable: {provider.reason}</div>
      );
    case "ok":
      return provider.windows.length === 0 ? (
        <div className="ui-group ui-group--plain ui-muted">No windows reported.</div>
      ) : (
        provider.windows.map(({ name, percent, limited, resetsAt }) => (
          <div
            key={name}
            className={`ui-group ui-group--plain usage-window${limited ? " usage-window--limited" : ""}`}
          >
            <div className="usage-window-head">
              <span>{readable(name)}</span>
              <span>
                {formatPercent(percent)} used{limited ? " · limit reached" : ""}
              </span>
            </div>
            <Meter label={`${provider.label} ${name}`} percent={percent} />
            <div className="usage-resets">Resets {localTime(resetsAt)}</div>
          </div>
        ))
      );
    default: {
      const _: never = provider;
      return null;
    }
  }
}

function Today({ usage }: { readonly usage: UsageReadout }) {
  const rounds = roundCapNotice(usage.runs);
  const holds = [...holdNotices(usage, "usage"), ...(rounds === undefined ? [] : [rounds])];
  return (
    <Group
      caption={`Today (${usage.day}, Chicago)`}
      footnote="Spend is a list-price estimate. Each model step of a reminder, or of work one bot hands another, counts as one round; your own chat never counts."
      className="usage-today"
    >
      <InfoRow
        title="Spend"
        value={
          usage.cap === undefined
            ? `${formatCost(usage.spent)} · no daily cap`
            : `${formatCost(usage.spent)} of ${formatCost(usage.cap)} daily cap`
        }
      />
      <InfoRow
        title="Reminders &amp; bot work"
        value={`${usage.runs.used} of ${usage.runs.cap} rounds`}
      />
      {holds.length === 0 ? (
        <InfoRow title="On hold" value="Nothing on hold" />
      ) : (
        holds.map(({ key, text }, index) => (
          <InfoRow
            key={key}
            title={index === 0 ? "On hold" : ""}
            detail={text}
            detailTone="waiting"
          />
        ))
      )}
    </Group>
  );
}

/** The daily caps, each opening its own edit page (MIPI-180). */
function DailyCaps({
  usage,
  onEdit,
}: {
  readonly usage: UsageReadout;
  readonly onEdit: (kind: CapKind) => void;
}) {
  return (
    <Group
      caption="Daily caps"
      footnote="They hold work you didn't ask for at that moment. Your own messages always go through."
    >
      <NavRow
        title="Daily round cap"
        value={capSummary("rounds", usage)}
        onClick={() => onEdit("rounds")}
      />
      <NavRow
        title="Daily spend cap"
        value={capSummary("spend", usage)}
        onClick={() => onEdit("spend")}
      />
    </Group>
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
  readonly row: UsageCounters & { readonly unpriced?: true };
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
      <td>{formatRowCost(row)}</td>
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
  const unpriced = usage.models.some((row) => row.unpriced === true);
  return (
    <UsageCard
      id="usage-models-heading"
      title="Model usage"
      scope="All-time · this lane"
      {...(unpriced
        ? {
            footnote:
              "The daily spend cap doesn't count a model marked \"No price\". Set its price in Settings → Models & Providers, under the model's Fine-tune.",
          }
        : {})}
    >
      {usage.models.length === 0 ? (
        <div className="ui-row ui-row--plain">
          <span className="ui-row-title ui-muted">No model usage recorded yet.</span>
        </div>
      ) : (
        // Scrolls on its own on a narrow screen, as the Diagnostics table does.
        <div
          className="usage-table-scroll"
          tabIndex={0}
          role="region"
          aria-labelledby="usage-models-heading"
        >
          <table className="ui-table usage-table">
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
                  <td>{formatRowCost(group)}</td>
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
        <table className="ui-table usage-table">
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
