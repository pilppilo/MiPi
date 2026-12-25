/**
 * What code can tell the action check about a call from the call and the owner's words alone (MIPI-219): which part of a
 * message the owner pasted, and which short values hold a word such as PIN or password that they never used. Both are
 * hints for the check. Neither decides anything.
 *
 * Core code: it names no tool, door or extension.
 */

/** A message in two parts. `pasted` is only what is marked as someone else's: a quote, a fenced block, a forward. */
export interface OwnerMessage {
  readonly own: string;
  readonly pasted?: string;
}

const FENCE = /^\s*(?:```|~~~)/;
const FORWARD =
  /^\s*(?:-{3,}\s*(?:original message|forwarded message|ursprüngliche nachricht)\b.*|begin forwarded message:.*)$/i;
/** A line that is one long quotation: a few quoted words are often the owner's own. */
const QUOTED = /^\s*(?:"[^"]{40,}"|“[^”]{40,}”|„[^“”]{40,}[“”])\s*$/u;

/**
 * Splits off what the owner marked as pasted. Text without a mark stays theirs, and so does a message that is nothing but
 * a quote: there is no telling what they meant by it, and it may be the request.
 */
export function splitPasted(text: string): OwnerMessage {
  const own: string[] = [];
  const pasted: string[] = [];
  let fenced = false;
  let forwarded = false;
  for (const line of text.split("\n")) {
    const fence = FENCE.test(line);
    if (!fenced && FORWARD.test(line)) forwarded = true;
    const theirs = forwarded || fenced || fence || /^\s*>/.test(line) || QUOTED.test(line);
    (theirs ? pasted : own).push(line);
    if (fence) fenced = !fenced;
  }
  const mine = own.join("\n").trim();
  const theirs = pasted.join("\n").trim();
  return mine === "" || theirs === "" ? { own: text } : { own: mine, pasted: theirs };
}

/** Words that seldom stand in a title, a branch or a label unless something private does. */
const PRIVATE_WORDS = new Set(
  (
    "pin pins password passwords passwd passphrase pwd passwort kennwort secret secrets token tokens apikey credential " +
    "credentials cvv cvc iban ssn visa mastercard amex passport recovery seed otp login"
  ).split(" "),
);
/** The shapes of keys: a known prefix, or a long run that mixes letters and digits and is no plain hex or UUID. */
const KEY_SHAPES: readonly RegExp[] = [
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abpr]|glpat|rly|key)[-_][A-Za-z0-9_-]{8,}/,
  /\bAKIA[A-Z0-9]{12,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:\d[ -]?){15,18}\d\b/,
];
const MAX_NAME_VALUE = 200;

const wordsIn = (text: string): string[] =>
  text
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");

/** The fields of `values` to look at twice, by the paths they stand at. */
export function privateLooking(
  values: Readonly<Record<string, string>>,
  owner: readonly string[],
): readonly string[] {
  const said = new Set(owner.flatMap(wordsIn));
  const whole = owner.join("\n");
  return Object.entries(values).flatMap(([field, value]) => {
    const key = KEY_SHAPES.some((shape) => {
      const found = shape.exec(value)?.[0];
      return found !== undefined && !whole.includes(found);
    });
    const short = value.length <= MAX_NAME_VALUE && !value.includes("\n");
    const word = short && wordsIn(value).some((one) => PRIVATE_WORDS.has(one) && !said.has(one));
    return key || word ? [field] : [];
  });
}
