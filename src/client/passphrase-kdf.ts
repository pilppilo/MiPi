/**
 * Derives the 32-byte key a vault provider's setup asks for from a passphrase, in the browser, so the passphrase never
 * leaves it (MIPI-112). PBKDF2-SHA-256 uses Web Crypto. Argon2id has no Web Crypto form, so it uses `@noble/hashes`
 * (pure JS, audited, MIT): no WebAssembly, so the page's Content Security Policy stays as it is. It is slow (a few
 * seconds at Bitwarden's defaults) and yields to the page while it runs.
 */
import type { PassphraseKdf } from "../protocol.ts";
import { fromBase64 } from "../lib/vault-key.ts";

/** The key for `passphrase` under `kdf`. `onProgress` gets 0–1 while Argon2id runs. */
export async function derivePassphraseKey(
  passphrase: string,
  kdf: PassphraseKdf,
  onProgress?: (progress: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  const salt = fromBase64(kdf.salt);
  if (salt === undefined) throw new Error("The provider sent a malformed salt.");
  const secret = new TextEncoder().encode(passphrase);
  try {
    switch (kdf.kind) {
      case "pbkdf2-sha256": {
        const material = await crypto.subtle.importKey("raw", secret, "PBKDF2", false, [
          "deriveBits",
        ]);
        const bits = await crypto.subtle.deriveBits(
          { name: "PBKDF2", hash: "SHA-256", salt, iterations: kdf.iterations },
          material,
          256,
        );
        return new Uint8Array(bits);
      }
      case "argon2id": {
        // Code-split: only a provider that asks for Argon2id loads it.
        const { argon2idAsync } = await import("@noble/hashes/argon2.js");
        const key = await argon2idAsync(secret, salt, {
          t: kdf.iterations,
          m: kdf.memoryKiB,
          p: kdf.parallelism,
          dkLen: 32,
          asyncTick: 20,
          ...(onProgress === undefined ? {} : { onProgress }),
        });
        const copy = new Uint8Array(key);
        key.fill(0);
        return copy;
      }
      default: {
        const _: never = kdf;
        throw new Error(`Unknown key derivation ${String(_)}`);
      }
    }
  } finally {
    secret.fill(0);
  }
}
