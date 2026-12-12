/**
 * The Workbench's Browser (MIPI-118 PR 3c): where the owner watches MiPi's cloud browser and works in it. All of the
 * browser's operation is here: Start and Stop, watching (view-only), Take over and Done, and the "needs you" bar when
 * `browser_ask_owner` waits for the owner. Settings → Browser keeps only the setup. Over `/api/browser`.
 *
 * The viewer's link comes only from the answers that carry it (`live-view`, `start`, `takeover`, `release`) and lives
 * in this component's state: never stored, logged or put on the socket. It is view-only until the owner takes over,
 * and the server drops a watching viewer's input too.
 */
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ApprovalSummary } from "../protocol.ts";
import type { BrowserRelease, BrowserStarted, BrowserView } from "../lib/browser.ts";
import { browserApi } from "./browser-api.ts";
import { browserHours, browserStatusText } from "./browser-status.ts";
import { Notice, Pill, PILL_ICONS } from "./settings-ui.tsx";
import { TOUCH_INPUT, useMedia } from "./useMedia.ts";
import { openViewerKeyboard } from "./viewer-keyboard.ts";

/** How often the panel looks again while it is open: a start coming up, the agent handing back, an idle stop. */
export const BROWSER_POLL_MS = 15_000;

type Busy = "start" | "stop" | "takeover" | "done" | "cancel" | "refresh";

export interface WorkbenchBrowserProps {
  /** The `browser_ask_owner` cards waiting in this bot's conversations, oldest first. */
  readonly requests: readonly ApprovalSummary[];
  readonly disabled: boolean;
  /** Opens Settings, for turning the browser on or choosing it. */
  readonly onOpenSettings?: () => void;
  /** Whether Settings is open over the Workbench: the panel looks again as it closes (the browser may be on now). */
  readonly settingsOpen?: boolean;
}

/** What a viewer link depends on: the backend, its current run and whether the owner has control. */
const viewerKey = (view: BrowserView): string =>
  `${view.settings.backend}:${view.status.kind === "running" ? (view.status.startedAt ?? "") : ""}:${view.takeover.active ? "input" : "watch"}`;

const SCREEN_RATIO = { desktop: "1280 / 800", phone: "412 / 915" } as const;

