---
"mipi": minor
---

MIPI-154: plugs get a data trust (Outside, My service, Public results only), so an allowed tool runs between the owner's own services without a card, while the private-data lock still guards everything that leaves them.

**Added**

- Settings → Plugs → **Data trust**: **Outside** (the default), **My service** or **Public results only**. A plug set to My service may take what the chat read from the owner's other services set to My service, without asking; data still never goes to an outside or public plug, `web_fetch`, web search or the browser without a card. A plug set to Public results only (Exa) is still untrusted content, but reading it no longer locks the chat.
- Setting a plug to My service, or letting a trusted plug's new tools run, asks the owner to confirm first, listing what runs without asking. For GitHub it offers **Set write / publishing tools to Ask first** (ticked). A refresh's review flags a new allowed publishing tool and offers the same.
- The directory suggests a trust: My service for Linear, GitHub, Plane and Cloudflare, Public results only for Exa. Every plug still starts Outside.
- Approval cards from `plug_call` say why they ask, with one reason, most serious first: an external turn, data going outside, data that can't be shared, the Vault's own setting, then the tool's Ask first. The reason travels as `reasonCode` on `ApprovalSummary` (optional; older clients ignore it).
- `GET /api/plugs` counts each plug's tools by setting (`toolCounts`), and the row shows the trust (Yours, Public) beside an honest summary such as "Allowed · 2 ask first". A blocked tool is never counted as allowed.

**Changed**

- The private-data lock (MIPI-119) records where each host's data came from. Vault secrets and logins stay locked to their own host, even when a plug of the owner's runs on the same host. A plug's answer is recorded with its trust when it arrives: trusting a plug later frees nothing a chat already read, and untrusting, moving or removing it locks its data again at once. Bot messages, bot replies, forks and history search carry the provenance on.
- Reminders and a plug sign-in's return are registered as the owner's own automation (`owner-automated`). On those turns an allowed tool on the owner's services runs, and a call that would cross a trust boundary asks (with the usual notice) instead of being refused. The relay, another bot, and any input whose registration names no authority count as external: they may only ask, on one of the owner's services holding only the owner's services' data, and are refused otherwise. Vault reads, web tools, the browser and plug management still treat every turn the owner didn't type as before.
- `plug_list` marks each tool by the same decision `plug_call` makes, a Vault sign-in set to Always ask included: "(asks the owner: …)" or "(refused on this turn: …)".
- Moving a plug to another host resets its trust to Outside, unless the same save sets one. Settings sends a trust only when the owner chose one, shows the reset before saving, and confirms choosing My service again. Only the owner's Settings sets trust; `plug_add`, `plug_update`, `plug_remove` and `plug_connect` never do.
- The Vault's ask now says why (`always-ask`, `first-use`, `shared-name`, `not-allowlisted`, `cross-host`, `untrusted-run`, `non-owner-input`, `automated`), so a caller never guesses.

**Pi Durable**

- No version change. No ledger changes.

**Migration**

- All new stored fields are optional and additive: `trust` on a plug, `sources` and `sourcesAt` on `app.private-origins`, `reason` and `reasonCode` on `app.approval-summary`, `privateOriginSources` on a queued bot reply. A plug without `trust` reads as Outside, and a chat's hosts without `sources` read as locked, so nothing loosens on upgrade. An older build ignores the new fields: rolling back keeps every plug Outside and every held host locked. `sources` is stamped with the scan it was written at (`sourcesAt`), so after rolling back and forward again, a chat's set an older build touched reads as locked rather than stale. Not one-way.
