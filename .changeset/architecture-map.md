---
---

MIPI-103: An architecture map generated from the source, and `docs/architecture.md` for how a request travels.

**Added**

- `pnpm arch:map` (`scripts/arch-map.ts`, `scripts/arch.ts`) writes one self-contained page, `.arch-map/index.html` (ignored by git), drawn from the code. It has six views: the module map of `src/` areas and the imports between them, with forbidden imports in magenta; the flows from `docs/architecture.md`; the doors, extensions and tools by profile, with where each tool is registered; the Worker's paths and Durable Object calls, and where each protocol command and event is handled; every file with its doc comment, imports and importers; and the Pi Durable ledger with each entry's places in the code.
- Nothing in it is a hand-kept list: areas come from folders, tools from `src/extensions/profiles.ts` and their registered names, routes and calls from the Worker's code. A new door, extension, tool or ledger entry shows up with no change to the script. The same code writes the same bytes.
- The map also flags a profile tool that no file registers, and repeats the boundary checks.
- `docs/architecture.md`: the web, Telegram, relay, reminder, memory-pass and startup flows, and where to look first for common faults.

**Changed**

- Nothing that runs. The app, its data and `pnpm check` are unchanged.

**Fixed**

- The map encodes repository paths, escapes link attributes, accepts only HTTPS external links and skips symbolic links when scanning source files.

**Pi Durable**

- No version or ledger change. The map reads the ledger and its markers through `scripts/ledger.ts`.

**Migration**

- None.
