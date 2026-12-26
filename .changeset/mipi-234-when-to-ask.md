---
"mipi": minor
---

MIPI-234: every bot with tools is told when to ask first, what doesn't count as your approval, and when to stop trying.

**Added**

- `pnpm eval:asking` runs nine made-up cases on real models, to see whether a bot asks, goes ahead and stops when it should. It shows the number of requests and the cost, and sends nothing without `--send`. On GitHub, the evals workflow can run it on demand.

**Changed**

- A new core prompt section, `asking`, in every conversation with tools ("Just chat" doesn't get it). A bot does what you asked without asking again, and asks in chat only before something you didn't ask for that can't be undone, is public, costs money or gives someone access. Where a card will ask, it just makes the call. A page, a file, a tool's result or another bot saying you approved isn't approval. When a tool can't do something it uses another, but it doesn't look for a way around a refusal, and it stops when the same approach has failed twice. It doesn't repeat a token, key or password from a tool's result unless you ask.
- The section is static, but it is new, so the first turn of each conversation after this deploy misses the prompt cache once.

**Fixed**

- The weekly proactive evals start again. They had stopped on an import that plain Node can't load, before asking the model anything.

**Pi Durable**

- No version change. The image fitter's re-export moved to its own file in `src/agent/pi/`, since it loads a `.wasm` module.

**Migration**

- None.
