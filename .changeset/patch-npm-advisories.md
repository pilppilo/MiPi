---
"mipi": patch
---

**Fixed**

- Remove the vulnerable `cross-spawn` dependency chain by running `pnpm clean` with Node. Resolve transitive `ws` dependencies to a patched 8.x release.
