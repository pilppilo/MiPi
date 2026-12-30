import { knownZone, zoneName } from "../lib/when.ts";
import { isReservedName, normalizeUsername, MAX_USERNAME_CHARACTERS } from "../lib/identity.ts";
import {
  type RefObject,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type {
  ConnectionStatus,
  ConversationSummary,
  ModelOptions,
  VaultLock,
} from "../protocol.ts";
import { MIPI_VERSION } from "../version.ts";
import { type ArchivedEntry, archivedEntries } from "./session/bots-list.ts";
import type { DiagState } from "./session/diag-buffer.ts";
import { THEME_CHOICES, THEME_LABELS, type ThemeChoice } from "./session/theme.ts";
import { DiagnosticsSection } from "./DiagnosticsSection.tsx";
import { CloseIcon, MiPiMark, WIDE_LAYOUT } from "./marks.tsx";
import { type ModelsActions, SettingsModelsSection } from "./SettingsModelsSection.tsx";
import { pan } from "./pan.ts";
import { settingsHistory, skippedEntries, UNWIND_TIMEOUT_MS } from "./settings-history.ts";
import { NotificationsGroup } from "./SettingsNotifications.tsx";
import {
  dirtyAfter,
  Page,
  PageStack,
  type SettingsNav,
  SettingsNavContext,
} from "./settings-nav.tsx";
import {
  ActionRow,
  FieldRow,
  ChoiceRow,
  Footnote,
  Group,
  ICONS,
  InfoRow,
  NavRow,
  Pill,
  Segmented,
} from "./settings-ui.tsx";
import { SettingsUsageSection, type UsageProps } from "./SettingsUsageSection.tsx";
import { type PlugOAuthNotice, SettingsPlugsSection } from "./SettingsPlugsSection.tsx";
import { SettingsBrowserSection } from "./SettingsBrowserSection.tsx";
import { type ComputersToolGroups, SettingsComputersSection } from "./SettingsComputersSection.tsx";

/** Settings → Plugs opened on a plug, as an OAuth sign-in's return links to it (MIPI-139). */
export type PlugsLink = { readonly plug?: string; readonly notice?: PlugOAuthNotice };
import { SettingsVaultSection } from "./SettingsVaultSection.tsx";
import { setTheme, useTheme } from "./theme.ts";
import { formatCost } from "./usage.ts";
import { useMedia } from "./useMedia.ts";
import { vaultApi } from "./vault-api.ts";

/**
 * Settings (COD-201, redrawn on MIPI-130): General, Models & Providers (COD-273), Vault (MIPI-114), Usage (MIPI-82),
 * Diagnostics (COD-236) and Archived. On a desktop it takes the chat's place beside the sidebar, with the sections on
 * the left; on a phone it slides up as a sheet whose root lists them. Every section but General and Archived appears
 * only with its capability (COD-246).
 */
export type SettingsSection =
  | "general"
  | "models"
  | "vault"
  | "plugs"
  | "browser"
  | "computers"
  | "usage"
  | "diagnostics"
  | "archived";

const SECTIONS: readonly {
  readonly id: SettingsSection;
  readonly label: string;
  readonly icon: string;
}[] = [
  { id: "general", label: "General", icon: ICONS.general },
  { id: "models", label: "Models & Providers", icon: ICONS.models },
  { id: "vault", label: "Vault", icon: ICONS.vault },
  { id: "plugs", label: "Plugs", icon: ICONS.plugs },
  { id: "browser", label: "Browser", icon: ICONS.browser },
  { id: "computers", label: "Computers", icon: ICONS.computers },
  { id: "usage", label: "Usage", icon: ICONS.usage },
  { id: "diagnostics", label: "Diagnostics", icon: ICONS.diagnostics },
  { id: "archived", label: "Archived", icon: ICONS.archived },
];

/** What the Models & Providers section needs from the session, when the agent has `models.configure`. */
export interface ModelsProps {
  /** Undefined until the agent sent them, or from an agent too old to configure. */
  readonly options: ModelOptions | undefined;
  readonly actions: ModelsActions;
  /** For an agent with a vault: whether it is locked, so a stored key can still be removed (locked-Vault recovery). */
  readonly readLock?: () => Promise<VaultLock>;
}

/** What the Diagnostics section needs from the session (`usePiSession`). */
export interface DiagnosticsProps {
  readonly diag: DiagState;
  readonly onSubscribe: (query?: { readonly after?: number }) => void;
  readonly onUnsubscribe: () => void;
  readonly onAskMiPi: (prompt: string) => void;
}

/** What the chat screen asks of an open Settings: Back (`Esc`), and leaving only once unsaved changes are settled. */
export interface SettingsHandle {
  /** Back one page; from the root, close. A question open is answered "Keep editing". */
  back(): void;
  /**
   * Runs `then` now, or once the owner chose to discard the open page's changes; `discarded` says which. A page whose
   * changes were discarded still shows them, so a caller that leaves Settings open must close it then.
   */
  guard(then: (discarded: boolean) => void): void;
}

/** The history entry a Settings page is: how deep it is, the root being 0. */
export const settingsDepth = (state: unknown): number | undefined => {
  if (typeof state !== "object" || state === null || !("mipiSettings" in state)) return undefined;
  const depth = state.mipiSettings;
  return typeof depth === "number" ? depth : undefined;
};

const pushSettingsEntry = (depth: number): void => {
  const state: unknown = window.history.state;
  window.history.pushState(
    { ...(typeof state === "object" && state !== null ? state : {}), mipiSettings: depth },
    "",
    window.location.href,
  );
};

/** Opens Settings' first history entry, so Back from its root closes it. */
export const openSettingsEntry = (): void => pushSettingsEntry(0);

const defaultLabel = ({ id, name, title }: ConversationSummary): string =>
  name ?? title ?? `#${id}`;

export function SettingsPanel({
  conversations,
  disabled,
  status = "connected",
  onOpen,
  onRestore,
  onClose,
  closeButtonRef,
  handleRef,
  leaving = false,
  diagnostics,
  models,
  vault = false,
  plugs = false,
  push = false,
  browser = false,
  computers,
  usage,
  label = defaultLabel,
  initialSection,
  plugsLink,
  computersLink,
}: {
  readonly conversations: readonly ConversationSummary[];
  readonly disabled: boolean;
  readonly status?: ConnectionStatus;
  /** Opens an archived conversation read-only. */
  readonly onOpen: (conversationId: number) => void;
  readonly onRestore: (conversationId: number) => void;
  readonly onClose: () => void;
  readonly closeButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly handleRef?: RefObject<SettingsHandle | null>;
  /** Sliding away (the phone's sheet): nothing in it takes input. */
  readonly leaving?: boolean;
  /** Without it, Settings has no Diagnostics section. */
  readonly diagnostics?: DiagnosticsProps;
  /** Without it, Settings has no Models & Providers section. */
  readonly models?: ModelsProps;
  /** Whether the agent has a vault: then Settings has a Vault section (MIPI-114). */
  readonly vault?: boolean;
  /** Whether the agent has Plugs (MIPI-139): then Settings has a Plugs section. */
  readonly plugs?: boolean;
  /** Whether the agent offers Web Push (MIPI-134): then General has Notifications. */
  readonly push?: boolean;
  /** Whether the agent has the browser tools (MIPI-118): then Settings has a Browser section. */
  readonly browser?: boolean;
  /**
   * Whether the agent has the owner's computers (MIPI-153): then Settings has a Computers section. `toolGroups` is there
   * with `bot.toolGroups`, for each bot's switch.
   */
  readonly computers?: { readonly toolGroups: ComputersToolGroups | undefined };
  /** Without it, Settings has no Usage section. */
  readonly usage?: UsageProps;
  /** How a bot is named in the Vault's access lists. */
  readonly label?: (conversation: ConversationSummary) => string;
  /** The section open at first: General on a desktop, the list on a phone. */
  readonly initialSection?: SettingsSection;
  /** A plug to open in the Plugs section, and how its sign-in went: the return from an OAuth sign-in (MIPI-139). */
  readonly plugsLink?: PlugsLink;
  readonly computersLink?: { readonly code: string };
}) {
  const wide = useMedia(WIDE_LAYOUT);
  const phone = !wide;
  const panelRef = useRef<HTMLElement>(null);
  const pendingSwipe = useRef<{ page: HTMLElement; timeout: number } | undefined>(undefined);
  const [chosen, setChosen] = useState<SettingsSection | undefined>(initialSection);
  const [asking, setAsking] = useState<(() => void) | undefined>();
  const [vaultCount, setVaultCount] = useState<number>();
  const levels = useRef<{ readonly pop: () => void; readonly within: boolean }[]>([]);
  /** The open page that holds unsaved changes, if one does (`useDirty`'s token). */
  const dirty = useRef<symbol | undefined>(undefined);
  // A section picked on a phone is a new page, even the one just left: its key says so.
  const [opened, setOpened] = useState(0);

  const sections = SECTIONS.filter(
    ({ id }) =>
      (id !== "diagnostics" || diagnostics !== undefined) &&
      (id !== "models" || models !== undefined) &&
      (id !== "vault" || vault) &&
      (id !== "plugs" || plugs) &&
      (id !== "browser" || browser) &&
      (id !== "computers" || computers !== undefined) &&
      (id !== "usage" || usage !== undefined),
  );
  // A section that went away while shown (an agent without diagnostics, COD-246) falls back to General.
  const open = sections.some(({ id }) => id === chosen) ? chosen : undefined;
  const section: SettingsSection = open ?? "general";

  /** Asks before `then` when the open page holds changes; otherwise runs it. */
  const guard = (then: (discarded: boolean) => void): void => {
    if (dirty.current === undefined) {
      then(false);
      return;
    }
    setAsking(() => () => {
      dirty.current = undefined;
      then(true);
    });
  };

  const close = (): void => guard(onClose);

  const nav: SettingsNav = {
    phone,
    push(pop, options) {
      levels.current.push({ pop, within: options?.within === true });
      // Pushed now, while entries are being taken off, it would be the one they take: it waits for them.
      const depth = levels.current.length;
      settingsHistory.after(() => pushSettingsEntry(depth));
    },
    back(options) {
      if (options?.discard === true) dirty.current = undefined;
      if (levels.current.length > 0) settingsHistory.after(() => window.history.back());
      else if (phone && open !== undefined) setChosen(undefined);
      else close();
    },
    setDirty(page, next) {
      dirty.current = dirtyAfter(dirty.current, page, next);
    },
    close,
  };

  const gestureClose = useEffectEvent(() => {
    const immediate = dirty.current === undefined;
    nav.close();
    return immediate;
  });
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (panel === null) return;
    if (leaving) {
      // The exit animation starts at the held offset as the drag's inline translation comes off.
      panel.classList.remove("is-held");
      panel.style.removeProperty("translate");
    } else panel.style.removeProperty("--settings-exit-from");
  }, [leaving]);
  const resetPageDrag = (page: HTMLElement): void => {
    page.classList.remove("is-held");
    page.style.removeProperty("--settings-page-exit-from");
  };
  // A Back can arrive asynchronously or be refused by the dirty-page guard. Only a confirmed pop keeps the starting offset.
  const finishSwipe = (popped = false): void => {
    const swipe = pendingSwipe.current;
    if (swipe === undefined) return;
    window.clearTimeout(swipe.timeout);
    pendingSwipe.current = undefined;
    if (!popped) resetPageDrag(swipe.page);
  };
  const gestureBack = useEffectEvent(() => {
    const immediate = levels.current.length === 0;
    if (immediate) finishSwipe(true);
    nav.back();
  });
  useEffect(() => {
    const panel = panelRef.current;
    if (!phone || panel === null || leaving || asking !== undefined) return;
    const reset = () => {
      panel.classList.remove("is-held");
      panel.style.removeProperty("translate");
      panel.style.removeProperty("--settings-exit-from");
    };
    const begin = (target: Element) =>
      target.closest("input, textarea, pre, table, [data-own-drag]") === null;
    if (open === undefined) {
      return pan(panel, {
        axis: "y",
        begin: (target) => begin(target) && target.closest(".ui-page-head") !== null,
        accept: (distance) => {
          if (distance <= 0) return false;
          panel.classList.add("is-held");
          return true;
        },
        move: (distance) => {
          panel.style.translate = "0 " + Math.max(0, distance) + "px";
        },
        end: (distance, speed) => {
          if (distance > panel.offsetHeight * 0.3 || (distance > 20 && speed > 0.5)) {
            panel.style.setProperty("--settings-exit-from", Math.max(0, distance) + "px");
            if (gestureClose()) return;
          }
          reset();
        },
        cancel: reset,
      });
    }
    let moving: HTMLElement | undefined;
    const resetPage = () => {
      if (moving !== undefined) resetPageDrag(moving);
      moving = undefined;
    };
    const unpan = pan(panel, {
      axis: "x",
      begin: (target, x) =>
        pendingSwipe.current === undefined &&
        x > 16 &&
        begin(target) &&
        !window.getSelection()?.toString(),
      accept: (distance, target) => {
        if (distance <= 0) return false;
        // An inner root page (including the base of SubPages) has nothing behind it.
        // The first stack with a page beneath its top is the one nav.back() will pop.
        let current = target.closest<HTMLElement>(".settings-page.is-top");
        while (current !== null) {
          const stack = current.parentElement;
          if (
            stack?.matches(".settings-stack") &&
            [...stack.children].some((child) => child.matches(".settings-page.is-under"))
          )
            break;
          current = stack?.closest<HTMLElement>(".settings-page.is-top") ?? null;
        }
        if (current === null) return false;
        moving = current;
        moving.classList.add("is-held");
        return true;
      },
      move: (distance) => {
        moving?.style.setProperty("--settings-page-exit-from", Math.max(0, distance) + "px");
      },
      end: (distance, speed) => {
        if (
          moving !== undefined &&
          (distance > panel.offsetWidth * 0.35 || (distance > 20 && speed > 0.5))
        ) {
          pendingSwipe.current = {
            page: moving,
            timeout: window.setTimeout(() => finishSwipe(), UNWIND_TIMEOUT_MS),
          };
          moving = undefined;
          gestureBack();
        } else resetPage();
      },
      cancel: resetPage,
    });
    return () => {
      unpan();
      finishSwipe();
    };
  }, [phone, open, leaving, asking]);

  useImperativeHandle(handleRef, () => ({
    back: () => (asking === undefined ? nav.back() : setAsking(undefined)),
    guard,
  }));

  // Back through history: each entry above the one landed on is a page to take off, unless it holds changes.
  useEffect(() => {
    const onPopState = (): void => {
      // Settings' own entries being taken off (a section picked, Settings left): not a Back.
      if (settingsHistory.unwinding) return;
      const depth = settingsDepth(window.history.state);
      // Off Settings' entries altogether: the chat screen closes it.
      if (depth === undefined || depth >= levels.current.length) {
        finishSwipe();
        return;
      }
      // Only leaving the edit page itself asks; its own pages (Bots, Connection) share its changes.
      if (
        dirty.current !== undefined &&
        levels.current.slice(depth).some(({ within }) => !within)
      ) {
        finishSwipe();
        // Put back every entry the Back skipped, not just the page's (MIPI-130 review).
        for (const level of skippedEntries(depth, levels.current.length)) pushSettingsEntry(level);
        setAsking(() => () => {
          dirty.current = undefined;
          // Discard: go where the owner was going, and take the pages above it off once there.
          settingsHistory.back(levels.current.length - depth, () => {
            while (levels.current.length > depth) levels.current.pop()?.pop();
          });
        });
        return;
      }
      finishSwipe(true);
      while (levels.current.length > depth) levels.current.pop()?.pop();
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // The phone's list shows how many items the Vault holds: one read as Settings opens.
  useEffect(() => {
    if (!vault || wide) return;
    const controller = new AbortController();
    vaultApi.list(controller.signal).then(
      (list) => {
        if (!controller.signal.aborted) setVaultCount(list.items.length);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [vault, wide]);

  /**
   * A section from the list: shown at once, while the open page's own entries come off. On a phone the section is a
   * page of its own, whose entry is pushed only once they are gone (MIPI-130 review: pushed sooner, they took it).
   */
  const pick = (id: SettingsSection): void =>
    guard(() => {
      const above = levels.current.length;
      levels.current = phone ? [{ pop: () => setChosen(undefined), within: false }] : [];
      setChosen(id);
      setOpened((count) => count + 1);
      settingsHistory.back(above, () => {
        if (phone) pushSettingsEntry(1);
      });
    });

  const sectionPage = (
    <SectionPage
      key={`${section}:${opened}`}
      section={section}
      conversations={conversations}
      disabled={disabled}
      status={status}
      phone={phone}
      onOpen={onOpen}
      onRestore={onRestore}
      diagnostics={diagnostics}
      models={models}
      vault={vault}
      plugs={plugs}
      push={push}
      plugsLink={plugsLink}
      pairingCode={computersLink?.code}
      browser={browser}
      computers={computers}
      usage={usage}
      label={label}
    />
  );

  return (
    <SettingsNavContext value={nav}>
      <section
        ref={panelRef}
        id="settings-panel"
        className={leaving ? "settings-panel settings-panel--leaving" : "settings-panel"}
        role={phone ? "dialog" : undefined}
        aria-modal={phone ? true : undefined}
        aria-labelledby="settings-heading"
        inert={leaving}
      >
        <header className="settings-header">
          <h2 id="settings-heading">Settings</h2>
          <button
            ref={closeButtonRef}
            className="settings-close"
            type="button"
            aria-label="Close settings"
            onClick={close}
          >
            <CloseIcon />
          </button>
        </header>
        <div className="settings-body" inert={phone && asking !== undefined}>
          <nav className="settings-sections" aria-label="Settings sections">
            {sections.map(({ id, label: name, icon }) => (
              <button
                key={id}
                type="button"
                className="settings-section-link"
                aria-current={section === id ? "page" : undefined}
                onClick={() => {
                  if (id !== section) pick(id);
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.7}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d={icon} />
                </svg>
                <span>{name}</span>
              </button>
            ))}
          </nav>
          <div className="settings-content">
            {phone ? (
              <PageStack className="settings-sheet-stack">
                {[
                  <Page key="root" title="Settings" root>
                    <SettingsRoot
                      sections={sections.filter(({ id }) => id !== "general")}
                      status={status}
                      models={models}
                      vaultCount={vaultCount}
                      usage={usage}
                      archived={archivedEntries(conversations).length}
                      onPick={pick}
                    />
                    <ProfileSettings models={models} disabled={disabled} />
                  </Page>,
                  ...(open === undefined ? [] : [sectionPage]),
                ]}
              </PageStack>
            ) : (
              sectionPage
            )}
          </div>
        </div>
        {asking === undefined ? null : (
          <div className="settings-confirm-layer">
            <div
              className="settings-confirm"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="settings-discard-title"
            >
              <h3 id="settings-discard-title">Discard changes?</h3>
              <p>What you changed on this page hasn't been saved.</p>
              <div className="settings-confirm-actions">
                <Pill autoFocus onClick={() => setAsking(undefined)}>
                  Keep editing
                </Pill>
                <Pill
                  tone="danger"
                  onClick={() => {
                    const proceed = asking;
                    setAsking(undefined);
                    proceed();
                  }}
                >
                  Discard
                </Pill>
              </div>
            </div>
          </div>
        )}
      </section>
    </SettingsNavContext>
  );
}

/** One section's page, and the pages it opens. */
function SectionPage({
  section,
  conversations,
  disabled,
  status,
  phone,
  onOpen,
  onRestore,
  diagnostics,
  models,
  vault,
  plugs,
  push,
  plugsLink,
  pairingCode,
  browser,
  computers,
  usage,
  label,
}: {
  readonly section: SettingsSection;
  readonly conversations: readonly ConversationSummary[];
  readonly disabled: boolean;
  readonly status: ConnectionStatus;
  readonly phone: boolean;
  readonly onOpen: (conversationId: number) => void;
  readonly onRestore: (conversationId: number) => void;
  readonly diagnostics: DiagnosticsProps | undefined;
  readonly models: ModelsProps | undefined;
  readonly vault: boolean;
  readonly plugs: boolean;
  readonly push: boolean;
  readonly plugsLink: PlugsLink | undefined;
  readonly pairingCode: string | undefined;
  readonly browser: boolean;
  readonly computers: { readonly toolGroups: ComputersToolGroups | undefined } | undefined;
  readonly usage: UsageProps | undefined;
  readonly label: (conversation: ConversationSummary) => string;
}) {
  switch (section) {
    case "general":
      return (
        <GeneralSection
          models={models}
          status={status}
          phone={phone}
          push={push}
          disabled={disabled}
        />
      );
    case "models":
      return models === undefined ? null : (
        <SettingsModelsSection
          options={models.options}
          disabled={disabled}
          actions={models.actions}
          {...(models.readLock === undefined ? {} : { readLock: models.readLock })}
        />
      );
    case "vault":
      return vault ? (
        <SettingsVaultSection disabled={disabled} conversations={conversations} label={label} />
      ) : null;
    case "plugs":
      return plugs ? (
        <SettingsPlugsSection
          disabled={disabled}
          conversations={conversations}
          label={label}
          {...(plugsLink?.plug === undefined ? {} : { initialPlug: plugsLink.plug })}
          {...(plugsLink?.notice === undefined ? {} : { oauthNotice: plugsLink.notice })}
        />
      ) : null;
    case "browser":
      // Mounted only while shown: mounting it reads the browser's status and this month's hours.
      return browser ? <SettingsBrowserSection disabled={disabled} /> : null;
    case "computers":
      // Mounted only while shown: mounting it reads the PCs' status.
      return computers === undefined ? null : (
        <SettingsComputersSection
          disabled={disabled}
          conversations={conversations}
          label={label}
          toolGroups={computers.toolGroups}
          {...(pairingCode === undefined ? {} : { initialCode: pairingCode })}
        />
      );
    case "usage":
      // Mounted only while shown: mounting it reads the usage, which asks providers over HTTP.
      return usage === undefined ? null : <SettingsUsageSection {...usage} disabled={disabled} />;
    case "diagnostics":
      // Mounted only while shown: leaving it (another section, Close) unsubscribes the live tail.
      return diagnostics === undefined ? null : (
        <DiagnosticsSection
          diag={diagnostics.diag}
          disabled={disabled}
          onSubscribe={diagnostics.onSubscribe}
          onUnsubscribe={diagnostics.onUnsubscribe}
          onAskMiPi={diagnostics.onAskMiPi}
        />
      );
    case "archived":
      return (
        <ArchivedSection
          entries={archivedEntries(conversations)}
          disabled={disabled}
          onOpen={onOpen}
          onRestore={onRestore}
        />
      );
    default: {
      const _: never = section;
      return _;
    }
  }
}

const statusWords: Readonly<Record<ConnectionStatus, string>> = {
  connected: "Connected",
  connecting: "Connecting",
  failed: "Not connected",
};

/** MiPi itself: its mark, its name, whether this screen is connected to it, and the build. */
function AppCard({ status }: { readonly status: ConnectionStatus }) {
  return (
    <div className="ui-group" role="group" aria-label="MiPi">
      <div className="ui-row ui-row--plain settings-app-row">
        <span className="settings-app-mark">
          <MiPiMark />
        </span>
        <span className="ui-row-text">
          <span className="ui-row-title settings-app-name">MiPi</span>
          <small className="ui-row-detail">
            {statusWords[status]} · {MIPI_VERSION}
          </small>
        </span>
      </div>
    </div>
  );
}

const THEME_NOTE = (device: string) =>
  `Each device keeps its own theme. System follows this ${device}'s light or dark setting.`;

function ThemeChoiceRow() {
  const theme = useTheme();
  return (
    <ChoiceRow
      icon={ICONS.theme}
      title="Theme"
      value={theme}
      onChange={(choiceValue) => {
        const next = THEME_CHOICES.find((choice) => choice === choiceValue);
        if (next !== undefined) setTheme(next);
      }}
      options={THEME_CHOICES.map((choice) => ({ value: choice, label: THEME_LABELS[choice] }))}
    />
  );
}

/** Settings → General (MIPI-130): MiPi itself, the theme, then notifications where the agent offers Web Push. */
export function GeneralSection({
  models,
  status,
  phone,
  push = false,
  disabled = false,
}: {
  readonly status: ConnectionStatus;
  readonly phone: boolean;
  readonly models?: ModelsProps;
  /** The agent advertises `web.push` (MIPI-134): then the Notifications group shows. */
  readonly push?: boolean;
  readonly disabled?: boolean;
}) {
  const theme = useTheme();
  return (
    <Page title="General">
      <AppCard status={status} />
      {!phone && <ProfileSettings models={models} disabled={disabled} />}
      <Group caption="Appearance" footnote={THEME_NOTE("device")}>
        {phone ? (
          <ThemeChoiceRow />
        ) : (
          <InfoRow icon={ICONS.theme} title="Theme">
            <Segmented<ThemeChoice>
              label="Theme"
              value={theme}
              options={THEME_CHOICES.map((id) => ({ id, label: THEME_LABELS[id] }))}
              onChange={setTheme}
            />
          </InfoRow>
        )}
      </Group>
      {push ? <NotificationsGroup disabled={disabled} /> : null}
    </Page>
  );
}

/** The phone's Settings list: MiPi, the sections with a word on each, and the theme. */
function SettingsRoot({
  sections,
  status,
  models,
  vaultCount,
  usage,
  archived,
  onPick,
}: {
  readonly sections: readonly {
    readonly id: SettingsSection;
    readonly label: string;
    readonly icon: string;
  }[];
  readonly status: ConnectionStatus;
  readonly models: ModelsProps | undefined;
  readonly vaultCount: number | undefined;
  readonly usage: UsageProps | undefined;
  readonly archived: number;
  readonly onPick: (id: SettingsSection) => void;
}) {
  // The providers listed are the ones turned on (`models-settings.ts`); a failing one is a problem.
  const problems = (models?.options?.providers ?? []).filter(
    ({ connection }) => connection?.state === "error",
  ).length;
  const value = (id: SettingsSection): string | undefined => {
    switch (id) {
      case "models":
        return problems === 0 ? undefined : problems === 1 ? "1 problem" : `${problems} problems`;
      case "vault":
        return vaultCount?.toString();
      case "usage":
        return usage?.usage === undefined ? undefined : `${formatCost(usage.usage.spent)} today`;
      case "archived":
        return archived === 0 ? undefined : archived.toString();
      case "general":
      case "diagnostics":
      case "plugs":
      case "browser":
      case "computers":
        return undefined;
      default: {
        const _: never = id;
        return _;
      }
    }
  };
  return (
    <>
      <AppCard status={status} />
      <Group label="Sections">
        {sections.map(({ id, label, icon }) => (
          <NavRow
            key={id}
            icon={icon}
            title={label}
            value={value(id)}
            valueTone={id === "models" && problems > 0 ? "danger" : undefined}
            onClick={() => onPick(id)}
          />
        ))}
      </Group>
      <Group label="Appearance" footnote={THEME_NOTE("phone")}>
        <ThemeChoiceRow />
      </Group>
    </>
  );
}

const archivedDate = (at: number | undefined): string =>
  at === undefined
    ? ""
    : new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });

const entryName = ({ summary, kind }: ArchivedEntry): string =>
  summary.name ??
  (kind === "earlier" ? (summary.title ?? `Chat ${summary.id}`) : `Conversation ${summary.id}`);

const kindLabel = {
  bot: "Bot",
  cobot: "Cobot",
  chat: "Side chat",
  earlier: "Chat from before bots",
} as const;

/** An archived entry's second line: what it is, then when it was archived or what must come back first. */
export function archivedDetail(entry: ArchivedEntry): string {
  const name = entryName(entry);
  return [
    kindLabel[entry.kind],
    entry.detail === undefined || entry.detail === name ? undefined : entry.detail,
    entry.restoreHint ??
      (entry.kind === "earlier"
        ? "comes back as a side chat"
        : `archived ${archivedDate(entry.summary.archivedAt)}`),
  ]
    .filter((part) => part !== undefined && part !== "")
    .join(" · ");
}

function ArchivedSection({
  entries,
  disabled,
  onOpen,
  onRestore,
}: {
  readonly entries: readonly ArchivedEntry[];
  readonly disabled: boolean;
  readonly onOpen: (conversationId: number) => void;
  readonly onRestore: (conversationId: number) => void;
}) {
  return (
    <Page title="Archived">
      <section aria-labelledby="archived-heading" className="archived">
        <h3 id="archived-heading" className="visually-hidden">
          Archived
        </h3>
        <Footnote>
          Archived bots and chats keep everything but don't run. Open one to read it, or restore it.
          A chat from before bots comes back as a side chat. Deleting isn't possible yet.
        </Footnote>
        {entries.length === 0 ? (
          <div className="ui-group ui-group--plain settings-empty">Nothing is archived.</div>
        ) : (
          <ul className="ui-group archived-list">
            {entries.map((entry) => {
              const name = entryName(entry);
              return (
                <li
                  key={entry.summary.id}
                  className={`ui-row ui-row--plain archived-entry archived-entry--${entry.kind}`}
                  data-conversation={entry.summary.id}
                >
                  <button
                    type="button"
                    className="archived-open"
                    disabled={disabled}
                    aria-label={`Open ${name} read-only`}
                    title={archivedTime(entry.summary.archivedAt)}
                    onClick={() => onOpen(entry.summary.id)}
                  >
                    <span className="ui-row-text">
                      <span className="ui-row-title">{name}</span>
                      <small className="ui-row-detail">{archivedDetail(entry)}</small>
                    </span>
                  </button>
                  <Pill
                    disabled={disabled || entry.restoreHint !== undefined}
                    aria-label={`Restore ${name}`}
                    title={entry.restoreHint}
                    onClick={() => onRestore(entry.summary.id)}
                  >
                    Restore
                  </Pill>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </Page>
  );
}

const archivedTime = (at: number | undefined): string =>
  at === undefined ? "" : `Archived ${new Date(at).toLocaleString()}`;

/** General lives on the settings root on phones. */
function ProfileSettings({
  models,
  disabled,
}: {
  readonly models: ModelsProps | undefined;
  readonly disabled: boolean;
}) {
  const profile = models?.options?.ownerProfile;
  return models && profile ? (
    <OwnerGroup
      key={JSON.stringify(profile)}
      {...profile}
      disabled={disabled}
      onSave={models.actions.updateSettings}
    />
  ) : null;
}

function OwnerGroup({
  ownerName,
  timeZone,
  disabled,
  onSave,
}: {
  readonly ownerName: string;
  readonly timeZone: string;
  readonly disabled: boolean;
  readonly onSave: ModelsActions["updateSettings"];
}) {
  const [name, setName] = useState(ownerName);
  const [zone, setZone] = useState(timeZone);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = disabled || busy;
  async function save() {
    if (
      !normalizeUsername(name) ||
      Array.from(name.trim().normalize("NFKC")).length > MAX_USERNAME_CHARACTERS
    )
      return setError("Use a display name of 1–40 characters.");
    if (isReservedName(normalizeUsername(name)))
      return setError("MiPi uses that name for another sender. Choose another.");
    // The agent's own zone goes back as it is: this browser may not know it yet.
    const typed = zone.trim();
    if (typed !== timeZone && !knownZone(typed))
      return setError("Enter a time zone such as Europe/London.");
    const profile = {
      ownerName: normalizeUsername(name),
      timeZone: typed === timeZone ? timeZone : zoneName(typed),
    };
    setBusy(true);
    try {
      const result = await onSave({ ownerProfile: profile });
      setError(result.ok ? "" : result.message);
      // Show what was saved: when that equals the old profile, nothing else resets the fields.
      if (result.ok) {
        setName(profile.ownerName);
        setZone(profile.timeZone);
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <Group
      caption="Owner"
      footnote={
        error ? (
          <span role="alert">{error}</span>
        ) : (
          "Your name appears on new messages. Daily limits reset at midnight in this time zone."
        )
      }
    >
      <FieldRow label="Display name" htmlFor="owner-name">
        <input
          id="owner-name"
          disabled={locked}
          value={name}
          onChange={(e) => {
            setName(e.currentTarget.value);
            setError("");
          }}
        />
      </FieldRow>
      <FieldRow label="Time zone" htmlFor="owner-zone">
        <input
          id="owner-zone"
          disabled={locked}
          value={zone}
          autoCapitalize="none"
          spellCheck={false}
          onChange={(e) => {
            setZone(e.currentTarget.value);
            setError("");
          }}
        />
      </FieldRow>
      <ActionRow
        disabled={locked}
        onClick={() => {
          setZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
          setError("");
        }}
      >
        Use this device’s time zone
      </ActionRow>
      <ActionRow
        disabled={locked || (name === ownerName && zone === timeZone)}
        onClick={() => void save()}
      >
        {busy ? "Saving…" : "Save profile"}
      </ActionRow>
    </Group>
  );
}
