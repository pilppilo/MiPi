/**
 * Settings → Browser (MIPI-118 PR 3b): which browser MiPi's browser tools use (off until the owner picks one), the
 * screen the next start draws on, this month's container hours against the cap, and the browser itself: start, stop
 * and open its Live View. Over `/api/browser` (`browser-api.ts`).
 */
import { type FormEvent, useEffect, useEffectEvent, useId, useState } from "react";
import type { BrowserScreenView, BrowserStatusView, BrowserView } from "../lib/browser.ts";
import { browserApi, type BrowserSettingsChange } from "./browser-api.ts";
import {
  ChoiceRow,
  FieldRow,
  Footnote,
  Group,
  InfoRow,
  Meter,
  Notice,
  Pill,
  PILL_ICONS,
} from "./settings-ui.tsx";
import { Page } from "./settings-nav.tsx";

const SCREENS: readonly { readonly value: BrowserScreenView; readonly label: string }[] = [
  { value: "desktop", label: "Desktop (1280×800)" },
  { value: "phone", label: "Phone (412×915)" },
];

const hours = (seconds: number): string => (seconds / 3600).toFixed(1);

function statusText(status: BrowserStatusView): string {
  switch (status.kind) {
    case "off":
      return "Off";
    case "unavailable":
      return "Not available here";
    case "stopped":
      return "Stopped";
    case "running":
      return status.ready
        ? `Running${status.screen === null ? "" : ` · ${status.screen}`}`
        : "Starting…";
    default: {
      const _: never = status;
      return _;
    }
  }
}

export function SettingsBrowserSection({ disabled }: { readonly disabled: boolean }) {
  const [view, setView] = useState<BrowserView | undefined>();
  const [liveViewUrl, setLiveViewUrl] = useState<string | undefined>();
  const [failure, setFailure] = useState<string | undefined>();
  const [busy, setBusy] = useState<"start" | "stop" | "save" | "refresh" | undefined>();
  const [hoursDraft, setHoursDraft] = useState("");
  const hoursId = useId();

  const show = (next: BrowserView): void => {
    setView(next);
    setHoursDraft(String(next.settings.hoursPerMonth));
    if (next.status.kind !== "running") setLiveViewUrl(undefined);
  };

  /**
   * Reads the view, then the Live View link of a browser already running (one MiPi started from chat), without
   * starting anything. The browser can stop in between: then there is no link, and the status is read again.
   */
  const load = async (signal?: AbortSignal): Promise<void> => {
    const loaded = await browserApi.view(signal);
    if (signal?.aborted === true) return;
    show(loaded);
    if (loaded.status.kind !== "running" || !loaded.status.ready) return;
    try {
      setLiveViewUrl((await browserApi.liveView()).liveViewUrl);
    } catch {
      setLiveViewUrl(undefined);
      show(await browserApi.view(signal));
    }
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

  const act = async (what: "start" | "stop" | "save" | "refresh", work: () => Promise<void>) => {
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

  const save = (change: BrowserSettingsChange) =>
    act("save", async () => show(await browserApi.update(change)));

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
      <Page title="Browser" actions={refresh}>
        {failure === undefined ? (
          <div className="ui-group ui-group--plain settings-empty" role="status">
            Loading the browser…
          </div>
        ) : (
          <Notice tone="danger" role="alert">
            {failure}
          </Notice>
        )}
      </Page>
    );
  }

  const off = view.settings.backend === "off";
  const running = view.status.kind === "running";
  const locked = disabled || busy !== undefined;
  const { meter } = view;

  const saveHours = (event: FormEvent) => {
    event.preventDefault();
    const value = Number(hoursDraft);
    if (!Number.isInteger(value) || value < 1 || value > 744) {
      setFailure("Choose whole hours from 1 to 744.");
      return;
    }
    if (value !== view.settings.hoursPerMonth) void save({ hoursPerMonth: value });
  };

  return (
    <Page title="Browser" actions={refresh}>
      {failure === undefined ? null : (
        <Notice tone="danger" role="alert">
          {failure}
        </Notice>
      )}
      <Group
        caption="Browser"
        footnote={
          view.backends.length === 0
            ? "No browser is set up on this MiPi. MiPi reads pages with web_fetch instead."
            : "MiPi's browser tools use this browser. Off: they refuse, and nothing starts or costs anything."
        }
      >
        {view.backends.length === 0 ? (
          <InfoRow title="Browser" value="Not available" />
        ) : (
          <ChoiceRow
            title="Browser"
            value={view.settings.backend}
            disabled={locked}
            onChange={(backend) => void save({ backend })}
            options={[
              { value: "off", label: "Off" },
              ...view.backends.map(({ id, label }) => ({ value: id, label })),
            ]}
          />
        )}
        <ChoiceRow
          title="Screen"
          value={view.settings.screen}
          disabled={locked}
          onChange={(screen) => {
            const next = SCREENS.find((choice) => choice.value === screen);
            if (next !== undefined) void save({ screen: next.value });
          }}
          options={SCREENS}
        />
      </Group>
      <Footnote>The screen size applies the next time the browser starts.</Footnote>

      <Group
        caption="This month (UTC)"
        plain
        footnote={
          meter.overCap
            ? "This month's hours are used: the browser stays off until the 1st, or until you raise the limit."
            : "The browser stops after 10 minutes with nothing to do, Live View open or not. You're told at 80%."
        }
      >
        <Meter label="Browser hours used this month" percent={meter.percent} />
        <div className="usage-resets">
          {hours(meter.usedSeconds)} of {meter.limitHours} h used
        </div>
      </Group>
      <form onSubmit={saveHours}>
        <Group label="Monthly limit">
          <FieldRow label="Hours a month" htmlFor={hoursId}>
            <input
              id={hoursId}
              type="number"
              inputMode="numeric"
              min={1}
              max={744}
              step={1}
              value={hoursDraft}
              disabled={locked}
              onChange={(event) => setHoursDraft(event.target.value)}
            />
          </FieldRow>
          {hoursDraft === String(view.settings.hoursPerMonth) ? null : (
            <div className="ui-row ui-row--plain">
              <Pill primary type="submit" disabled={locked}>
                {busy === "save" ? "Saving…" : "Save limit"}
              </Pill>
            </div>
          )}
        </Group>
      </form>

      {off || view.status.kind === "unavailable" ? null : (
        <Group caption="Now" footnote="The Live View link opens only while the browser runs.">
          <InfoRow title="Status" value={statusText(view.status)} />
          <div className="ui-row ui-row--plain">
            {running ? (
              <Pill
                disabled={locked}
                onClick={() => void act("stop", async () => show(await browserApi.stop()))}
              >
                {busy === "stop" ? "Stopping…" : "Stop"}
              </Pill>
            ) : (
              <Pill
                primary
                disabled={locked || meter.overCap}
                onClick={() =>
                  void act("start", async () => {
                    const started = await browserApi.start();
                    show(started.view);
                    setLiveViewUrl(started.liveViewUrl);
                  })
                }
              >
                {busy === "start" ? "Starting… (up to a minute)" : "Start"}
              </Pill>
            )}
            {running && liveViewUrl !== undefined ? (
              <a className="ui-pill" href={liveViewUrl} target="_blank" rel="noopener noreferrer">
                <span className="ui-pill-text">Open Live View</span>
              </a>
            ) : null}
          </div>
        </Group>
      )}
    </Page>
  );
}
