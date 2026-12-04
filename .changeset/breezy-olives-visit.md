---
"mipi": patch
---

MIPI-106: a temporary admin probe that asks whether edX accepts a plain-request login from a Worker.

**Added**

- `POST /api/admin/probe/edx-login` (admin only). It runs edX's two login steps from the Worker with a made-up `@example.invalid` account: `GET /csrf/api/v1/token`, then `POST /api/user/v2/account/login_session/` with the CSRF token. It reports statuses, header and cookie names, JSON keys, edX's `error_code`, an HTML title and challenge signals, plus a one-line verdict (reachable, blocked or inconclusive). It never reports a cookie, token or password value, and writes nothing.
- The `login-probe` workflow (run by hand, staging by default) and `scripts/login-probe.ts` call it with the lane's admin credentials and put the report in the run summary.

Both are removed when the site-login feature lands.

**Pi Durable**

- None.

**Migration**

- None.
