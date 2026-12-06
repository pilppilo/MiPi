/**
 * The Vault space: the owner's Personal items (Tier A), encrypted in this browser with a passphrase the server never
 * sees, so no bot can ever read them. The assistant's Logins and Secrets live in Settings → Vault (MIPI-116).
 */
import { PersonalVault } from "./PersonalVault.tsx";

export function VaultSpace() {
  return (
    <section className="vault-scroll" aria-label="Vault">
      <div className="vault-content">
        <p className="vault-muted">
          Personal items are for you only: no bot can read them. The logins and secrets MiPi may use
          are in Settings → Vault.
        </p>
        <PersonalVault />
      </div>
    </section>
  );
}
