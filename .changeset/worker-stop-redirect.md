---
"mipi": patch
---

MIPI-157 PR 3: Durable worker Stop and Redirect.

**Added**

- `stop_cobot_run` (MiPi and purpose bots, for their own cobots) and `stop_bot_run` (MiPi, for a purpose bot) stop the work the caller handed the worker without archiving it. The worker's run is cancelled while it still runs that work, and what the caller queued behind it is withdrawn. Answers to the cancelled work are dropped. The worker stays live, with its history, for new work. An optional `expectedAssignmentId` stops nothing if the worker has moved on to the caller's next assignment; a blank one is refused, never read as "stop everything".
- `message_bot` and `message_cobot` take `mode: "redirect"` with `expectedAssignmentId`. It cancels the assignment and what the caller queued behind it, then starts the new text as a fresh assignment, whose ID the tool returns. It goes through the same untrusted-content gate and egress lock as any message.
- A Stop or Redirect is one durable record, keyed by the tool call. A restart at any step, or a pause, finishes it once (`RunControl.resume()`). A retried call never aborts work that started after it, and never admits the replacement twice. A Redirect overtaken by a newer Stop or Redirect, or whose worker was archived first, never starts its replacement, and the tool says so instead of promising a reply.

**Changed**

- Each assignment a parent hands a worker carries the epoch it was admitted under, and so does its answer. Answer settlement and reply delivery drop an answer from before the parent's latest Stop or Redirect, including one that was already queued for delivery or survived a restart.
- Only the parent's own queued work is withdrawn. A Telegram message, a relay request, a reminder or another sender's work queued on the worker stays, and starts again after the Stop.
- A caller-supplied `assignmentId` is trimmed, like a steer's target.

**Pi Durable**

- No version change (1.10.0). Ledger: L12, L18 and L19 now also describe worker Stop and Redirect (epochs, withdrawing a parent's queued inputs, and the empty write after a worker Stop). No new entry.

**Migration**

- New optional documents `app.worker-control` and `app.worker-epochs`, and new optional fields on pending bot work and bot replies. An older build ignores them. Not one-way.
