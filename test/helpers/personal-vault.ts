import { fromBase64, toBase64, VAULT_KEY_BYTES } from "../../src/lib/vault-key.ts";
import {
  PERSONAL_KDF_MAX_ITERATIONS,
  PERSONAL_PBKDF2_ITERATIONS,
  type PersonalItem,
  type PersonalKdf,
  type PersonalKeys,
  type WrappedPassphraseKey,
  type WrappedPersonalKey,
} from "../../src/lib/vault.ts";
import type { PersonalPayload } from "../../src/lib/vault-crypto.ts";

const encoder = new TextEncoder();
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

type RandomBytes = (length: number) => Uint8Array<ArrayBuffer>;
type KeyKind = "passphrase" | "recovery";

const AES = { name: "AES-GCM", length: 256 };
const keyAad = (kind: KeyKind, version: number) =>
  encoder.encode(`mipi-vault:personal-key:v1\0${kind}\0${version}`);
const itemAad = (id: string, version: number) =>
  encoder.encode(`mipi-vault:item:v1\0${id}\0personal\0mipi\0${version}`);

function decode(value: string, length?: number): Uint8Array<ArrayBuffer> {
  const bytes = fromBase64(value);
  if (bytes === undefined || (length !== undefined && bytes.length !== length)) {
    throw new Error("Invalid encrypted vault data.");
  }
  return bytes;
}

async function derivePassphraseKey(subtle: SubtleCrypto, passphrase: string, params: PersonalKdf) {
  switch (params.kdf) {
    case "pbkdf2":
      break;
    case "argon2id":
      throw new Error("This browser vault cannot open that key format.");
    default: {
      const _: never = params;
      throw new Error("Unknown personal vault key format.");
    }
  }
  if (
    !Number.isSafeInteger(params.iterations) ||
    params.iterations < PERSONAL_PBKDF2_ITERATIONS ||
    params.iterations > PERSONAL_KDF_MAX_ITERATIONS
  )
    throw new Error("Invalid vault key parameters.");
  const bytes = encoder.encode(passphrase);
  let source: CryptoKey;
  try {
    source = await subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
  } finally {
    bytes.fill(0);
  }
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      iterations: params.iterations,
      salt: decode(params.salt, 16),
    },
    source,
    AES,
    false,
    ["wrapKey", "unwrapKey"],
  );
}

function encodeRecovery(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let text = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += BASE32[(value >>> bits) & 31];
    }
  }
  if (bits !== 0) text += BASE32[(value << (5 - bits)) & 31];
  return text.match(/.{1,4}/g)?.join("-") ?? "";
}

async function importRecovery(
  subtle: SubtleCrypto,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
  try {
    return await subtle.importKey("raw", bytes, AES, false, ["wrapKey", "unwrapKey"]);
  } finally {
    bytes.fill(0);
  }
}

async function wrap(
  subtle: SubtleCrypto,
  random: RandomBytes,
  key: CryptoKey,
  kek: CryptoKey,
  kind: KeyKind,
  keyVersion: number,
): Promise<WrappedPersonalKey> {
  const iv = random(12);
  const wrapped = await subtle.wrapKey("raw", key, kek, {
    name: "AES-GCM",
    iv,
    additionalData: keyAad(kind, keyVersion),
  });
  return { wrapped: toBase64(new Uint8Array(wrapped)), iv: toBase64(iv), keyVersion };
}

export async function wrapPersonalPassphrase(
  subtle: SubtleCrypto,
  random: RandomBytes,
  key: CryptoKey,
  keyVersion: number,
  passphrase: string,
): Promise<WrappedPassphraseKey> {
  const params = {
    kdf: "pbkdf2",
    salt: toBase64(random(16)),
    iterations: PERSONAL_PBKDF2_ITERATIONS,
  } as const;
  const kek = await derivePassphraseKey(subtle, passphrase, params);
  return { ...(await wrap(subtle, random, key, kek, "passphrase", keyVersion)), params };
}

export async function setupPersonalVault(
  subtle: SubtleCrypto,
  random: RandomBytes,
  passphrase: string,
): Promise<{ key: CryptoKey; keys: PersonalKeys; recoveryKey: string }> {
  // The browser needs to rewrap this key when the owner changes the passphrase.
  const rawKey = random(VAULT_KEY_BYTES);
  let key: CryptoKey;
  try {
    key = await subtle.importKey("raw", rawKey, AES, true, ["encrypt", "decrypt"]);
  } finally {
    rawKey.fill(0);
  }
  const bytes = random(VAULT_KEY_BYTES);
  const recoveryKey = encodeRecovery(bytes);
  const recoveryKek = await importRecovery(subtle, bytes);
  const passphraseKey = await wrapPersonalPassphrase(subtle, random, key, 1, passphrase);
  const recovery = await wrap(subtle, random, key, recoveryKek, "recovery", 1);
  return { key, keys: { passphrase: passphraseKey, recovery }, recoveryKey };
}

export async function encryptPersonalItem(
  subtle: SubtleCrypto,
  random: RandomBytes,
  key: CryptoKey,
  id: string,
  category: PersonalItem["category"],
  keyVersion: number,
  value: PersonalPayload,
): Promise<Pick<PersonalItem, "category" | "ciphertext" | "iv" | "keyVersion">> {
  const iv = random(12);
  const plaintext = encoder.encode(JSON.stringify(value));
  try {
    const data = await subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: itemAad(id, keyVersion) },
      key,
      plaintext,
    );
    return { category, keyVersion, iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(data)) };
  } finally {
    plaintext.fill(0);
  }
}
