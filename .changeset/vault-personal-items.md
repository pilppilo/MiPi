---
"mipi": minor
---

COD-258 adds personal items to Vault.

**Added**

- Store logins, payment cards, contacts and notes with browser-side encryption, a passphrase and a recovery key.
- Search unlocked items by name, hint or category. The vault locks after 15 minutes of inactivity.

**Changed**

- The web app serves a strict Content Security Policy. Personal Vault uses the Web Crypto PBKDF2-HMAC-SHA-256 fallback at 600,000 iterations without adding a WASM dependency.

**Fixed**

- Require at least 12 characters when setting a personal passphrase and show when a passphrase update succeeds.
- Keep the passphrase form open while it saves, and show a validation message when a personal item name is blank.

**Pi Durable**

- No changes.

**Migration**

- Personal ciphertext uses the existing vault tables. Personal Vault setup is independent of the bot-secret lane key.
