/**
 * Whether a value names a web address (MIPI-199): a service that is handed one may open it, and an address can carry
 * data to whoever runs that site. Errs towards yes, and reads only the text: nothing is parsed or opened.
 */

/** Where a bare host can start: not inside a word, a longer host or a path (`src/app.ts`, `/vercel/next.js`). */
const HOST_START = String.raw`(?<![\p{L}\p{N}_/-])(?<![\p{L}\p{N}_-]\.)`;

const ADDRESSES: readonly RegExp[] = [
  // With any scheme, and a web one also with one slash or none, which URL parsers accept.
  /:\/\/\S/,
  /\b(?:https?|wss?|ftp):\S/i,
  // Protocol-relative.
  /(?<![\p{L}\p{N}_./-])\/\/[^\s/]+\./u,
  /\bwww\.\S/i,
  // A bare host with a path or a query, or a port a server would use: `app.ts:12` is a line in a file.
  new RegExp(
    String.raw`${HOST_START}(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}(?:(?::\d+)?[/?#]\S|:(?:80|443|\d{4,5})(?!\d))`,
    "u",
  ),
  new RegExp(String.raw`${HOST_START}(?:\d{1,3}\.){3}\d{1,3}(?::\d+|[/?#]|$)`, "u"),
];

/** Fields that hold an address however it is written, by the last word of their name (`page_url`, `sourceUrls`). */
const ADDRESS_FIELD = /(?:^|[^a-z])(?:url|uri|href|link|website)s?$/i;
const CAMEL_ADDRESS_FIELD = /[a-z0-9](?:Url|URL|Uri|URI|Href|Link|Website)s?$/;

/** Nothing an address could be in: also a list or an object with only such values. */
const isEmpty = (value: unknown): boolean => {
  if (typeof value === "string") return value.trim() === "";
  if (value === null || value === undefined || typeof value === "boolean") return true;
  return typeof value === "object" && Object.values(value).every(isEmpty);
};

/** Whether `value` (a string, or anything JSON holds, at any depth) names a web address. */
export function namesWebAddress(value: unknown): boolean {
  if (typeof value === "string") return ADDRESSES.some((pattern) => pattern.test(value));
  if (Array.isArray(value)) return value.some(namesWebAddress);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([name, inner]) =>
      ((ADDRESS_FIELD.test(name) || CAMEL_ADDRESS_FIELD.test(name)) && !isEmpty(inner)) ||
      namesWebAddress(name) ||
      namesWebAddress(inner),
  );
}
