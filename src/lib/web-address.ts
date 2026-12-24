/**
 * Whether a value names a web address (MIPI-199): a service that is handed one may open it, and an address can carry
 * data to whoever runs that site. Errs towards yes, and reads only the text: nothing is parsed or opened.
 */

const ADDRESSES: readonly RegExp[] = [
  // With a scheme, also written with one slash or none, which URL parsers accept.
  /\b(?:https?|wss?|ftp):\S/i,
  // Protocol-relative.
  /(?:^|[\s"'`(<=,])\/\/[^\s/]+\./,
  /\bwww\.\S/i,
  // A bare host with a path, a query or a port. A path such as `src/app.ts` has no dot before its first slash.
  /(?:^|[\s"'`(<=,])(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?::\d+)?[/?#]\S/iu,
  /(?:^|[\s"'`(<=,])(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#]|$)/,
];

/** Fields that hold an address however it is written, by the last word of their name (`page_url`, `sourceUrls`). */
const ADDRESS_FIELD = /(?:^|[^a-z])(?:url|uri|href|link|website)s?$/i;
const CAMEL_ADDRESS_FIELD = /[a-z0-9](?:Url|URL|Uri|URI|Href|Link|Website)s?$/;

const isEmpty = (value: unknown): boolean =>
  value === null || value === undefined || value === "" || typeof value === "boolean";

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
