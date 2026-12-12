/**
 * Settings → Browser (MIPI-118 PR 3b, PR 3c): the setup only. Which browser MiPi's browser tools use (off until the
 * owner picks one), the screen the next start draws on, and this month's container hours against the cap. Starting,
 * stopping, watching and taking over are in the Workbench's Browser (`WorkbenchBrowser.tsx`). Over `/api/browser`.
 */
import { type FormEvent, useEffect, useEffectEvent, useId, useState } from "react";
import type { BrowserScreenView, BrowserView } from "../lib/browser.ts";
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
import { browserHours } from "./browser-status.ts";
import { Page } from "./settings-nav.tsx";

const SCREENS: readonly { readonly value: BrowserScreenView; readonly label: string }[] = [
  { value: "desktop", label: "Desktop (1280×800)" },
  { value: "phone", label: "Phone (412×915)" },
];

export function SettingsBrowserSection({ disabled }: { readonly disabled: boolean }) {
  const [view, setView] = useState<BrowserView | undefined>();
  const [failure, setFailure] = useState<string | undefined>();
  const [busy, setBusy] = useState<"save" | "refresh" | "clear" | undefined>();
  const [hoursDraft, setHoursDraft] = useState("");
  const hoursId = useId();

  const show = (next: BrowserView): void => {
    setView(next);
    setHoursDraft(String(next.settings.hoursPerMonth));
  };

  /** Reads the setup and the meter; starts nothing and opens nothing. */
  const load = async (signal?: AbortSignal): Promise<void> => {
    const loaded = await browserApi.view(signal);
    if (signal?.aborted === true) return;
    show(loaded);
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

  const act = async (what: "save" | "refresh" | "clear", work: () => Promise<void>) => {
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
            : "MiPi's browser tools use this browser; open it from the Workbench. Off: MiPi asks before turning it on, and nothing starts or costs anything."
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
            : "The browser stops after 10 minutes with nothing to do, open in the Workbench or not. You're told at 80%."
        }
      >
        <Meter label="Browser hours used this month" percent={meter.percent} />
        <div className="usage-resets">
          {browserHours(meter.usedSeconds)} of {meter.limitHours} h used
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
      {view.backends.length > 0 && (
        <Group
          caption="Browser data"
          footnote="Clearing stops the cloud browser and removes its cookies and site data. Vault logins stay saved."
        >
          <div className="ui-row ui-row--plain">
            <Pill
              disabled={locked}
              onClick={() => {
                if (
                  window.confirm(
                    "Stop the cloud browser and clear its saved data? You’ll need to sign in to websites again.",
                  )
                )
                  void act("clear", async () => show(await browserApi.clearProfile()));
              }}
            >
              {busy === "clear" ? "Clearing…" : "Clear saved browser data"}
            </Pill>
          </div>
        </Group>
      )}
    </Page>
  );
}
