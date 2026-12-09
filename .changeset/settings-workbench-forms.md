---
"mipi": minor
---

MIPI-130: Settings, the Workbench and the forms in the new style, and a light/dark switch.

**Added**

- A theme switch: System, Light or Dark, in Settings → General on a desktop and as a Theme row on a phone's Settings. Each device keeps its own; System follows the device. The installed app's title bar follows the theme.
- Settings → General: MiPi itself (connected or not, and its version), and the theme.
- Stop on a running Workbench card, for the bot's own runs and its side chats' (never a helper's, an archived chat's, or a conversation the bots list doesn't show), when the agent offers run control. The card says "Stopping…" until the run ends; if the stop is refused, Stop comes back and the error line says why.
- Every Settings page is a step back in the browser's and the phone's history: Back, the back gesture, the page's back button and Esc go back one page, and from the Settings root close Settings. Leaving a page with unsaved changes asks "Discard changes?" first. Leaving Settings any way (a bot in the sidebar or the quick switcher, Chat or Workbench, an archived chat, Ask MiPi, a new bot) takes its pages off the history too, so Back then goes where it went before Settings opened. A long press on Back that jumps several Settings pages at once asks too; Keep editing puts every page back, and Discard goes where Back was going. A long press that jumps past Settings to a chat closes Settings without asking, and the changes are dropped. Starting a new bot or side chat, or opening a conversation from Activity, also asks; Discard closes Settings. If the browser never answers a step back, MiPi gives up waiting after a second instead of freezing navigation.

**Changed**

- Settings looks and works like the Claude app's own: soft filled groups with no outlines, one-line rows with the value on the right, fields without boxes, and editing on a page of its own with Save (✓ on a phone) that waits until something changes. On a phone Settings slides up as a sheet and its pages push in.
- Sections are General, Models & Providers, Vault, Usage, Diagnostics and Archived, in that order. Add login, Add secret, Add provider and Add model are rows at the end of their group. Delete secret, Delete login, Delete provider and Disconnect are red rows at the bottom of their page, and ask in place before they act.
- Vault: a login or a secret opens on its own page. Picking a login or a Secure Note from Bitwarden is a choice row like the rest. Bots, sites, how a secret is sent, how a site signs in and the audit are pages within it. Optional sources are one switch each, with Connect under it while it's on and not connected.
- Models & Providers: the default model and thinking, and summarising long chats, apply at once; the compaction numbers are on a Fine-tune page. A provider's page holds its key, its connection, its models and Delete provider.
- Usage: a one-line summary of today's cap, a meter per allowance window, and Today as rows. Diagnostics: a severity filter, the source as a choice, and each event in plain words with its code beneath.
- Approval cards say who wants what ("Reader wants to remember"), quote it, and keep the arguments behind Details, with Deny and Approve.
- The Look panel: the mark, then Shape, Letters and Colour in one group, and Reset to default. Each pick still saves at once.

**Pi Durable**

- None.

**Migration**

- None. The theme is kept in the browser (`mipi:theme`), never on the server.
