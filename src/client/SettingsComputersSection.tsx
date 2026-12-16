/**
 * Settings → Computers (MIPI-153 Milestone 3a): the owner's own PCs. The master switch turns computers on or pauses
 * them (off keeps the pairings); each bot's switch lets it use them (off for every bot, MiPi included; a cobot follows
 * its bot); and each PC is paired, given its project folders, checked, revoked or removed here. Over `/api/computers`,
 * except the bots' switches, which are core's `conversation.configure` (`toolGroups`).
 */
import { useEffect, useEffectEvent, useId, useState } from "react";
import type { ConversationSummary } from "../protocol.ts";
import type { ConversationChange, MutationResult } from "./session/session-client.ts";
import {
  type ComputersList,
  computersApi,
  ComputersRequestError,
  type ComputerView,
  type DevicePairing,
  installCommands,
  type PairingCode,
} from "./computers-api.ts";
import {
  DeleteRow,
  FieldRow,
  Group,
  InfoRow,
  Notice,
  Pill,
  PILL_ICONS,
  SwitchRow,
} from "./settings-ui.tsx";
import { Page } from "./settings-nav.tsx";

/** The tool group the bots' switches turn on (`src/extensions/profiles.ts`). */
export const COMPUTERS_TOOL_GROUP = "computers";

/** What the bots' switches need from the session: present only with `bot.toolGroups`. */
export interface ComputersToolGroups {
  readonly configure: (
    conversationId: number,
    change: ConversationChange,
  ) => Promise<MutationResult>;
}

/** MiPi and the live purpose bots that may turn computers on: not on "Just chat" (`empty`), which offers no tools. */
export function computerBots(
  conversations: readonly ConversationSummary[],
): readonly ConversationSummary[] {
  return conversations
    .filter(
      ({ kind, archivedAt, owner, profile }) =>
        (kind === "main" || kind === "bot") &&
        archivedAt === undefined &&
        owner === undefined &&
        profile !== "empty",
    )
    .sort((left, right) =>
      left.kind === right.kind ? left.id - right.id : left.kind === "main" ? -1 : 1,
    );
}

