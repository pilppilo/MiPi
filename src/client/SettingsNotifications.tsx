/**
 * Settings → General → Notifications (MIPI-134), shown only while the agent advertises `web.push`: Web Push on this
 * device, a test notification, and the subscribed devices. A notification says only which bot and what kind of thing
 * happened (a reminder, an approval, a cap): never a message's words.
 */
import { useCallback, useEffect, useState } from "react";
import { webPlatform } from "./platform/web.ts";
import {
  applicationServerKey,
  deviceLabel,
  type PushConfig,
  pushApi,
  type PushSupport,
  pushSupport,
  THIS_DEVICE_KEY,
} from "./push-api.ts";
import { ActionRow, Footnote, Group, InfoRow, Notice, SwitchRow } from "./settings-ui.tsx";

const BELL = "M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0";

function currentSupport(): PushSupport {
  const standalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true;
  return pushSupport({
    serviceWorker: "serviceWorker" in navigator,
    pushManager: "PushManager" in window,
    notification: "Notification" in window,
    userAgent: navigator.userAgent,
    standalone,
  });
}

const when = (at: number): string =>
  new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });

export function NotificationsGroup({ disabled }: { readonly disabled: boolean }) {
  const [config, setConfig] = useState<PushConfig>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  const [thisDevice, setThisDevice] = useState<string | undefined>(() =>
    webPlatform.storage.get(THIS_DEVICE_KEY),
  );
  const support = currentSupport();
  const permission = support === "supported" ? Notification.permission : "default";

  const load = useCallback(async () => {
    try {
      setConfig(await pushApi.config());
      setError(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const on =
    thisDevice !== undefined && config?.subscriptions.some(({ id }) => id === thisDevice) === true;

  const run = async (work: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setNote(undefined);
    setError(undefined);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
      await load();
    }
  };

  const turnOn = () =>
    run(async () => {
      const key = config?.vapidPublicKey;
      if (key === undefined) throw new Error("Notifications are off on this MiPi.");
      if ((await Notification.requestPermission()) !== "granted") {
        throw new Error("Notifications are blocked for MiPi in this browser.");
      }
      const registration = await navigator.serviceWorker.ready;
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationServerKey(key),
        }));
      const device = await pushApi.subscribe(
        subscription.toJSON(),
        deviceLabel(navigator.userAgent),
      );
      webPlatform.storage.set(THIS_DEVICE_KEY, device.id);
      setThisDevice(device.id);
    });

  const turnOff = () =>
    run(async () => {
      const registration = await navigator.serviceWorker.ready;
      await (await registration.pushManager.getSubscription())?.unsubscribe();
      if (thisDevice !== undefined) await pushApi.remove(thisDevice).catch(() => undefined);
      webPlatform.storage.remove(THIS_DEVICE_KEY);
      setThisDevice(undefined);
    });

  const remove = (id: string) =>
    run(async () => {
      if (id === thisDevice) {
        await turnOffBrowser();
        webPlatform.storage.remove(THIS_DEVICE_KEY);
        setThisDevice(undefined);
      }
      await pushApi.remove(id);
    });

  const test = () =>
    run(async () => {
      const { devices } = await pushApi.test();
      setNote(`Sent to ${devices} ${devices === 1 ? "device" : "devices"}.`);
    });

  const hint =
    support === "install-first"
      ? "On iPhone and iPad, add MiPi to your Home Screen (Share, then Add to Home Screen) and open it from there to turn notifications on."
      : support === "unsupported"
        ? "This browser can't show notifications from MiPi."
        : permission === "denied"
          ? "Notifications are blocked for MiPi in this browser's site settings. Allow them there, then come back."
          : undefined;

  return (
    <>
      <Group
        caption="Notifications"
        footnote="When MiPi isn't open on screen, reminders, approvals and caps can alert this device. A notification names the bot, never what it said."
      >
        <SwitchRow
          icon={BELL}
          title="Push notifications on this device"
          {...(hint === undefined ? {} : { detail: hint })}
          checked={on}
          disabled={
            disabled ||
            busy ||
            config === undefined ||
            support !== "supported" ||
            permission === "denied"
          }
          onChange={(checked) => void (checked ? turnOn() : turnOff())}
        />
        <ActionRow
          disabled={disabled || busy || (config?.subscriptions.length ?? 0) === 0}
          onClick={() => void test()}
        >
          Send test notification
        </ActionRow>
      </Group>
      {note === undefined ? null : <Notice role="status">{note}</Notice>}
      {error === undefined ? null : (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      )}
      {config === undefined || config.subscriptions.length === 0 ? null : (
        <Group caption="Devices">
          {config.subscriptions.map((device) => (
            <InfoRow
              key={device.id}
              title={device.id === thisDevice ? `${device.label} (this device)` : device.label}
              detail={`Added ${when(device.createdAt)}${
                device.lastSuccessAt === undefined
                  ? ""
                  : ` · last sent ${when(device.lastSuccessAt)}`
              }`}
            >
              <button
                type="button"
                className="text-button"
                disabled={disabled || busy}
                onClick={() => void remove(device.id)}
              >
                Remove
              </button>
            </InfoRow>
          ))}
        </Group>
      )}
      {config === undefined && error === undefined ? (
        <Footnote>Loading notifications…</Footnote>
      ) : null}
    </>
  );
}

/** Unsubscribes this browser from push, if it is. */
async function turnOffBrowser(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.ready;
  await (await registration.pushManager.getSubscription())?.unsubscribe();
}
