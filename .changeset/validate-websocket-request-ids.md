---
"mipi": patch
---

**Fixed**

- WebSocket request IDs reject NUL and unpaired UTF-16 surrogates before the command can write a receipt.
