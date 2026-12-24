/**
 * Web addresses in text and in a call's arguments. A service that is handed one may open it, and an address can carry
 * data to whoever runs that site, so what counts as one errs towards yes (`namesWebAddress`, MIPI-199). For the address
 * rule (MIPI-202) each is also read out (`addressesIn`, `namedAddresses`) and compared by its parts (`addressKeys`).
 * Nothing here opens anything.
 */

import { decodeEntities } from "./entities.ts";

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

/** Endings that look like a host's but are no top-level domain: `Next.js/React`, `src.ts/x`. */
const FILE_ENDING =
  "(?!(?:js|jsx|ts|tsx|mjs|cjs|json|jsonc|html|htm|css|txt|yml|yaml|toml|lock|xml|csv|pdf|png|jpg|jpeg|gif|svg)(?![\\p{L}\\p{N}]))";
/** At most 40 labels, so a long run of `a.a.a.` is read in one pass, not one for each. */
const BARE_HOST = String.raw`(?:[\p{L}\p{N}_-]+\.){1,40}${FILE_ENDING}\p{L}{2,}(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])(?::\d+)?`;
/** One character of an address in running text. JSON's `\/` and `\u0026` are read as what they stand for. */
const IN_ADDRESS = String.raw`(?:\\\/|\\u0026|[^\s<>"'\x60\\{}|^‹›«»“”‘’…])`;
const WITH_SCHEME = String.raw`\bhttps?:(?:\\?\/){2}${IN_ADDRESS}+`;

const ADDRESS = new RegExp(`${WITH_SCHEME}|${HOST_START}${BARE_HOST}[/?#]${IN_ADDRESS}*`, "giu");
const ADDRESS_OR_HOST = new RegExp(
  `${WITH_SCHEME}|${HOST_START}${BARE_HOST}(?:[/?#]${IN_ADDRESS}*)?`,
  "giu",
);

/**
 * An address as written, without the punctuation of the sentence around it. A closing bracket stays while the address
 * opened it. One pass: a page can hold a very long one.
 */
function trimmed(raw: string): string {
  const open = { ")": 0, "]": 0 };
  for (const char of raw) {
    if (char === "(") open[")"] -= 1;
    else if (char === "[") open["]"] -= 1;
    else if (char === ")" || char === "]") open[char] += 1;
  }
  let end = raw.length;
  for (; end > 0; end -= 1) {
    const last = raw[end - 1]!;
    if (last === ")" || last === "]") {
      if (open[last] <= 0) break;
      open[last] -= 1;
    } else if (last === "(" || last === "[" || !".,;:!?*~".includes(last)) break;
  }
  return raw.slice(0, end);
}

/** An http(s) address, with or without its scheme; undefined for anything else, and for one with a login in it. */
export function parseAddress(text: string): URL | undefined {
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
  return url.username === "" && url.password === "" && url.hostname !== "" ? url : undefined;
}

/** A link on a page: the words it shows and where it goes. */
export type PageLink = { readonly text: string; readonly url: string };

export type FoundAddress = {
  readonly start: number;
  readonly end: number;
  readonly url: URL;
};

/**
 * The addresses in a text a person or a service wrote. A bare host (`example.com`) counts only with `bareHosts`: in
 * prose it is as often a product's name.
 */
export function addressesIn(
  text: string,
  options: { readonly bareHosts?: boolean } = {},
): FoundAddress[] {
  return matched(text, options.bareHosts === true ? ADDRESS_OR_HOST : ADDRESS);
}

function matched(text: string, pattern: RegExp): FoundAddress[] {
  const found: FoundAddress[] = [];
  for (const match of text.matchAll(pattern)) {
    const raw = trimmed(match[0]);
    const url = parseAddress(
      raw.replaceAll("\\/", "/").replaceAll("\\u0026", "&").replaceAll("&amp;", "&"),
    );
    if (url !== undefined) found.push({ start: match.index, end: match.index + raw.length, url });
  }
  return found;
}

/**
 * A text with its percent-encoding read, each run by itself and a byte that is no text left as a mark, so one stray `%`
 * or `%FF` can't keep the rest from being read.
 */
const percentDecoded = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) =>
    new TextDecoder().decode(
      Uint8Array.from(run.slice(1).split("%"), (byte) => Number.parseInt(byte, 16)),
    ),
  );

/**
 * What a text may stand for once a service has read it: as written, percent-decoded up to three times, each also as
 * HTML, and each without characters that show as nothing or in a wide form.
 */
function readings(text: string): string[] {
  const decoded = [text];
  for (let round = 0; round < 3; round += 1) decoded.push(percentDecoded(decoded.at(-1)!));
  const plain = decoded.flatMap((one) => [one, decodeEntities(one)]);
  return [...new Set(plain.flatMap((one) => [one, one.normalize("NFKC").replace(/\p{Cf}/gu, "")]))];
}

/** Whether a text names a web address in any of its readings. */
const mayName = (text: string): boolean => readings(text).some(namesWebAddress);

