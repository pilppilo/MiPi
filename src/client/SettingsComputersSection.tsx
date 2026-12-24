/**
 * Settings → Computers (MIPI-153 Milestone 3a): the owner's own PCs. The master switch turns computers on or pauses
 * them (off keeps the pairings); each bot's switch lets it use them (off for every bot, MiPi included; a cobot follows
 * its bot); and each PC is paired, given its project folders, checked, revoked or removed here. What happened on them is
 * on a page of its own, for all PCs or for one (`ComputersActivity.tsx`). Over `/api/computers`, except the bots' switches, which are core's `conversation.configure` (`toolGroups`).
 */
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { installCommands } from "../lib/computer-install.ts";
import type { ConversationSummary } from "../protocol.ts";
import type { ConversationChange, MutationResult } from "./session/session-client.ts";
import {
  childPath,
  type ComputersList,
  computersApi,
  ComputersRequestError,
  type ComputerView,
  type DevicePairing,
  type FolderListing,
  type PairingCode,
  parentPath,
  shortId,
} from "./computers-api.ts";
import {
  ActionRow,
  DeleteRow,
  FieldRow,
  Footnote,
  Group,
  InfoRow,
  NavRow,
  Notice,
  Pill,
  PILL_ICONS,
  SwitchRow,
} from "./settings-ui.tsx";
import { ComputersActivity } from "./ComputersActivity.tsx";
import { keyedPage, Page, PageStack, usePages } from "./settings-nav.tsx";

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

/** Which chats may change files and run commands on a PC now, and until when; undefined when none may. */
export function accessText(
  access: ComputerView["access"],
  nameOf: (conversationId: number) => string,
): string | undefined {
  if (access === undefined || access.length === 0) return undefined;
  return access
    .map(({ conversationId, expiresAt }) => `${nameOf(conversationId)} until ${when(expiresAt)}`)
    .join(" · ");
}

/**
 * Names more than one PC has, by their lower-case form: a bot asked for a PC by name compares without case too
 * (`pick` in `computers/tools.ts`).
 */
export function duplicateNames(computers: readonly ComputerView[]): ReadonlyMap<string, string> {
  const seen = new Set<string>();
  const twice = new Map<string, string>();
  for (const { name } of computers) {
    const key = name.toLowerCase();
    if (seen.has(key)) twice.set(key, name);
    seen.add(key);
  }
  return twice;
}

