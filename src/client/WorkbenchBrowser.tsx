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

/** How often the panel looks again while it is open: a start coming up, the agent handing back, an idle stop. */
export const BROWSER_POLL_MS = 15_000;

type Busy = "start" | "stop" | "takeover" | "done" | "cancel" | "refresh";

export interface WorkbenchBrowserProps {
  /** The `browser_ask_owner` cards waiting in this bot's conversations, oldest first. */
  readonly requests: readonly ApprovalSummary[];
  readonly disabled: boolean;
  /** Opens Settings, for turning the browser on or choosing it. */
  readonly onOpenSettings?: () => void;
}

const SCREEN_RATIO = { desktop: "1280 / 800", phone: "412 / 915" } as const;

export function WorkbenchBrowser({ requests, disabled, onOpenSettings }: WorkbenchBrowserProps) {
  const [view, setView] = useState<BrowserView | undefined>();
  const [viewerUrl, setViewerUrl] = useState<string | undefined>();
  const [failure, setFailure] = useState<string | undefined>();
  const [busy, setBusy] = useState<Busy | undefined>();
  const request = requests.find(({ browserRequest }) => browserRequest?.kind === "takeover");
  /**
   * Counts every read and every action. A read that started before a newer one, or before Take over, Done, Start or
   * Stop, drops its answer: it would show the browser as it was (read-only again, or still stopped).
   */
  const sequence = useRef(0);
  /** Whether the viewer link shown now was given with input (taken over): a new one is asked for only on a change. */
  const viewerFor = useRef<boolean | undefined>(undefined);

  /** Reads the browser, then the viewer's link while it runs. Starts nothing. */
  const load = async (signal?: AbortSignal): Promise<void> => {
    const mine = ++sequence.current;
    // Read through a call: the signal can abort, or a newer read or action start, while a request is out.
    const aborted = (): boolean => signal?.aborted === true || mine !== sequence.current;
    const loaded = await browserApi.view(signal);
    if (aborted()) return;
    setView(loaded);
    if (loaded.status.kind !== "running" || !loaded.status.ready) {
      showViewer(undefined, undefined);
      return;
    }
    // The link shown still fits (the same browser, still watched or still taken over): asking again would only cost
    // the agent and the sandbox another round.
    if (viewerFor.current === loaded.takeover.active) return;
    try {
      const { liveViewUrl } = await browserApi.liveView();
      if (!aborted()) showViewer(liveViewUrl, loaded.takeover.active);
    } catch {
      // Stopped in between, or out of hours: the next look shows why.
      if (!aborted()) showViewer(undefined, undefined);
    }
  };

  /** Shows a viewer link, remembering whether it was given with input (undefined when there is none). */
  const showViewer = (url: string | undefined, takenOver: boolean | undefined): void => {
    viewerFor.current = url === undefined ? undefined : takenOver;
    setViewerUrl(url);
  };
  // Not while an action runs: its own answer says what the browser is now.
  const look = useEffectEvent(async (signal: AbortSignal) => {
    if (busy !== undefined) return;
    await load(signal).catch((error: unknown) => {
      if (!signal.aborted) setFailure(error instanceof Error ? error.message : String(error));
    });
  });

  // On open, whenever a "needs you" card comes or goes, and every so often while open.
  const requestKey = requests.map(({ id }) => id).join(",");
  useEffect(() => {
    const controller = new AbortController();
    void look(controller.signal);
    const timer = window.setInterval(() => void look(controller.signal), BROWSER_POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [requestKey]);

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
    showViewer(started.liveViewUrl, started.view.takeover.active);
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
      onClick={() => void act("refresh", () => load())}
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

      {running && status.ready && viewerUrl !== undefined ? (
        <>
          <div
            className={`workbench-browser-control${takenOver ? " workbench-browser-control--yours" : ""}`}
          >
            <span className="workbench-browser-control-text">
              {takenOver ? "You're in control" : "Watching · read-only"}
            </span>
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
              key={viewerUrl}
              title="Browser"
              src={viewerUrl}
              referrerPolicy="no-referrer"
              allow="clipboard-read; clipboard-write"
            />
          </div>
        </>
      ) : null}
    </section>
  );
}
