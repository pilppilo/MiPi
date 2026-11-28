import { fromBase64 } from "./vault-key.ts";
import {
  PERSONAL_CATEGORIES,
  PERSONAL_KDF_MAX_ITERATIONS,
  PERSONAL_PBKDF2_ITERATIONS,
  SECRET_ID,
  type NewPersonalItem,
  type PersonalCategory,
  type PersonalItemWrite,
  type PersonalKeys,
  type PersonalKeyPatch,
  type PersonalKdf,
  type WrappedPassphraseKey,
  type WrappedPersonalKey,
} from "./vault.ts";

export const PERSONAL_BODY_LIMIT = 64 * 1024;
// Leave room for the JSON fields around the base64 ciphertext, including the item ID.
export const MAX_PERSONAL_CIPHERTEXT_BYTES = Math.floor((PERSONAL_BODY_LIMIT - 256) / 4) * 3;

export function isPersonalCategory(value: unknown): value is PersonalCategory {
  return PERSONAL_CATEGORIES.some((category) => category === value);
}

function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function sizedBase64(value: unknown, min: number, max = min): boolean {
  if (typeof value !== "string" || value.length > Math.ceil(max / 3) * 4) return false;
  const length = fromBase64(value)?.length;
  return length !== undefined && length >= min && length <= max;
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function kdfParams(value: unknown): value is PersonalKdf {
  return (
    record(value, ["kdf", "salt", "iterations"]) &&
    value.kdf === "pbkdf2" &&
    sizedBase64(value.salt, 16) &&
    integer(value.iterations, PERSONAL_PBKDF2_ITERATIONS, PERSONAL_KDF_MAX_ITERATIONS)
  );
}

function keyData(value: Record<string, unknown>): boolean {
  return (
    sizedBase64(value.wrapped, 48) && sizedBase64(value.iv, 12) && integer(value.keyVersion, 1)
  );
}

function passphraseKey(value: unknown): value is WrappedPassphraseKey {
  return (
    record(value, ["wrapped", "iv", "keyVersion", "params"]) &&
    keyData(value) &&
    kdfParams(value.params)
  );
}

function recoveryKey(value: unknown): value is WrappedPersonalKey {
  return record(value, ["wrapped", "iv", "keyVersion"]) && keyData(value);
}

export function newPersonalKeys(value: unknown): value is PersonalKeys {
  return (
    record(value, ["passphrase", "recovery"]) &&
    passphraseKey(value.passphrase) &&
    recoveryKey(value.recovery) &&
    value.passphrase.keyVersion === value.recovery.keyVersion
  );
}

export function personalKeyPatch(value: unknown): value is PersonalKeyPatch {
  return (
    record(value, ["passphrase", "recovery"]) &&
    passphraseKey(value.passphrase) &&
    (value.recovery === undefined ||
      (recoveryKey(value.recovery) && value.recovery.keyVersion === value.passphrase.keyVersion))
  );
}

const CIPHER_FIELDS = ["category", "ciphertext", "iv", "keyVersion"];

function itemData(value: Record<string, unknown>): boolean {
  return (
    isPersonalCategory(value.category) &&
    sizedBase64(value.ciphertext, 16, MAX_PERSONAL_CIPHERTEXT_BYTES) &&
    sizedBase64(value.iv, 12) &&
    integer(value.keyVersion, 1)
  );
}

export function newPersonalItem(value: unknown): value is NewPersonalItem {
  return (
    record(value, [...CIPHER_FIELDS, "id"]) &&
    typeof value.id === "string" &&
    SECRET_ID.test(value.id) &&
    itemData(value)
  );
}

export function personalItemWrite(value: unknown): value is PersonalItemWrite {
  return record(value, CIPHER_FIELDS) && itemData(value);
}