/** The activity of every PC, or of one, which keeps its name here while the page is open. */
type ComputersPage = {
  readonly kind: "activity";
  readonly computer?: { readonly id: string; readonly name: string };
};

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
  const [checked, setChecked] = useState<
    Record<string, { readonly text: string; readonly waiting: boolean }>
  >({});

  const { pages, open } = usePages<ComputersPage>();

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

  const chatName = (id: number): string => {
    const chat = conversations.find((conversation) => conversation.id === id);
    return chat === undefined ? `Chat ${id}` : label(chat);
  };
  const locked = disabled || busy !== undefined;
  const bots = computerBots(conversations);
  const duplicates = duplicateNames(view.computers);

  const pairAgain = (computer: ComputerView) => {
    void act("pair", async () => {
      const code = await computersApi.pair({ computer: computer.id, name: computer.name });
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

  const list = (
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

      <Group label="Activity">
        <NavRow
          title="Activity"
          detail="What happened on your PCs"
          label="Activity on all computers"
          onClick={() => open({ kind: "activity" })}
        />
      </Group>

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

      {duplicates.size === 0 ? null : (
        <Notice tone="waiting" role="status">
          More than one computer is called {[...duplicates.values()].join(", ")}. Before you revoke
          or remove one, compare its ID with the serverId that pi-env status shows on that PC.
        </Notice>
      )}

      {view.computers.map((computer) => (
        <ComputerGroup
          key={computer.id}
          duplicate={duplicates.has(computer.name.toLowerCase())}
          computer={computer}
          enabled={view.enabled}
          locked={locked}
          busy={busy}
          checked={checked[computer.id]}
          onCheck={() =>
            void act(`check:${computer.id}`, async () => {
              const result = await computersApi.check(computer.id);
              const base =
                result.exec.exitCode === 0
                  ? `Works: answered in ${result.milliseconds} ms`
                  : `Answered, but the test command failed (${result.exec.error ?? result.exec.exitCode})`;
              const { version, expectedVersion } = result.hello;
              const mismatch =
                typeof version === "string" &&
                typeof expectedVersion === "string" &&
                version !== expectedVersion
                  ? `pi-env ${version} differs from expected ${expectedVersion} — re-run the install command to update`
                  : undefined;
              setChecked((current) => ({
                ...current,
                [computer.id]: {
                  text: mismatch === undefined ? base : `${base} · ${mismatch}`,
                  waiting: mismatch !== undefined,
                },
              }));
            })
          }
          onRoots={async (change) => {
            setBusy(`roots:${computer.id}`);
            setFailure(undefined);
            try {
              // From the list as it is now: a folder approved in chat since this page loaded must not be lost.
              const now = (await computersApi.list()).computers.find(
                ({ id }) => id === computer.id,
              );
              if (now === undefined)
                throw new Error("That computer was removed. Refresh the list.");
              await computersApi.setRoots(computer.id, [...new Set(change(now.roots))]);
              await load();
              return undefined;
            } catch (error) {
              return error instanceof Error ? error.message : String(error);
            } finally {
              setBusy(undefined);
            }
          }}
          access={accessText(computer.access, chatName)}
          onActivity={() =>
            open({ kind: "activity", computer: { id: computer.id, name: computer.name } })
          }
          onEndAccess={() =>
            void act(`end:${computer.id}`, async () =>
              setView(await computersApi.endAccess(computer.id)),
            )
          }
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

  return (
    <PageStack>
      {[
        keyedPage("list", list),
        ...pages.map(({ key, page }) =>
          keyedPage(
            key,
            <ComputersActivity
              computer={page.computer}
              computers={view.computers}
              chatName={chatName}
            />,
          ),
        ),
      ]}
    </PageStack>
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
  const commands = installCommands(window.location.origin);
  return (
    <Group
      caption="Pair a computer"
      footnote="Run the command on the computer you want to pair, then enter the code pi-env shows. Only approve a code from your own computer. Run it again on a paired computer to update or repair pi-env; it doesn't bring back a revoked one."
    >
      <details>
        <summary>Installation commands</summary>
        <p>Linux</p>
        <pre className="computers-command">
          <code>{commands.linux}</code>
        </pre>
        <p>Windows (PowerShell)</p>
        <pre className="computers-command">
          <code>{commands.windows}</code>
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
  const commands = installCommands(pairing.gateway, pairing.code);
  return (
    <Group
      caption="Your pairing code"
      plain
      footnote={`Shown once; it works until ${when(pairing.expiresAt)}. Run the command for its system on ${name ?? "the computer"}. Windows needs Git for Windows.`}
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
  duplicate,
  enabled,
  locked,
  busy,
  checked,
  onCheck,
  onRoots,
  access,
  onActivity,
  onEndAccess,
  onPairAgain,
  onRevoke,
  onRemove,
}: {
  readonly computer: ComputerView;
  /** Another PC has this name too, so its id is shown with it. */
  readonly duplicate: boolean;
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly busy: string | undefined;
  readonly checked: { readonly text: string; readonly waiting: boolean } | undefined;
  readonly onCheck: () => void;
  /** Changes the allowed folders, from the list as the server has it; why not, when it wasn't saved. */
  readonly onRoots: (
    change: (roots: readonly string[]) => readonly string[],
  ) => Promise<string | undefined>;
  /** The chats the owner let change files and run commands here for a while (`accessText`). */
  readonly access: string | undefined;
  readonly onActivity: () => void;
  readonly onEndAccess: () => void;
  readonly onPairAgain: () => void;
  readonly onRevoke: () => void;
  readonly onRemove: () => Promise<void>;
}) {
  const pathId = useId();
  const [path, setPath] = useState("");
  const [picking, setPicking] = useState(false);
  /** Why the last folder change wasn't saved, shown here: the page's top may be far off screen. */
  const [refusal, setRefusal] = useState<string>();
  const [copied, setCopied] = useState<string>();
  const id = shortId(computer.id);
  const usable = enabled && computer.online;
  const change = async (
    edit: (roots: readonly string[]) => readonly string[],
  ): Promise<boolean> => {
    setRefusal(undefined);
    const problem = await onRoots(edit);
    setRefusal(problem);
    return problem === undefined;
  };
  const add = (root: string) => change((roots) => [...roots, root]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(computer.id);
      setCopied("Copied");
    } catch {
      setCopied("Select the ID and copy it");
    }
  };
  return (
    <>
      <Group
        caption={duplicate ? `${computer.name} (${id})` : computer.name}
        footnote="MiPi may only use the folders you add here: never a whole drive or a home folder. A command it runs has your full permissions on this PC."
      >
        <InfoRow
          title="Status"
          value={status(computer, enabled)}
          {...(checked === undefined && idle(computer) === undefined
            ? {}
            : { detail: [checked?.text, idle(computer)].filter(Boolean).join(" · ") })}
          {...((computer.fallbackPings ?? 0) > 0 || checked?.waiting === true
            ? { detailTone: "waiting" as const }
            : {})}
        />
        <InfoRow title="ID" detail={copied}>
          <code className="computers-id" title={computer.id}>
            {copied === undefined || copied === "Copied" ? id : computer.id}
          </code>
          <Pill aria-label={`Copy the ID of ${computer.name}`} onClick={() => void copy()}>
            Copy
          </Pill>
        </InfoRow>
        {access === undefined ? null : (
          <InfoRow title="May change files and run commands" detail={access}>
            <Pill
              tone="danger"
              aria-label={`End access to ${computer.name} now`}
              disabled={locked}
              onClick={onEndAccess}
            >
              {busy === `end:${computer.id}` ? "Ending…" : "End now"}
            </Pill>
          </InfoRow>
        )}
        <NavRow
          title="Activity"
          label={`Activity on ${computer.name}${duplicate ? ` (${id})` : ""}`}
          onClick={onActivity}
        />
        {computer.roots.length === 0 ? (
          <InfoRow title="No folders yet" detail="Bots can't read files here until you add one." />
        ) : (
          computer.roots.map((root) => (
            <InfoRow key={root} title={<span className="computers-path">{root}</span>}>
              <Pill
                aria-label={`Remove the folder ${root}`}
                disabled={locked}
                onClick={() => void change((roots) => roots.filter((one) => one !== root))}
              >
                Remove
              </Pill>
            </InfoRow>
          ))
        )}
        {picking ? (
          <FolderPicker
            computer={computer}
            locked={locked || !usable}
            refusal={refusal}
            onUse={async (folder) => {
              if (await add(folder)) setPicking(false);
            }}
            onClose={() => {
              setPicking(false);
              setRefusal(undefined);
            }}
          />
        ) : (
          <ActionRow
            disabled={locked || !usable}
            onClick={() => {
              setRefusal(undefined);
              setPicking(true);
            }}
          >
            {usable ? "Choose a folder…" : "Choose a folder… (needs it online)"}
          </ActionRow>
        )}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (locked || path.trim() === "") return;
            void add(path.trim()).then((saved) => {
              if (saved) setPath("");
            });
          }}
        >
          <FieldRow label="Path" htmlFor={pathId}>
            <input
              id={pathId}
              type="text"
              className="computers-typed-path"
              placeholder="Example: /home/me/project or C:\Users\me\project"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={path}
              disabled={locked}
              onChange={(event) => setPath(event.target.value)}
            />
          </FieldRow>
          {path.trim() === "" ? null : (
            <div className="ui-row ui-row--plain">
              <Pill primary type="submit" disabled={locked}>
                {busy === `roots:${computer.id}` ? "Saving…" : "Add folder"}
              </Pill>
            </div>
          )}
        </form>
        {refusal === undefined || picking ? null : (
          <Footnote tone="danger" role="alert">
            {refusal}
          </Footnote>
        )}
        <div className="ui-row ui-row--plain computers-actions">
          <Pill disabled={locked || !usable} onClick={onCheck}>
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
        label={`Remove ${computer.name}${duplicate ? ` (${id})` : ""}`}
        name={`${computer.name} (${id})`}
        verb="Remove"
        note="It is revoked and forgotten, with its folders. Pairing it again takes an extra step (docs/computers.md)."
        disabled={locked}
        onDelete={onRemove}
      />
    </>
  );
}

/**
 * Picks a folder on an online PC (MIPI-164), one level at a time from its home folder: names only, never what is in
 * them. Links are shown but can't be opened, and secret and system folders are never listed (`files.ts`).
 */
function FolderPicker({
  computer,
  locked,
  refusal,
  onUse,
  onClose,
}: {
  readonly computer: ComputerView;
  readonly locked: boolean;
  /** Why the folder just chosen wasn't saved. */
  readonly refusal: string | undefined;
  readonly onUse: (path: string) => Promise<void>;
  readonly onClose: () => void;
}) {
  const [listing, setListing] = useState<FolderListing>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  // Only the newest listing asked for is shown.
  const newest = useRef(0);
  const open = async (path?: string): Promise<void> => {
    const mine = ++newest.current;
    setLoading(true);
    setError(undefined);
    try {
      const found = await computersApi.folders(computer.id, path);
      if (mine === newest.current) setListing(found);
    } catch (failure) {
      if (mine === newest.current) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (mine === newest.current) setLoading(false);
    }
  };
  const start = useEffectEvent(() => open());
  useEffect(() => {
    void start();
    return () => {
      newest.current++;
    };
  }, []);

  const off = locked || loading;
  const parent = listing === undefined ? undefined : parentPath(listing.path);
  return (
    <div role="group" aria-label={`Choose a folder on ${computer.name}`} aria-busy={loading}>
      <InfoRow
        title={
          loading
            ? "Opening…"
            : listing === undefined
              ? "Couldn't open the home folder"
              : "Choosing a folder"
        }
        detail={
          listing === undefined ? undefined : <span className="computers-path">{listing.path}</span>
        }
      />
      {error === undefined && refusal === undefined ? null : (
        <Footnote tone="danger" role="alert">
          {error ?? refusal}
        </Footnote>
      )}
      <div className="ui-row ui-row--plain computers-actions">
        {listing === undefined ? null : (
          <>
            <Pill
              primary
              disabled={off || computer.roots.includes(listing.path)}
              onClick={() => void onUse(listing.path)}
            >
              {computer.roots.includes(listing.path) ? "Already allowed" : "Use this folder"}
            </Pill>
            <Pill
              disabled={off || parent === undefined}
              onClick={() => void open(parent)}
              aria-label="Open the folder above"
            >
              Up
            </Pill>
          </>
        )}
        {listing === undefined && !loading ? (
          <Pill disabled={locked} onClick={() => void open()}>
            Try again
          </Pill>
        ) : null}
        <Pill onClick={onClose}>Cancel</Pill>
      </div>
      {listing === undefined ? null : (
        <div className="computers-folders">
          {listing.folders.length === 0 ? <InfoRow title="No folders in here" /> : null}
          {listing.folders.map(({ name, link }) =>
            link === true ? (
              <InfoRow key={name} title={name} detail="A link: MiPi doesn't follow it" />
            ) : (
              <NavRow
                key={name}
                title={name}
                disabled={off}
                onClick={() => void open(childPath(listing.path, name))}
              />
            ),
          )}
          {listing.truncated ? (
            <InfoRow title="There are more folders than shown. Type the path instead." />
          ) : null}
        </div>
      )}
    </div>
  );
}
