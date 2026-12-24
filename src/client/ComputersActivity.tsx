/**
 * Settings → Computers → Activity (MIPI-153 Milestone 5): what was turned on, paired, allowed and run on the owner's
 * PCs, newest first, a page at a time; for every PC, or for one. A removed PC keeps the name it had in its rows.
 */
import { useEffect, useRef, useState } from "react";
import { type ActivityRow, computersApi, type ComputerView, shortId } from "./computers-api.ts";
import { Page } from "./settings-nav.tsx";
import { Footnote, Group, Pill } from "./settings-ui.tsx";

const PAGE_SIZE = 25;

/** What a row is about. One a newer agent wrote shows its own word. */
const KINDS: Readonly<Record<string, string>> = {
  switch: "Computers switch",
  pair: "Pairing",
  revoke: "Revoked",
  remove: "Removed",
  roots: "Folders",
  grant: "Permission",
  end_access: "Permission ended",
  tool: "Tool call",
};

/** How it ended, and the badge it gets. A call says `aborted` from its start, so one still running does too. */
const OUTCOMES: Readonly<Record<string, readonly [label: string, badge: string]>> = {
  ok: ["done", "allowed"],
  approved: ["approved", "approved"],
  denied: ["denied", "denied"],
  refused: ["refused", "refused"],
  error: ["failed", "refused"],
  aborted: ["not finished", "stopped"],
};

const NOTE =
  "The newest 500 events on all computers together. A command shows shortened, so a password typed into one can be read here and in backups. File contents and what a command printed are never kept.";

const readPage = (computer: string | undefined, before: number | undefined, signal: AbortSignal) =>
  computersApi.activity(
    {
      limit: PAGE_SIZE,
      ...(computer === undefined ? {} : { computer }),
      ...(before === undefined ? {} : { before }),
    },
    signal,
  );

const dateText = (at: string): string =>
  new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : "The activity couldn't be loaded.";

/** The names more than one PC has, in the list now or in the rows, in lower case. */
export function sharedNames(
  computers: readonly Pick<ComputerView, "id" | "name">[],
  rows: readonly ActivityRow[],
): ReadonlySet<string> {
  const ids = new Map<string, Set<string>>();
  const add = (id: string, name: string) => {
    const key = name.toLowerCase();
    ids.set(key, (ids.get(key) ?? new Set()).add(id));
  };
  for (const { id, name } of computers) add(id, name);
  for (const { computer, computerName } of rows) {
    if (computer !== null && computerName !== null) add(computer, computerName);
  }
  return new Set([...ids].filter(([, same]) => same.size > 1).map(([name]) => name));
}

export function ComputersActivity({
  computer,
  computers,
  chatName,
}: {
  /** Only this PC's; without it, every PC's. */
  readonly computer: { readonly id: string; readonly name: string } | undefined;
  readonly computers: readonly ComputerView[];
  readonly chatName: (conversationId: number) => string;
}) {
  const [rows, setRows] = useState<readonly ActivityRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const loading = useRef<AbortController | undefined>(undefined);
  const id = computer?.id;

  useEffect(() => {
    const controller = new AbortController();
    loading.current = controller;
    void readPage(id, undefined, controller.signal).then(
      (page) => {
        if (controller.signal.aborted) return;
        setRows(page.rows);
        setMore(page.hasMore);
        setLoaded(true);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(errorText(failure));
      },
    );
    return () => controller.abort();
  }, [id, attempt]);

  const loadOlder = async () => {
    const before = rows.at(-1)?.id;
    const signal = loading.current?.signal;
    if (busy || before === undefined || signal === undefined || signal.aborted) return;
    setBusy(true);
    setError(undefined);
    try {
      const page = await readPage(id, before, signal);
      if (signal.aborted) return;
      setRows((current) => [...current, ...page.rows]);
      setMore(page.hasMore);
    } catch (failure) {
      if (!signal.aborted) setError(errorText(failure));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const shared = sharedNames(computers, rows);
  const pcName = ({ computer: pc, computerName: name }: ActivityRow): string | undefined => {
    if (pc === null) return undefined;
    if (name === null) return shortId(pc);
    return shared.has(name.toLowerCase()) ? `${name} (${shortId(pc)})` : name;
  };

  return (
    <Page
      title={computer === undefined ? "Activity" : `Activity on ${computer.name}`}
      backLabel="Computers"
    >
      {!loaded && error === undefined ? <Footnote role="status">Loading activity…</Footnote> : null}
      {loaded && rows.length === 0 ? <Footnote>Nothing has happened yet.</Footnote> : null}
      {rows.length === 0 ? null : (
        <Group label="Activity" footnote={NOTE}>
          {rows.map((row) => {
            const [outcome, badge] = OUTCOMES[row.outcome] ?? [row.outcome, "stopped"];
            const where = [
              pcName(row),
              row.conversationId === null ? undefined : chatName(row.conversationId),
            ].filter((part) => part !== undefined);
            return (
              <div key={row.id} className="ui-row ui-row--plain computers-activity-row">
                <span className="ui-row-text">
                  <span className="computers-activity-head">
                    <span className="ui-row-title">{KINDS[row.kind] ?? row.kind}</span>
                    <span className={`vault-badge vault-badge--${badge}`}>{outcome}</span>
                  </span>
                  <small className="ui-row-detail ui-mono computers-activity-summary">
                    {row.summary}
                  </small>
                  <small className="ui-row-detail computers-activity-where">
                    {where.map((part) => `${part} · `).join("")}
                    <time dateTime={row.at}>{dateText(row.at)}</time>
                  </small>
                </span>
              </div>
            );
          })}
        </Group>
      )}
      {error === undefined ? null : (
        <Footnote tone="danger" role="alert">
          {error}
        </Footnote>
      )}
      {error === undefined || loaded ? null : (
        <div className="ui-pill-row">
          <Pill
            onClick={() => {
              setError(undefined);
              setAttempt((current) => current + 1);
            }}
          >
            Try again
          </Pill>
        </div>
      )}
      {more ? (
        <div className="ui-pill-row">
          <Pill disabled={busy} onClick={() => void loadOlder()}>
            {busy ? "Loading…" : "Load older"}
          </Pill>
        </div>
      ) : null}
    </Page>
  );
}
