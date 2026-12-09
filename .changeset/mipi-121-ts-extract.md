---
---

MIPI-121: The architecture map, the boundary checks and the ledger check read the source with the TypeScript compiler instead of text patterns.

**Added**

- `scripts/ts-extract.ts`: one extractor on TypeScript 7's compiler (`typescript/unstable/sync`, the native `tsgo` binary). It reads imports, re-exports, `import()` and `import("…").Type` with the compiler's own module resolution; doc comments and `pi-ledger` markers from comments only; the door and extension lists through the checker; every `ToolRegistration` by the literal type of its `name`, through constants and spreads; `MipiAgent`'s methods and the Worker calls that reach them, through a stub or a port interface; `/api` routes; the `ClientCommand` and `ServerEvent` unions through named member types; and their `case` handlers. The files given are laid over the disk, so test fixtures and the real repo use the same parser.
- Anything it can't read is an error with `file:line`: an `import()` of an expression, a relative import that doesn't resolve, a tool name that isn't a constant, a list item it can't follow. `pnpm check`, `pnpm ledger` and `pnpm arch:map` refuse to run on such a tree, and `pnpm arch:map` also refuses a profile tool that no `ToolRegistration` names.
- Node tests for the extractor, the boundary checks and the map (`test/ts-extract.node.ts`, `test/boundaries.node.ts`, `test/arch-map.node.ts`), including a check on the real repo. `pnpm test` runs them before Vitest; workerd can't start the compiler binary.

**Changed**

- Nothing that runs. `pnpm check` (`scripts/check-boundaries.ts`, `scripts/ledger-cli.ts`) and `pnpm arch:map` share one extraction of `src/`, `scripts/` and `test/`, so they can't disagree. Compared with the text scanner on main: the map now lists the `command.result` server event, the `@noble/hashes` dynamic import, and each tool at its registration instead of its name constant; it no longer reads `/api` paths or ledger markers from comments and strings. The full comparison is on MIPI-121.
- Ledger markers are read from `.ts` and `.tsx` files only. No `.css` or `.jsonc` file carries one.

**Fixed**

- An import, `case` label, `redirect: "error"` or `pi-ledger` marker written in a comment or a string is no longer read as code, so tests no longer need to disguise their examples.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. The checks now depend on `typescript/unstable/*`, which can change between TypeScript releases like Pi Durable does. A TypeScript upgrade that breaks it fails `pnpm check` and the node tests first.
