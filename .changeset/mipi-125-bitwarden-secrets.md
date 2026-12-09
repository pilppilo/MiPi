---
"mipi": patch
---

**Added**

- Settings → Vault → Add secret can take an API key or token from a Bitwarden Secure Note, picked by name, through the same optional Bitwarden source and connection as logins. MiPi reads the note at each use. It refuses a note with more than one line, an empty one, one in the trash, and one with master password re-prompt on.

**Changed**

- `GET /api/vault/stores/:id/choices` needs `?kind=login` or `?kind=secret`, and nothing else: an unknown or repeated parameter is refused. Reload a MiPi tab that was open during the update before picking a Bitwarden login.
- The Bitwarden login list leaves out items with master password re-prompt on, as the note list does: MiPi refuses them at every sign-in.

**Fixed**

- Saving a login or secret from Bitwarden before connecting it says to connect Bitwarden first, not "Choose the secret." A reference typed for another source asks for the reference, not "Choose the login."
- Listing Secure Notes reads only each note's name, even when a note still carries login fields.

**Migration**

- No stored data changes. After a rollback, older builds refuse secrets that come from Bitwarden; logins keep working.

**Pi Durable**

- None.
