/**
 * The vault's scrubber (COD-255): replaces a secret's value, and the forms an API is likely to echo it in, with
 * `[REDACTED:<id>]` before anything reaches the model or storage. It covers the value as is, JSON-escaped,
 * percent-encoded (hex digits in any case, the usual form and every byte encoded), and base64 and base64url, padded or
 * not. An API asked to transform the value some other way can beat it, so it is never the only guard: the value never
 * goes anywhere the model can choose but the listed hosts.
 *
 * A form shorter than `MIN_SECRET_LENGTH` (only a site login's password can have one, MIPI-109) is replaced only where
 * it stands alone: no letter, digit or underscore right before or after it. Inside a longer word it is left, so a short
 * password doesn't blank ordinary text. Lookarounds, not `\b`, so a form that starts or ends with punctuation still
 * matches on its own.
 *
 * Core code.
 */
import { MIN_SECRET_LENGTH } from "../lib/vault.ts";
import { toBase64 } from "../lib/vault-key.ts";

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A percent-encoded form as a pattern whose hex digits match in any case. */
function percentPattern(encoded: string): string {
  return encoded
    .split(/(%[0-9A-Fa-f]{2})/)
    .map((part) =>
      /^%[0-9A-Fa-f]{2}$/.test(part)
        ? `%[${part[1]!.toLowerCase()}${part[1]!.toUpperCase()}][${part[2]!.toLowerCase()}${part[2]!.toUpperCase()}]`
        : escapeRegExp(part),
    )
    .join("");
}

/**
 * The forms of `value` the scrubber looks for. `exact` forms match as they are; in the `folded` (percent-encoded) forms
 * the hex digits match in any case.
 */
export interface SecretForms {
  readonly exact: readonly string[];
  readonly folded: readonly string[];
}

export function secretForms(value: string): SecretForms {
  const bytes = new TextEncoder().encode(value);
  const base64 = toBase64(bytes);
  const base64url = base64.replaceAll("+", "-").replaceAll("/", "_");
  const json = JSON.stringify(value).slice(1, -1);
  const exact = new Set<string>([
    value,
    json,
    json.replaceAll("/", "\\/"),
    base64,
    base64.replace(/=+$/, ""),
    base64url,
    base64url.replace(/=+$/, ""),
  ]);
  const percent = new Set<string>([
    encodeURIComponent(value),
    [...bytes].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join(""),
  ]);
  return {
    exact: [...exact].filter((form) => form.length > 0),
    folded: [...percent].filter((form) => form.length > 0),
  };
}

/** A short form only where it stands alone: no word character on either side. */
const standalone = (source: string): string => `(?<![A-Za-z0-9_])(?:${source})(?![A-Za-z0-9_])`;

/** Every form of `value` the scrubber looks for, as one pattern, longest first so a longer form wins. */
export function scrubPattern(value: string): RegExp {
  const { exact, folded } = secretForms(value);
  const patterns = [
    ...exact.map((literal) => ({ length: literal.length, source: escapeRegExp(literal) })),
    ...folded.map((encoded) => ({ length: encoded.length, source: percentPattern(encoded) })),
  ]
    .map(({ length, source }) => ({
      length,
      source: length < MIN_SECRET_LENGTH ? standalone(source) : source,
    }))
    .sort((a, b) => b.length - a.length);
  return new RegExp(patterns.map(({ source }) => source).join("|"), "g");
}

/**
 * How many trailing characters of `text` could be the start of one of the forms, short of a whole one. A stream holds
 * those back until the next part shows whether the form completes. Folded forms compare ASCII letters in any case,
 * which can only hold back more than needed.
 */
export function partialFormLength(text: string, forms: SecretForms): number {
  let held = 0;
  for (const form of forms.exact) held = Math.max(held, startAtEnd(text, form, held, false));
  for (const form of forms.folded) held = Math.max(held, startAtEnd(text, form, held, true));
  return held;
}

/** The longest proper prefix of `form`, longer than `atLeast`, that `text` ends with; 0 when there is none. */
function startAtEnd(text: string, form: string, atLeast: number, fold: boolean): number {
  const lower = (char: string) => (char >= "A" && char <= "Z" ? char.toLowerCase() : char);
  const same = (char: string, expected: string) =>
    char === expected || (fold && lower(char) === lower(expected));
  for (let length = Math.min(form.length - 1, text.length); length > atLeast; length--) {
    let matches = true;
    for (let i = 0; i < length && matches; i++) {
      matches = same(text[text.length - length + i]!, form[i]!);
    }
    if (matches) return length;
  }
  return 0;
}

/** `text` with every form of the secret replaced. */
export function scrub(text: string, pattern: RegExp, secretId: string): string {
  pattern.lastIndex = 0;
  return text.replace(pattern, `[REDACTED:${secretId}]`);
}
