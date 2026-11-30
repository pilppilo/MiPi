---
"mipi": patch
---

COD-274: a real logo, and a better font for names.

**Added**

- MiPi has a logo: a white "Mi" with a lavender dot on the purple squircle. It is the favicon, the PNG, maskable and Apple touch icons, the mark beside the sidebar wordmark, and MiPi's own bot mark in the sidebar and chat header.
- Every other bot's mark shows the first letter of its name, in white or, on the light yellows and greens, a dark ink of the bot's own colour. Choosing shapes, letters and colours comes later (COD-275).

**Changed**

- The MiPi wordmark and bot names (sidebar, chat header, Workbench) use Manrope, bundled with the app (`@fontsource-variable/manrope`) and served from MiPi's own origin, so the CSP doesn't change. Body text keeps the system font.

**Pi Durable**

- No change.

**Migration**

- None.
