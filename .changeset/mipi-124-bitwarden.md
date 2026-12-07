---
"mipi": patch
---

**Changed**

- Settings → Vault offers one optional Bitwarden source for site logins, with one toggle and one connection. MiPi can store logins and secrets on its own.

**Migration**

> [!WARNING]
> **One-way:** Older builds cannot use Bitwarden login references written or replaced under the canonical ID, or a connection saved there by Reconnect. Restore a pre-upgrade backup to recover the previous login configuration when rolling back.

- Existing Bitwarden login references and connections continue to work without re-encryption. The old login toggle carries forward, and an obsolete automatic enable is cleared on lanes that never connected. The SQLite schema is unchanged.
- The Secrets Manager provider and its `BITWARDEN_ACCESS_TOKEN` binding are retired. Replace or delete any remaining Secrets Manager items in Settings → Vault.

**Pi Durable**

- None.
