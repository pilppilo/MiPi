import { fromBase64, VAULT_KEY_BYTES } from "./vault-key.ts";
import {
  PERSONAL_PBKDF2_ITERATIONS,
  PERSONAL_KDF_MAX_ITERATIONS,
  type PersonalItem,
  type PersonalKdf,
  type WrappedPassphraseKey,
  type WrappedPersonalKey,
} from "./vault.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

type KeyKind = "passphrase" | "recovery";

export interface PersonalPayload {
  readonly name: string;
  readonly hint?: string;
  readonly fields: Readonly<Record<string, string>>;
}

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
    ["unwrapKey"],
  );
}

function decodeRecovery(recovery: string): Uint8Array<ArrayBuffer> {
  const text = recovery.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-Z2-7]{51}[AQ]$/.test(text)) throw new Error("Invalid recovery key.");
  const bytes = new Uint8Array(VAULT_KEY_BYTES);
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of text) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits < 8) continue;
    bits -= 8;
    bytes[index++] = (value >>> bits) & 255;
  }
  return bytes;
}

async function importRecovery(
  subtle: SubtleCrypto,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
  try {
    return await subtle.importKey("raw", bytes, AES, false, ["unwrapKey"]);
  } finally {
    bytes.fill(0);
  }
}

function unwrap(subtle: SubtleCrypto, key: WrappedPersonalKey, kek: CryptoKey, kind: KeyKind) {
  return subtle.unwrapKey(
    "raw",
    decode(key.wrapped, 48),
    kek,
    { name: "AES-GCM", iv: decode(key.iv, 12), additionalData: keyAad(kind, key.keyVersion) },
    AES,
    false,
    ["decrypt"],
  );
}

export async function unlockPersonalPassphrase(
  subtle: SubtleCrypto,
  wrapped: WrappedPassphraseKey,
  passphrase: string,
) {
  return unwrap(
    subtle,
    wrapped,
    await derivePassphraseKey(subtle, passphrase, wrapped.params),
    "passphrase",
  );
}

export async function unlockPersonalRecovery(
  subtle: SubtleCrypto,
  wrapped: WrappedPersonalKey,
  recovery: string,
) {
  return unwrap(
    subtle,
    wrapped,
    await importRecovery(subtle, decodeRecovery(recovery)),
    "recovery",
  );
}

export async function decryptPersonalItem(
  subtle: SubtleCrypto,
  key: CryptoKey,
  id: string,
  data: Pick<PersonalItem, "category" | "ciphertext" | "iv" | "keyVersion">,
): Promise<PersonalPayload> {
  const plaintext = new Uint8Array(
    await subtle.decrypt(
      { name: "AES-GCM", iv: decode(data.iv, 12), additionalData: itemAad(id, data.keyVersion) },
      key,
      decode(data.ciphertext),
    ),
  );
  try {
    const value: unknown = JSON.parse(decoder.decode(plaintext));
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid vault item.");
    const { name, hint, fields } = value as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      (hint !== undefined && typeof hint !== "string") ||
      fields === null ||
      typeof fields !== "object" ||
      Array.isArray(fields) ||
      Object.values(fields).some((entry) => typeof entry !== "string")
    )
      throw new Error("Invalid vault item.");
    return {
      name,
      ...(hint === undefined ? {} : { hint }),
      fields: fields as Record<string, string>,
    };
  } finally {
    plaintext.fill(0);
  }
}
