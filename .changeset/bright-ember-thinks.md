---
"mipi": patch
---

**Fixed:** Use published thinking levels and the advertised API when adding a model from discovery (MIPI-143). The OpenCode extension supplies a stable end-user identifier on its Muse Responses routes. A model that says it supports reasoning but lists no effort levels is now added with thinking on, and a custom provider keeps the API you set for it, whatever its model list advertises.

**Pi Durable:** Ledger L20 now prefers provider-published discovery facts to borrowed catalog defaults. L21 records the OpenCode Muse identity adapter.
