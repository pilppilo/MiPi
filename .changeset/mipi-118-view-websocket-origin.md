---
"mipi": patch
---

MIPI-118: the browser's view connects on iPhone.

**Added**

- Nothing.

**Changed**

- Nothing.

**Fixed**

- The Workbench's Browser showed "Failed to connect to server" in Safari on iOS. The view's WebSocket was refused unless it carried `Sec-Fetch-Site: same-origin`, which browsers can leave out of WebSocket handshakes. A handshake is now judged by its `Origin`, which every browser sends and no page can set: it must be MiPi's own, and a `Sec-Fetch-Site` other than same-origin is still refused. The view's page and files still need `Sec-Fetch-Site: same-origin`.

**Pi Durable**

- No version or ledger change.

**Migration**

- None.