const when = (iso: string | undefined): string =>
  iso === undefined
    ? ""
    : new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * How its idle pings were answered while online: Cloudflare's last auto-answer, and the pings that woke MiPi instead
 * (more than none means pi-env's ping no longer matches, so every ping wakes MiPi: check the pinned version).
 */
function idle(computer: ComputerView): string | undefined {
  if (!computer.online) return undefined;
  const pings = computer.fallbackPings ?? 0;
  const last =
    computer.lastAutoPongAt === undefined || computer.lastAutoPongAt === null
      ? "No idle ping answered yet"
      : `Idle ping answered ${when(computer.lastAutoPongAt)}`;
  return pings === 0 ? last : `${last}; ${pings} ping${pings === 1 ? "" : "s"} woke MiPi`;
}

function status(computer: ComputerView, enabled: boolean): string {
  if (!computer.paired) return "Revoked: pair it again";
  if (!enabled) return "Paused";
  return computer.online ? `Online since ${when(computer.connectedAt)}` : "Offline";
}

export function SettingsComputersSection({
  disabled,
  conversations,
  label,
  toolGroups,
  initialCode = "",
}: {
  readonly disabled: boolean;
  readonly conversations: readonly ConversationSummary[];
  readonly label: (conversation: ConversationSummary) => string;
  readonly toolGroups: ComputersToolGroups | undefined;
  readonly initialCode?: string;
}) {
  const [view, setView] = useState<ComputersList | undefined>();
  const [failure, setFailure] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | undefined>();
  const [pairing, setPairing] = useState<
    { readonly code: PairingCode; readonly name?: string } | undefined
  >();
  const [checked, setChecked] = useState<Record<string, string>>({});

  const load = async (signal?: AbortSignal): Promise<void> => {
    const loaded = await computersApi.list(signal);
    if (signal?.aborted === true) return;
    setView(loaded);
  };
  const firstLoad = useEffectEvent((signal: AbortSignal) => load(signal));

  useEffect(() => {
    const controller = new AbortController();
    firstLoad(controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setFailure(error instanceof Error ? error.message : String(error));
      }
    });
    return () => controller.abort();
  }, []);

  const act = async (what: string, work: () => Promise<void>): Promise<void> => {
    setBusy(what);
    setFailure(undefined);
    try {
      await work();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(undefined);
    }
  };

  const refresh = (
    <Pill
      icon={PILL_ICONS.refresh}
      disabled={disabled || busy !== undefined}
      onClick={() => void act("refresh", () => load())}
    >
      {busy === "refresh" ? "Refreshing…" : "Refresh"}
    </Pill>
  );

  if (view === undefined) {
    return (
      <Page title="Computers" actions={refresh}>
        {failure === undefined ? (
          <div className="ui-group ui-group--plain settings-empty" role="status">
            Loading your computers…
          </div>
        ) : (
          <Notice tone="danger" role="alert">
            {failure}
          </Notice>
        )}
      </Page>
    );
  }

  const locked = disabled || busy !== undefined;
  const bots = computerBots(conversations);

  const pairAgain = (computer: ComputerView) => {
    void act("pair", async () => {
      const code = await computersApi.pair({ computer: computer.id });
      setPairing({ code, name: computer.name });
    });
  };

  const switchBot = (bot: ConversationSummary, on: boolean) => {
    if (toolGroups === undefined) return;
    void act(`bot:${bot.id}`, async () => {
      const result = await toolGroups.configure(bot.id, {
        toolGroups: { [COMPUTERS_TOOL_GROUP]: on },
      });
      if (!result.ok) throw new Error(result.message);
    });
  };

  return (
    <Page title="Computers" actions={refresh}>
      {failure === undefined ? null : (
        <Notice tone="danger" role="alert">
          {failure}
        </Notice>
      )}
      <Group
        caption="Computers"
        footnote={
          view.enabled
            ? "Your paired PCs connect to MiPi. Turning this off pauses them at once; they stay paired and reconnect when you turn it back on."
            : "Off: no PC can connect, and no bot can use one. Your pairings stay."
        }
      >
        <SwitchRow
          title="Computers"
          checked={view.enabled}
          disabled={locked}
          onChange={(enabled) =>
            void act("switch", async () => setView(await computersApi.setEnabled(enabled)))
          }
        />
      </Group>

      {toolGroups === undefined ? null : (
        <Group
          caption="Bots that may use them"
          footnote="Off for every bot until you turn it on. A bot's cobots follow it. Writing and running commands will still ask you first, each time for 15 minutes or an hour."
        >
          {bots.length === 0 ? (
            <InfoRow title="No bots yet" />
          ) : (
            bots.map((bot) => (
              <SwitchRow
                key={bot.id}
                title={label(bot)}
                {...(bot.kind === "main" ? {} : { detail: bot.purpose })}
                checked={bot.toolGroups?.includes(COMPUTERS_TOOL_GROUP) === true}
                disabled={locked}
                onChange={(on) => switchBot(bot, on)}
              />
            ))
          )}
        </Group>
      )}

      {pairing === undefined ? null : (
        <PairingCard
          pairing={pairing.code}
          {...(pairing.name === undefined ? {} : { name: pairing.name })}
          onDone={() => {
            setPairing(undefined);
            void act("refresh", () => load());
          }}
        />
      )}

      <DevicePairingForm
        initialCode={initialCode}
        disabled={locked || !view.enabled}
        busy={busy}
        act={act}
      />

      {view.computers.map((computer) => (
        <ComputerGroup
          key={computer.id}
          computer={computer}
          enabled={view.enabled}
          locked={locked}
          busy={busy}
          checked={checked[computer.id]}
          onCheck={() =>
            void act(`check:${computer.id}`, async () => {
              const result = await computersApi.check(computer.id);
              const text =
                result.exec.exitCode === 0
                  ? `Works: answered in ${result.milliseconds} ms`
                  : `Answered, but the test command failed (${result.exec.error ?? result.exec.exitCode})`;
              setChecked((current) => ({ ...current, [computer.id]: text }));
            })
          }
          onRoots={async (roots) => {
            let saved: readonly string[] | undefined;
            await act(`roots:${computer.id}`, async () => {
              saved = (await computersApi.setRoots(computer.id, roots)).roots;
              await load();
            });
            return saved;
          }}
          onPairAgain={() => pairAgain(computer)}
          onRevoke={() =>
            void act(`revoke:${computer.id}`, async () =>
              setView(await computersApi.revoke(computer.id)),
            )
          }
          onRemove={async () => {
            setBusy(`remove:${computer.id}`);
            setFailure(undefined);
            try {
              setView(await computersApi.remove(computer.id));
            } finally {
              setBusy(undefined);
            }
          }}
        />
      ))}
    </Page>
  );
}

