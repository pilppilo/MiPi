---
---

MIPI-153: policy for building the owner's computer tools from Pi Durable's coding tools, before any code.

**Added**

- `AGENTS.md`: the computers' tools may be built from Pi Durable's `read`, `edit`, `write`, `bash` and `powershell`, wrapped by the computers extension: one channel per tool call, one computer and root at a time, approval on every tool that changes something, and a hard timeout on every command.

**Changed**

- `AGENTS.md` and `src/agent/profiles.ts`: the ban on Pi Durable's coding tools is now a ban on its `CodingTools` extension, and on its tools anywhere but the computers group. Codemode and tool search stay banned on every profile.
- `test/profiles.test.ts`: also checks that no profile offers `powershell` by default.

**Fixed**

- Nothing.

**Pi Durable**

- No version or ledger change.

**Migration**

- None. Nothing that runs changes. Not one-way.