export function WorkbenchBrowser({
  requests,
  disabled,
  onOpenSettings,
  settingsOpen = false,
}: WorkbenchBrowserProps) {
  const [view, setView] = useState<BrowserView | undefined>();
  const [viewer, setViewer] = useState<{ url: string; generation: number }>();
  const [failure, setFailure] = useState<string | undefined>();
  const [busy, setBusy] = useState<Busy | undefined>();
  /** Set when the Keyboard button found nothing to press in the viewer. */
  const [keyboardMissing, setKeyboardMissing] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const touch = useMedia(TOUCH_INPUT);
  const request = requests.find(({ browserRequest }) => browserRequest?.kind === "takeover");
  /**
   * Counts every read and every action. A read that started before a newer one, or before Take over, Done, Start or
   * Stop, drops its answer: it would show the browser as it was (read-only again, or still stopped).
   */
  const sequence = useRef(0);
  /**
   * The browser, run and control mode of the current viewer. Polls request another link
   * only when that changes. Refresh always reconnects. Undefined while no link is shown.
   */
  const viewerFor = useRef<string | undefined>(undefined);
  /** The failure a look showed, so a later look that answers clears that one and not an action's. */
  const lookFailure = useRef<string | undefined>(undefined);

  /** Reads the browser, then the viewer's link while it runs. Starts nothing. */
  const load = async (signal?: AbortSignal, reconnect = false): Promise<boolean> => {
    const mine = ++sequence.current;
    // Read through a call: the signal can abort, or a newer read or action start, while a request is out.
    const aborted = (): boolean => signal?.aborted === true || mine !== sequence.current;
    const loaded = await browserApi.view(signal);
    if (aborted()) return false;
    setView(loaded);
    // A browser with no screen to watch has no link to ask for.
    const watchable = loaded.backends.some(
      ({ id, liveView }) => id === loaded.settings.backend && liveView,
    );
    if (loaded.status.kind !== "running" || !loaded.status.ready || !watchable) {
      showViewer(undefined, undefined);
      return true;
    }
    // The link shown still fits (the same browser, still watched or still taken over): asking again would only cost
    // the agent and the sandbox another round.
    const sameViewer = viewerFor.current === viewerKey(loaded);
    if (sameViewer && !reconnect) return true;
    // Keep the current controls during Refresh, but never show another run or control mode.
    if (!sameViewer) showViewer(undefined, undefined);
    try {
      const { liveViewUrl } = await browserApi.liveView();
      if (!aborted()) showViewer(liveViewUrl, loaded);
    } catch (error) {
      if (aborted()) return false;
      throw error;
    }
    return true;
  };

  /** Shows a viewer link, remembering what it was given for (`viewerKey`). */
  const showViewer = (url: string | undefined, given: BrowserView | undefined): void => {
    viewerFor.current = url === undefined || given === undefined ? undefined : viewerKey(given);
    // The viewer URL can be identical across runs. A fresh link needs a fresh connection.
    setViewer(url === undefined ? undefined : { url, generation: sequence.current });
    // A new viewer (taken over, handed back, stopped) starts without the last one's "not ready" hint.
    setKeyboardMissing(false);
  };
  // Not while an action runs: its own answer says what the browser is now.
  const look = useEffectEvent(async (signal: AbortSignal) => {
    if (busy !== undefined) return;
    // A look that answered clears what an earlier look failed with: the panel shows the browser as it is now. An
    // action's failure stays until the next action, since the action's own look follows it.
    await load(signal).then(
      (applied) => {
        if (applied) setFailure((shown) => (shown === lookFailure.current ? undefined : shown));
      },
      (error: unknown) => {
        if (signal.aborted) return;
        lookFailure.current = error instanceof Error ? error.message : String(error);
        setFailure(lookFailure.current);
      },
    );
  });

  // On open, whenever a "needs you" card comes or goes, when Settings closes, and every so often while open.
  const requestKey = requests.map(({ id }) => id).join(",");
  useEffect(() => {
    if (settingsOpen) return;
    const controller = new AbortController();
    void look(controller.signal);
    const timer = window.setInterval(() => void look(controller.signal), BROWSER_POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [requestKey, settingsOpen]);

  const act = async (what: Busy, work: () => Promise<void>): Promise<void> => {
    if (disabled || busy !== undefined) return;
    setBusy(what);
    setFailure(undefined);
    // A read already out now answers too late.
    sequence.current++;
    try {
      await work();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
      // What the browser is now, whatever failed.
      await load().catch(() => undefined);
    } finally {
      setBusy(undefined);
    }
  };

  const showStarted = (started: BrowserStarted): void => {
    setView(started.view);
    showViewer(started.liveViewUrl, started.view);
  };

  const release = (what: "done" | "cancel", answer: BrowserRelease) =>
    act(what, async () => showStarted(await browserApi.release(answer)));

  /** Done: hands the browser back, and tells the step that asked (if one did) that the owner finished. */
  const done = () =>
    release("done", request === undefined ? {} : { approvalId: request.id, decision: "approve" });

  const refresh = (
    <Pill
      icon={PILL_ICONS.refresh}
      disabled={disabled || busy !== undefined}
      onClick={() =>
        void act("refresh", async () => {
          await load(undefined, true);
        })
      }
    >
      {busy === "refresh" ? "Refreshing…" : "Refresh"}
    </Pill>
  );

  if (view === undefined) {
    return (
      <section className="workbench-browser" aria-label="Browser">
        {failure === undefined ? (
          <p className="workbench-empty" role="status">
            Loading the browser…
          </p>
        ) : (
          <Notice tone="danger" role="alert" action={refresh}>
            {failure}
          </Notice>
        )}
      </section>
    );
  }

  const status = view.status;
  const takenOver = view.takeover.active;
  const locked = disabled || busy !== undefined;
  const running = status.kind === "running";
  const ratio =
    SCREEN_RATIO[running && status.screen !== null ? status.screen : view.settings.screen];
  // Only with input, on a touch screen, and for a viewer that has a keyboard control.
  const viewerKeyboard = view.backends.find(({ id }) => id === view.settings.backend)?.keyboard;
  const keyboard =
    takenOver && viewerKeyboard !== undefined && touch ? (
      <Pill
        disabled={locked}
        onClick={() => setKeyboardMissing(!openViewerKeyboard(frame.current, viewerKeyboard))}
      >
        Keyboard
      </Pill>
    ) : null;

  const needsYou =
    request?.browserRequest?.kind === "takeover" ? (
      <div className="workbench-browser-needs" role="status">
        <span className="ui-dot ui-dot--waiting" aria-hidden="true" />
        <p className="workbench-browser-needs-text">
          <strong>MiPi needs you on {request.browserRequest.site}</strong>
          <span>{request.browserRequest.reason}</span>
        </p>
        <div className="workbench-browser-actions">
          {takenOver ? null : (
            <Pill
              primary
              disabled={locked || !running}
              onClick={() =>
                void act("takeover", async () => showStarted(await browserApi.takeOver()))
              }
            >
              {busy === "takeover" ? "Taking over…" : "Take over"}
            </Pill>
          )}
          {/* Before a take-over too: a step done elsewhere (a push to the phone, a link in an email) needs no input
              here, only Done. */}
          <Pill primary={takenOver} disabled={locked} onClick={() => void done()}>
            {busy === "done" ? "Handing back…" : "Done"}
          </Pill>
          <Pill
            disabled={locked}
            onClick={() => void release("cancel", { approvalId: request.id, decision: "deny" })}
          >
            {busy === "cancel" ? "Cancelling…" : "Cancel"}
          </Pill>
        </div>
      </div>
    ) : null;

  return (
    <section className="workbench-browser" aria-label="Browser">
      <div className="workbench-browser-bar">
        <p className="workbench-browser-status">
          <span
            className={`ui-dot ${running ? "ui-dot--live" : "ui-dot--off"}`}
            aria-hidden="true"
          />
          {browserStatusText(status)}
          <span className="workbench-browser-hours">
            {browserHours(view.meter.usedSeconds)} of {view.meter.limitHours} h this month
          </span>
        </p>
        <div className="workbench-browser-actions">
          {status.kind === "stopped" ? (
            <Pill
              primary
              disabled={locked || view.meter.overCap}
              onClick={() => void act("start", async () => showStarted(await browserApi.start()))}
            >
              {busy === "start" ? "Starting… (up to a minute)" : "Start"}
            </Pill>
          ) : null}
          {running ? (
            <Pill
              disabled={locked}
              onClick={() =>
                void act("stop", async () => {
                  setView(await browserApi.stop());
                  showViewer(undefined, undefined);
                })
              }
            >
              {busy === "stop" ? "Stopping…" : "Stop"}
            </Pill>
          ) : null}
          {refresh}
        </div>
      </div>

      {failure === undefined ? null : (
        <Notice tone="danger" role="alert">
          {failure}
        </Notice>
      )}

      {status.kind === "off" ? (
        <Notice
          action={
            onOpenSettings === undefined ? undefined : (
              <Pill onClick={onOpenSettings}>Open Settings</Pill>
            )
          }
        >
          The browser is off. Choose one in Settings → Browser, or MiPi asks when it needs it.
        </Notice>
      ) : status.kind === "unavailable" ? (
        <Notice>The browser chosen in Settings → Browser doesn't run on this MiPi.</Notice>
      ) : status.kind === "stopped" ? (
        <p className="workbench-empty">
          {view.meter.overCap
            ? "This month's browser hours are used. Raise the limit in Settings → Browser, or wait for the 1st."
            : "The browser is stopped. Start it here, or MiPi starts it when it needs it."}
        </p>
      ) : null}

      {needsYou}

      {running && !status.ready ? (
        <p className="workbench-empty" role="status">
          Starting the browser…
        </p>
      ) : null}

      {running &&
      status.ready &&
      viewer === undefined &&
      failure === undefined &&
      view.backends.some(({ id, liveView }) => id === view.settings.backend && liveView) ? (
        <p className="workbench-empty" role="status">
          Connecting to the browser…
        </p>
      ) : null}

      {running && status.ready && viewer !== undefined ? (
        <>
          <div
            className={`workbench-browser-control${takenOver ? " workbench-browser-control--yours" : ""}`}
          >
            <span className="workbench-browser-control-text">
              {takenOver ? "You're in control" : "Watching · read-only"}
              {keyboard !== null && keyboardMissing
                ? " · The viewer isn't ready for typing yet. Try Keyboard again in a moment."
                : null}
            </span>
            {keyboard}
            {/* With a "needs you" bar, its own Take over and Done are the ones to use. */}
            {request !== undefined ? null : takenOver ? (
              <Pill primary disabled={locked} onClick={() => void done()}>
                {busy === "done" ? "Handing back…" : "Done"}
              </Pill>
            ) : (
              <Pill
                disabled={locked}
                onClick={() =>
                  void act("takeover", async () => showStarted(await browserApi.takeOver()))
                }
              >
                {busy === "takeover" ? "Taking over…" : "Take over"}
              </Pill>
            )}
          </div>
          <div className="workbench-browser-frame" style={{ aspectRatio: ratio }}>
            <iframe
              ref={frame}
              key={viewer.generation}
              // The viewer reloaded (it reconnects on its own): an earlier "not ready" no longer holds.
              onLoad={() => setKeyboardMissing(false)}
              title="Browser"
              src={viewer.url}
              referrerPolicy="no-referrer"
              allow="clipboard-read; clipboard-write"
            />
          </div>
        </>
      ) : null}
    </section>
  );
}