/**
 * What makes two addresses the same: host, port, path and query, and for `exact` the fragment too, which a page's own
 * script can read. Only the scheme and one closing slash don't count: how many there are could spell something out.
 * `home` is the site's front page.
 *
 * `path` is for telling a page the bot wrote when a service hands it back, so it is loose the other way: without the
 * query, and whatever the case, the encoding and the closing slashes.
 */
export function addressKeys(url: URL): {
  readonly exact: string;
  readonly page: string;
  readonly path: string;
  readonly home: string;
} {
  const home = url.hostname.replace(/\.$/, "") + (url.port === "" ? "" : `:${url.port}`);
  const page = home + url.pathname.replace(/\/$/, "") + url.search;
  const path = home + percentDecoded(url.pathname).toLowerCase().replace(/\/+$/, "");
  return { exact: page + url.hash, page, path, home };
}

/** The addresses a call's arguments name. */
export type NamedAddresses = {
  readonly urls: readonly URL[];
  /** Something names an address, but not one that can be read out: it can't be compared with any. */
  readonly unclear: boolean;
};

/** An address with nothing in it that a parser drops or rewrites, but its scheme and one closing slash. */
const asWritten = (address: string): string =>
  percentDecoded(address)
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "");

/**
 * The address a text is, if it is one written as its parser writes it, and nothing else. Tabs, soft hyphens, capitals in
 * the host, `/a/../` and the like all parse to the same address, but the text goes on as it was given, and how they are
 * placed could spell something out.
 */
function plainAddress(text: string): URL | undefined {
  const url = parseAddress(text);
  return url !== undefined && asWritten(text) === asWritten(url.href) ? url : undefined;
}

/** What a sentence may put around an address, and no more: how much of it there is could spell something out. */
const OPENING = /^[(["'<“‘«]{0,2}/;
const CLOSING = /[)\]"'>”’».,;:!?]{0,3}$/;

/** The address a word is, with at most a sentence's punctuation around it. */
function addressOfWord(word: string): URL | undefined {
  const opened = word.replace(OPENING, "");
  const closing = CLOSING.exec(opened)?.[0].length ?? 0;
  // The longest that is an address without its sentence: a bracket it opened itself stays (`/wiki/Foo_(bar)`).
  for (let end = opened.length; end >= opened.length - closing; end -= 1) {
    const text = opened.slice(0, end);
    if (trimmed(text) === text && !/["'>”’»]$/.test(text)) return plainAddress(text);
  }
  return undefined;
}

/**
 * The addresses in a call's arguments, at any depth. The arguments go on as they were given, so this never picks an
 * address out of what stands around it: a value or a word that names one has to be that address, written plainly, or
 * the whole is `unclear`.
 */
export function namedAddresses(value: unknown): NamedAddresses {
  const urls: URL[] = [];
  let unclear = false;
  const take = (url: URL | undefined): void => {
    if (url === undefined) unclear = true;
    else urls.push(url);
  };
  const leaf = (text: string, isAddress: boolean): void => {
    if (text.trim() === "" || (!isAddress && !mayName(text))) return;
    // A service could take each of these whole as the address, to the last character.
    if (isAddress || /^\s*https?:/i.test(text)) return take(plainAddress(text));
    const rest: string[] = [];
    for (const word of text.split(/\s+/)) {
      if (mayName(word)) take(addressOfWord(word));
      else rest.push(word);
    }
    // One in pieces, which no word names by itself.
    if (mayName(rest.join(" "))) unclear = true;
  };
  const walk = (inner: unknown, isAddress: boolean): void => {
    if (typeof inner === "string") leaf(inner, isAddress);
    else if (typeof inner === "number") {
      if (isAddress) unclear = true;
    } else if (Array.isArray(inner)) for (const one of inner) walk(one, isAddress);
    else if (inner !== null && typeof inner === "object") {
      for (const [name, one] of Object.entries(inner)) {
        leaf(name, false);
        walk(one, isAddress || ADDRESS_FIELD.test(name) || CAMEL_ADDRESS_FIELD.test(name));
      }
    }
  };
  walk(value, false);
  return { urls, unclear };
}

/** As `ADDRESS_OR_HOST`, also after a slash, as in `//example.com/x`. */
const WRITTEN = new RegExp(
  String.raw`${WITH_SCHEME}|(?<![\p{L}\p{N}_-])${BARE_HOST}(?:[/?#]${IN_ADDRESS}*)?`,
  "giu",
);

/** Every address in a call's arguments, read generously: also one that is percent-encoded or written as HTML. */
export function addressesWritten(value: unknown): URL[] {
  if (typeof value === "string") {
    return readings(value).flatMap((text) => matched(text, WRITTEN).map(({ url }) => url));
  }
  if (Array.isArray(value)) return value.flatMap(addressesWritten);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([name, inner]) => [
    ...addressesWritten(name),
    ...addressesWritten(inner),
  ]);
}
