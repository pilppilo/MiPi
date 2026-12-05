---
"mipi": patch
---

MIPI-110: a bot secret can change between a header secret and a site login when it gets a new value.

**Changed**

- **Edit → Replace value** now offers every type, so a header secret can become a site login, or a site login a header secret, in one edit. The secret keeps its ID, its bot grants and its audit history. Without a new value the type stays the same kind as before: a header secret can't become a site login, and a site login can't become a header secret. A stored password never goes out as a header, and a stored token is never typed into a login form.
- The new value is checked against the new type. A site login's password can be short (MIPI-109); a value for a header secret needs at least 8 characters again, even if the secret was a site login before. Changing a site login ends its in-memory session.
- Unticking **Replace value**, or the Vault locking, after you switched to the other kind puts the saved type, category and header back. If the Vault locks while the form is open, **Replace value** stays unticked after it unlocks.

**Fixed**

- Switching a site login to **Custom header** in the form left its placeholder `Cookie` header and the `site-login` category behind, so saving failed. It now starts from a blank header with a `{}` template.

**Pi Durable**

- None.

**Migration**

- None. Stored secrets are unchanged.