function DevicePairingForm({
  initialCode,
  disabled,
  busy,
  act,
}: {
  readonly initialCode: string;
  readonly disabled: boolean;
  readonly busy: string | undefined;
  readonly act: (what: string, work: () => Promise<void>) => Promise<void>;
}) {
  const codeId = useId();
  const nameId = useId();
  const [code, setCode] = useState(initialCode);
  const [name, setName] = useState("");
  const [preview, setPreview] = useState<DevicePairing>();
  const [approved, setApproved] = useState(false);
  const origin = window.location.origin;
  return (
    <Group
      caption="Pair a computer"
      footnote="Run the command on the computer you want to pair, then enter the code pi-env shows. Only approve a code from your own computer."
    >
      <details>
        <summary>Installation commands</summary>
        <p>Linux</p>
        <pre className="computers-command">
          <code>{`curl -fsSL '${origin}/v1/pair/install.sh' | sh`}</code>
        </pre>
        <p>Windows (PowerShell)</p>
        <pre className="computers-command">
          <code>{`Invoke-Expression (Invoke-RestMethod '${origin}/v1/pair/install.ps1')`}</code>
        </pre>
      </details>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || code.trim() === "") return;
          if (preview === undefined) {
            void act("device-preview", async () =>
              setPreview(await computersApi.previewDevice(code)),
            );
            return;
          }
          void act("device-approve", async () => {
            try {
              await computersApi.approveDevice(code, preview, name.trim());
            } catch (error) {
              if (
                error instanceof ComputersRequestError &&
                (error.status === 404 || error.status === 409)
              )
                setPreview(undefined);
              throw error;
            }
            setPreview(undefined);
            setCode("");
            setName("");
            setApproved(true);
          });
        }}
      >
        <FieldRow label="Code from pi-env" htmlFor={codeId}>
          <input
            id={codeId}
            type="text"
            value={code}
            maxLength={20}
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            onChange={(event) => {
              setCode(event.target.value);
              setPreview(undefined);
              setName("");
              setApproved(false);
            }}
          />
        </FieldRow>
        {preview === undefined ? (
          <div className="ui-row ui-row--plain">
            <Pill primary type="submit" disabled={disabled || code.trim() === ""}>
              {busy === "device-preview" ? "Reviewing…" : "Review code"}
            </Pill>
          </div>
        ) : (
          <>
            <InfoRow
              title={
                preview.kind === "repair" ? `Pair ${preview.name} again` : "Pair a new computer"
              }
              detail={preview.id}
            />
            {preview.kind === "new" ? (
              <FieldRow label="Computer name (optional)" htmlFor={nameId}>
                <input
                  id={nameId}
                  type="text"
                  maxLength={64}
                  value={name}
                  disabled={disabled}
                  onChange={(event) => setName(event.target.value)}
                />
              </FieldRow>
            ) : null}
            <div className="ui-row ui-row--plain">
              <Pill primary type="submit" disabled={disabled}>
                {busy === "device-approve" ? "Approving…" : "Approve"}
              </Pill>
              <Pill
                disabled={disabled}
                onClick={() => {
                  setPreview(undefined);
                  setCode("");
                  setName("");
                }}
              >
                Cancel
              </Pill>
            </div>
          </>
        )}
      </form>
      {approved ? (
        <p role="status">Approved. Wait for pi-env to finish, then refresh this list.</p>
      ) : null}
    </Group>
  );
}

