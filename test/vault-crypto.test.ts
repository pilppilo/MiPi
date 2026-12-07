import { describe, expect, it } from "vitest";
import {
  decryptPersonalItem,
  unlockPersonalPassphrase,
  unlockPersonalRecovery,
} from "../src/lib/vault-crypto.ts";
import {
  encryptPersonalItem,
  setupPersonalVault,
  wrapPersonalPassphrase,
} from "./helpers/personal-vault.ts";
import { fromBase64, toBase64 } from "../src/lib/vault-key.ts";

const id = "sec_000000000000000000000000";
const item = { name: "Personal login", hint: "Work", fields: { password: "a secret string" } };
const passphrase = "correct horse battery staple";
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size));

describe("Personal Vault Web Crypto", () => {
  it("wraps one vault key twice and changes the passphrase without replacing ciphertext", async () => {
    const { key, keys, recoveryKey } = await setupPersonalVault(crypto.subtle, random, passphrase);
    expect(keys.passphrase.params).toMatchObject({ kdf: "pbkdf2", iterations: 600_000 });
    expect(recoveryKey).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){12}$/);
    expect(keys.passphrase.iv).not.toBe(keys.recovery.iv);
    const encrypted = await encryptPersonalItem(crypto.subtle, random, key, id, "login", 1, item);
    const passphraseKey = await unlockPersonalPassphrase(
      crypto.subtle,
      keys.passphrase,
      passphrase,
    );
    const recovered = await unlockPersonalRecovery(
      crypto.subtle,
      keys.recovery,
      recoveryKey.toLowerCase(),
    );
    expect(await decryptPersonalItem(crypto.subtle, passphraseKey, id, encrypted)).toEqual(item);
    expect(await decryptPersonalItem(crypto.subtle, recovered, id, encrypted)).toEqual(item);
    const changed = await wrapPersonalPassphrase(
      crypto.subtle,
      random,
      key,
      1,
      "new long passphrase",
    );
    expect(changed.iv).not.toBe(keys.passphrase.iv);
    expect(changed.params).not.toEqual(keys.passphrase.params);
    const reopened = await unlockPersonalPassphrase(crypto.subtle, changed, "new long passphrase");
    expect(await decryptPersonalItem(crypto.subtle, reopened, id, encrypted)).toEqual(item);
    await expect(unlockPersonalPassphrase(crypto.subtle, changed, passphrase)).rejects.toThrow();
  });

  it("refuses altered ciphertext, IV, item id, and key version", async () => {
    const { key, keys, recoveryKey } = await setupPersonalVault(crypto.subtle, random, passphrase);
    const cipher = await encryptPersonalItem(crypto.subtle, random, key, id, "login", 1, item);
    const copy = await encryptPersonalItem(crypto.subtle, random, key, id, "login", 1, item);
    expect(cipher.iv).not.toBe(copy.iv);
    expect(cipher.ciphertext).not.toBe(copy.ciphertext);
    const changed = fromBase64(cipher.ciphertext)!;
    changed[0] ^= 1;
    for (const data of [
      { ...cipher, ciphertext: toBase64(changed) },
      { ...cipher, iv: copy.iv },
      { ...cipher, keyVersion: 2 },
    ])
      await expect(decryptPersonalItem(crypto.subtle, key, id, data)).rejects.toThrow();
    await expect(
      decryptPersonalItem(crypto.subtle, key, id.replace(/0$/, "1"), cipher),
    ).rejects.toThrow();
    await expect(
      unlockPersonalRecovery(crypto.subtle, { ...keys.recovery, keyVersion: 2 }, recoveryKey),
    ).rejects.toThrow();
    await expect(
      unlockPersonalRecovery(crypto.subtle, keys.passphrase, recoveryKey),
    ).rejects.toThrow();
  });
});
