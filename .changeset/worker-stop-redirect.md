---
"mipi": patch
---

MIPI-157 PR 3: Durable worker Stop and Redirect.

**Added**

- `stop_cobot_run` (MiPi and purpose bots, for their own cobots) and `stop_bot_run` (MiPi, for a purpose bot) stop work the caller handed the worker without archiving it: one assignment, running or queued, or everything with `all`. With several and none named, nothing stops and the caller gets the list, to ask which is meant. The caller's other assignments go on. Assignments the worker answers together in one run stop only together, also once they finished with one shared answer. The worker stays live, with its history, for new work, and a Stop never needs approval.
- Answers to stopped work are dropped, also one already waiting in the caller's own queue. A Stop for work that finished and was answered before stops nothing, and never touches another assignment's answer.
- `message_bot` and `message_cobot` take `mode: "redirect"` with `expectedAssignmentId`. It cancels that assignment, then starts the new text as a fresh assignment, whose ID the tool returns. It goes through the same untrusted-content gate and egress lock as any message.
- A Stop or Redirect is one durable record, keyed by the tool call. A restart at any step, or a pause, finishes it once (`RunControl.resume()`). A retried call never aborts work that started after it, and never admits the replacement twice. A Redirect overtaken by a newer Stop or Redirect, whose worker was archived first, or whose replacement the worker's queue refused, never starts it, then or later, and the tool says so instead of promising a reply. One worker's failure never holds up another's Stop.

**Changed**

- Each assignment a parent hands a worker carries the epoch it was admitted under, and so does its answer. Answer settlement and reply delivery drop an answer from before the parent's latest Stop or Redirect, including one that was already queued for delivery or survived a restart.
- Only the parent's own queued work is withdrawn. Everything else queued on the worker stays, whichever door it came through, and starts again after the Stop.
- A steer is refused once its assignment was stopped or redirected, even while the worker's run is still ending.
- A caller-supplied `assignmentId` is trimmed, like a steer's target, and a blank one is refused.
- A steer's result says it steered, and its approval card names a cobot as one.

**Pi Durable**

- No version change (1.10.0). Ledger: L12, L18 and L19 now also describe worker Stop and Redirect (epochs, withdrawing a parent's queued inputs, keeping everyone else's through the abort, and the empty write after a worker Stop). No new entry.

**Migration**

- New optional documents `app.worker-control` and `app.worker-epochs`, and new optional fields on pending bot work and bot replies. An older build ignores them. Not one-way.