function PairingCard({
  pairing,
  name,
  onDone,
}: {
  readonly pairing: PairingCode;
  readonly name?: string;
  readonly onDone: () => void;
}) {
  const commands = installCommands(pairing, name);
  const version = pairing.piEnvVersion ?? "1.10.0";
  return (
    <Group
      caption="Your pairing code"
      plain
      footnote={`Shown once; it works until ${when(pairing.expiresAt)}. Get pi-env ${version} with npm pack @earendil-works/pi-env@${version}, then run the command for your system in its folder (docs/computers.md). Windows needs Git for Windows.`}
    >
      <p className="computers-code">
        <code>{pairing.code}</code>
      </p>
      <p>Linux:</p>
      <pre className="computers-command">
        <code>{commands.linux}</code>
      </pre>
      <p>Windows (PowerShell):</p>
      <pre className="computers-command">
        <code>{commands.windows}</code>
      </pre>
      <Pill onClick={onDone}>Done</Pill>
    </Group>
  );
}

function ComputerGroup({
  computer,
  enabled,
  locked,
  busy,
  checked,
  onCheck,
  onRoots,
  onPairAgain,
  onRevoke,
  onRemove,
}: {
  readonly computer: ComputerView;
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly busy: string | undefined;
  readonly checked: string | undefined;
  readonly onCheck: () => void;
  /** Saves the folders; resolves with the list as the server kept it, or undefined when the save failed. */
  readonly onRoots: (roots: readonly string[]) => Promise<readonly string[] | undefined>;
  readonly onPairAgain: () => void;
  readonly onRevoke: () => void;
  readonly onRemove: () => Promise<void>;
}) {
  const saved = computer.roots.join("\n");
  const [draft, setDraft] = useState(saved);
  // The saved list changed (a save, which normalizes it, or a Refresh after another change): the draft follows it.
  const [seen, setSeen] = useState(saved);
  if (seen !== saved) {
    setSeen(saved);
    setDraft(saved);
  }
  const rootsId = useId();
  const roots = draft
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return (
    <>
      <Group
        caption={computer.name}
        footnote="MiPi may only use these project folders, one per line: never a whole drive or a home folder. A command it runs has your full permissions on this PC."
      >
        <InfoRow
          title="Status"
          value={status(computer, enabled)}
          {...(checked === undefined && idle(computer) === undefined
            ? {}
            : { detail: [checked, idle(computer)].filter(Boolean).join(" · ") })}
          {...((computer.fallbackPings ?? 0) > 0 ? { detailTone: "waiting" as const } : {})}
        />
        <form
          onSubmit={(event) => {
            event.preventDefault();
            // The draft becomes what was kept, even when that equals the list saved before (a duplicate or a blank
            // line dropped), so Save goes away.
            void onRoots(roots).then((kept) => {
              if (kept !== undefined) setDraft(kept.join("\n"));
            });
          }}
        >
          <FieldRow label="Folders" htmlFor={rootsId}>
            <textarea
              id={rootsId}
              rows={Math.max(2, roots.length + 1)}
              placeholder={"/home/me/src/project\nC:\\Users\\me\\src\\project"}
              value={draft}
              disabled={locked}
              onChange={(event) => setDraft(event.target.value)}
            />
          </FieldRow>
          {draft === saved ? null : (
            <div className="ui-row ui-row--plain">
              <Pill primary type="submit" disabled={locked}>
                {busy === `roots:${computer.id}` ? "Saving…" : "Save folders"}
              </Pill>
            </div>
          )}
        </form>
        <div className="ui-row ui-row--plain computers-actions">
          <Pill disabled={locked || !enabled || !computer.online} onClick={onCheck}>
            {busy === `check:${computer.id}` ? "Checking…" : "Check"}
          </Pill>
          {!computer.paired ? (
            <Pill disabled={locked || !enabled} onClick={onPairAgain}>
              Pair again with a recovery code
            </Pill>
          ) : null}
          {computer.paired ? (
            <Pill tone="danger" disabled={locked} onClick={onRevoke}>
              Revoke
            </Pill>
          ) : null}
        </div>
      </Group>
      <DeleteRow
        label={`Remove ${computer.name}`}
        name={computer.name}
        verb="Remove"
        note="It is revoked and forgotten, with its folders. Pairing it again starts a new record."
        disabled={locked}
        onDelete={onRemove}
      />
    </>
  );
}
