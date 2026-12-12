# Notifications (Web Push)

When MiPi isn't open on your screen, it can alert your devices (MIPI-134): a reminder that answered, an update from a
bot (such as a finished sign-in), a request waiting for your approval, and caps or limits being reached. Telegram, if
set up, still gets its messages as before; Web Push is an alert on top, never a copy of them.

## What a notification says

Only which bot and what kind of thing happened: **Reminder from Garden**, **Update from MiPi**, **Bank bot needs your
approval**, **Daily run cap reached**. Never what the bot said, a secret's name, an address or a tool's arguments: a
notification shows on a lock screen and passes through your browser vendor's push service. Tap it to open MiPi at that
chat.

A tab counts as watching only while it is on screen. A hidden tab, or none open, means alerts go out.

Ordinary replies in a web chat don't alert yet: they come in a follow-up.

## Set it up on a lane

1. Make a key pair for the lane: `pnpm vapid:keys`. Use a different pair for staging and production.
2. In GitHub, **Settings → Environments →** the lane (`staging` or `production`):
   - **Add environment secret** `VAPID_PRIVATE_KEY`: the private key.
   - **Add environment variable** `VAPID_PUBLIC_KEY`: the public key.
   - **Add environment variable** `VAPID_SUBJECT`: how a push service can reach you, such as `mailto:you@example.com`.
3. Deploy the lane. The deploy refuses a half-set lane (one or two of the three). Removing the private key later turns
   Web Push off on the next deploy.

With all three valid, MiPi advertises `web.push` and **Settings → General** shows **Notifications**. A malformed or
mismatched pair leaves it off and logs `web_push.config_invalid` in Diagnostics, without the key.

Changing a lane's keys makes every subscribed device stop receiving: turn notifications on again on each device.

## Turn it on on a device

**Settings → General → Notifications → Push notifications on this device.** The browser asks for permission once.
**Send test notification** checks it, and **Devices** lists every subscribed device with **Remove**.

- **iPhone and iPad:** Web Push works only for MiPi added to the Home Screen (Share, then **Add to Home Screen**), opened
  from there.
- **Blocked:** if you said no to the browser's prompt, allow notifications for MiPi in the browser's site settings.

## How it works

- The door (`src/doors/web-push/`) is alert-only: core gives it a redacted summary (`Delivery.notify`), it queues one
  notification per device in its outbox, and its runtime sends each one encrypted for that device (RFC 8291) and signed
  as MiPi (VAPID, RFC 8292).
- A push address must be https, a public host, and never MiPi's own, checked when saved and before every send; MiPi
  never follows a redirect. At most 16 devices.
- A push service that says a device is gone (404, 410) has it removed. A busy one (429, 5xx) is tried again after its
  `Retry-After` (at most an hour) or a backoff, up to five times, and never after a day.
