---
"mipi": patch
---

MIPI-127: every Manrope subset loads from MiPi's own origin.

**Fixed**

- The build inlined one small Manrope subset as a `data:` URL, which the CSP blocks, so every load logged a console error. Fonts now stay files. The CSP is unchanged, and `pnpm check` fails if a font is inlined again.

**Pi Durable**

- None.

**Migration**

- None.
