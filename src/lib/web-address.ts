/**
 * Web addresses in text and in a call's arguments, for the address rule (MIPI-202, `src/agent/permission.ts`). A service
 * that is handed one may open it, and an address can carry data to whoever runs that site. Nothing here opens anything.
 *
 * - `addressesIn` reads the addresses out of a text someone else wrote. One it misses is only not seen.
 * - `namedAddresses` judges what the bot wrote. Here one that is missed gets through, so it goes by what the URL parser
 *   itself would take for an address, and refuses text in any encoding instead of guessing what a service makes of it.
 * - `addressesWritten` remembers what the bot wrote, to tell it when a service hands it back. That can't be refused, so it
 *   decodes all it can.
 *
 * `test/address-rule.test.ts` holds the last two against the URL parser, for every character at every place.
 */

import { decodeEntities, LOOSE_ENTITIES } from "./entities.ts";

/** Where a bare host can start: not inside a word, a longer host or a path (`src/app.ts`, `/vercel/next.js`). */
const HOST_START = String.raw`(?<![\p{L}\p{N}_/-])(?<![\p{L}\p{N}_-]\.)`;
/** At most 40 labels, so a long run of `a.a.a.` is read in one pass, not one for each. */
const LABELS = String.raw`(?:[\p{L}\p{N}\p{M}\p{So}_-]+\.){1,40}`;
/** A top-level domain: letters, or the encoded form of ones outside ASCII. */
const TOP = String.raw`(?:xn--[a-z0-9-]+|\p{L}[\p{L}\p{M}]+)`;
const HOST_END = String.raw`(?![\p{L}\p{N}\p{M}_-]|\.[\p{L}\p{N}])`;

/** What names an address in plain text. */
const ADDRESSES: readonly RegExp[] = [
  // With any scheme, and a web one also with one slash or none, which URL parsers accept.
  /:[/\\]{2}\S/,
  /\b(?:https?|wss?|ftp):\S/i,
  // Protocol-relative.
  /(?<![\p{L}\p{N}_./-])[/\\]{2}[^\s/\\]+\./u,
  /\bwww\.\S/i,
  // A bare host with a path or a query, or a port a server would use: `app.ts:12` is a line in a file. A question mark
  // that ends a word is a sentence's.
  new RegExp(
    String.raw`${HOST_START}${LABELS}${TOP}\.*(?:(?::\d*)?(?:[/\\#]|\?(?=\S))|:(?:80|443|\d{4,5})(?!\d))`,
    "iu",
  ),
  new RegExp(String.raw`${HOST_START}(?:\d{1,3}\.){3}\d{1,3}(?!\.?[\p{L}\p{N}_-])`, "u"),
];

/** `9.5/10`, `OAuth 1.0/2.0`: a fraction or two versions, which parse to an address by number too. */
const FRACTION = /^\d+\.\d+\/\d{1,3}(?:\.\d{1,2})?[\])"'.,;:!?]*$/;

/** Fields that hold an address however it is written, by the last word of their name (`page_url`, `sourceUrls`). */
const ADDRESS_FIELD = /(?:^|[^a-z])(?:url|uri|href|link|website)s?$/i;
const CAMEL_ADDRESS_FIELD = /[a-z0-9](?:Url|URL|Uri|URI|Href|Link|Website)s?$/;
/** Fields that hold a host name: even one that looks like a file's there is a host. */
const HOST_FIELD = /(?:^|[^a-z])(?:domain|host|hostname|server|origin|endpoint)s?$/i;
const CAMEL_HOST_FIELD = /[a-z0-9](?:Domain|Host|Hostname|HostName|Server|Origin|Endpoint)s?$/;

/** Endings of file names that look like a host's: `Next.js/React`, `vite.config.ts`. */
const FILE_ENDING =
  "(?!(?:js|jsx|ts|tsx|mjs|cjs|json|jsonc|html|htm|css|txt|yml|yaml|toml|lock|xml|csv|pdf|png|jpg|jpeg|gif|svg)(?![\\p{L}\\p{N}]))";
/** The same where a whole value is judged: also those that are top-level domains too (`notes.en.md`). */
const FILE_NAME =
  /\.(?:jsx?|tsx?|[mc][jt]s|jsonc?|html?|css|scss|txt|ya?ml|toml|lock|xml|csv|pdf|png|jpe?g|gif|svg|webp|md|mdx|py|sh|ps1|rs|go|rb|java|kt|swift|c|cc|cpp|h|cs|php|pl|sql|zip|gz|env|log|ini|cfg|conf)$/i;

const BARE_HOST = String.raw`${LABELS}${FILE_ENDING}${TOP}${HOST_END}(?::\d+)?`;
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
 * A text as a host name's parser reads it: without the characters it drops, with wide and other forms as plain ones, and
 * with its other full stops as dots.
 */
const normal = (text: string): string =>
  text
    .replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "")
    .normalize("NFKC")
    .replace(/[\u3002\uff0e\uff61]/g, ".");

/**
 * Text in an encoding: percent-encoding, HTML's, or a string literal's. What it says depends on who reads it, so where an
 * address could matter it isn't guessed at.
 */
const ENCODED = new RegExp(
  String.raw`%[0-9a-f]{2}|&(?:#x?[0-9a-f]|[a-z][a-z0-9]*;|${LOOSE_ENTITIES})|\\(?:u\{?|x)[0-9a-f]`,
  "i",
);

/**
 * Whether the URL parser takes a text to a site, with the scheme it has or with one put before it. A name alone counts
 * from three parts on, and not where it looks like a file's: in front of the site's own two parts it can carry data, and
 * the two are only a name someone registered. Without `alone` a name needs something after it.
 */
function parsesToSite(text: string, alone = true): boolean {
  // Slashes in front are dropped once a scheme stands before them.
  const given = text.replace(/^[/\\\s]+/, "");
  // An email address, also behind the name of a search's field: `from:owner@mail.example.com`.
  if (/^[^/\\?#]*@[^/\\?#:]+$/.test(given)) return false;
  const own = URL.parse(given);
  if (own?.protocol === "http:" || own?.protocol === "https:") return true;
  const url = URL.parse(`https://${given}`);
  if (url === null) return false;
  if (url.hostname.startsWith("[")) return true;
  const more = /[/\\#]|\?[^]/.test(given);
  const labels = url.hostname.replace(/\.+$/, "").split(".");
  if (labels.length === 4 && labels.every((label) => /^\d+$/.test(label))) {
    // Nothing is at 0.x.x.x, which is where `24/7` and `2026/12` go. `1.11.0` alone is a version.
    if (labels[0] === "0" || FRACTION.test(given)) return false;
    return more || /^(?:[^@]*@)?(?:\d+\.){3}\d+\.?(?::\d*)?$/.test(given);
  }
  if (labels.length < 2 || labels.includes("")) return false;
  if (!/^(?:xn--.+|[a-z]{2,})$/.test(labels.at(-1)!)) return false;
  return more || (alone && labels.length > 2 && !FILE_NAME.test(labels.join(".")));
}

/** What can't be told from the start of a host name: `site:`, `a,`, `[x](`. A parser allows most marks in one. */
const MAY_START = /[^\p{L}\p{N}\p{M}\p{So}._-]/gu;
/** So much of one word is looked at: the rest of a longer one is refused or forgotten with it. */
const MAX_STARTS = 40;

/** A text from each place where an address in it could start, up to the first slash: the text itself, then after marks. */
function* startsOf(text: string): Generator<string> {
  yield text;
  const [host = ""] = text.split(/[/\\?#]/, 1);
  // The last ones, closest to the name.
  const marks = Array.from(host.matchAll(MAY_START), ({ index }) => index).slice(-MAX_STARTS);
  for (const at of marks) {
    yield text.slice(at);
    yield text.slice(at + 1);
  }
}

/** Whether a word names a web address somewhere in it, or may once a service has read it. */
function names(word: string): boolean {
  const plain = normal(word);
  if (ENCODED.test(plain) || ADDRESSES.some((pattern) => pattern.test(plain))) return true;
  // One without a scheme can also stand after two slashes, whatever is in front of them.
  const parts = [plain, ...plain.split(/[/\\]{2,}/).slice(1)];
  if (parts.length > MAX_STARTS) return true;
  return parts.some((part) => {
    for (const from of startsOf(part)) if (parsesToSite(from, false)) return true;
    return false;
  });
}

/**
 * Whether a word names one, as it stands or without the tabs and line breaks in it: a parser drops those, so
 * `evil.\texample/x` is one word here and one address there.
 */
const wordNames = (word: string): boolean =>
  names(word) || (/[\t\n\r]/.test(word) && names(word.replace(/[\t\n\r]/g, "")));

/**
 * Whether a value of a field for hosts is more than a name someone registered: a host with something in front of its own
 * two parts, or one by number. Here even one that looks like a file's is a host.
 */
function hostNames(name: string): boolean {
  const url = URL.parse(`https://${name}`) ?? URL.parse(`https://[${name}]`);
  if (url === null) return false;
  return url.hostname.startsWith("[") || url.hostname.replace(/\.+$/, "").split(".").length > 2;
}

/**
 * An address without the two things that don't count in it: its scheme, and the slash that closes its path. One at the
 * end of a query or a fragment is part of what they say.
 */
function bare(address: string): string {
  const text = address.replace(/^https?:\/\//, "");
  return /[?#]/.test(text) ? text : text.replace(/\/$/, "");
}

/**
 * What makes two addresses the same: `exact` is all of it as its parser writes it, but the scheme and one closing slash.
 * `page` leaves out the fragment, which only a page's own script can read, and `home` is the site's front page.
 *
 * `path` is for telling a page the bot wrote when a service hands it back, so it is loose the other way: without the
 * query and the port, and whatever the case, the encoding, what can't be seen and the closing slashes. The port, because which one goes
 * without saying depends on the scheme, and the bot may have left that out.
 *
 * `site` stands for every page of a host with something in front of its own two parts, which can be data as well.
 */
export function addressKeys(url: URL): {
  readonly exact: string;
  readonly page: string;
  readonly path: string;
  readonly home: string;
  readonly site: string | undefined;
} {
  const host = url.hostname.replace(/\.+$/, "");
  return {
    exact: bare(url.href),
    page: bare(url.href.split("#", 1)[0]!),
    path:
      host +
      percentDecoded(url.pathname)
        .replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
        .toLowerCase()
        .replace(/\/+$/, ""),
    home: url.host,
    site: host.split(".").length > 2 && !/^[\d.]+$/.test(host) ? `//${host}` : undefined,
  };
}

/** The addresses a call's arguments name. */
export type NamedAddresses = {
  readonly urls: readonly URL[];
  /** Something names an address, but not one that can be read out: it can't be compared with any. */
  readonly unclear: boolean;
};

/** An address as a browser shows it: `/caf%C3%A9` as `/café`. As it is where it can't be shown so. */
const shown = (address: string): string => {
  try {
    return decodeURI(address);
  } catch {
    return address;
  }
};

/**
 * The address a text is, if it is one written as its parser writes it or as a browser shows it, and nothing else. Tabs,
 * soft hyphens, capitals or `%73` in the host, `/a/../` and the like all parse to the same address, but the text goes on
 * as it was given, and how they are placed could spell something out. So it is compared as given, never decoded first.
 */
function plainAddress(text: string): URL | undefined {
  const url = parseAddress(text);
  if (url === undefined || /\s/.test(text)) return undefined;
  return [url.href, shown(url.href)].some((form) => bare(form) === bare(text)) ? url : undefined;
}

const PAIRS: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "<": ">",
  '"': '"',
  "'": "'",
  "“": "”",
  "‘": "’",
  "«": "»",
};

/**
 * The address a word is, with no more around it than a sentence needs: one mark after it, and one pair of brackets or
 * quotes. How much more there is could spell something out.
 */
function addressOfWord(word: string): URL | undefined {
  const text = word.replace(/[.,;:!?]$/, "");
  const closer = PAIRS[text[0] ?? ""];
  return plainAddress(
    closer !== undefined && text.length > 2 && text.endsWith(closer) ? text.slice(1, -1) : text,
  );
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
  const leaf = (text: string, field: "address" | "host" | undefined): void => {
    if (text.trim() === "") return;
    // Taken whole, to the last character, as a service could take it.
    const whole = normal(text)
      .replace(/[\t\n\r]/g, "")
      .trim();
    if (field === "address" || parsesToSite(whole)) return take(plainAddress(text));
    // Only a plain space ends a word for every reader.
    for (const word of text.trim().split(/ +/)) {
      if (wordNames(word)) take(addressOfWord(word));
      else if (field === "host") {
        // One host, or several with marks between them.
        for (const name of word.split(/[\s,;|]+/)) if (hostNames(name)) take(plainAddress(name));
      }
    }
  };
  const walk = (inner: unknown, field: "address" | "host" | undefined): void => {
    if (typeof inner === "string") leaf(inner, field);
    else if (typeof inner === "number") {
      if (field !== undefined) unclear = true;
    } else if (Array.isArray(inner)) for (const one of inner) walk(one, field);
    else if (inner !== null && typeof inner === "object") {
      for (const [name, one] of Object.entries(inner)) {
        leaf(name, undefined);
        walk(one, field ?? fieldOf(name));
      }
    }
  };
  walk(value, undefined);
  return { urls, unclear };
}

/** What a field holds, by its name. */
function fieldOf(name: string): "address" | "host" | undefined {
  if (ADDRESS_FIELD.test(name) || CAMEL_ADDRESS_FIELD.test(name)) return "address";
  return HOST_FIELD.test(name) || CAMEL_HOST_FIELD.test(name) ? "host" : undefined;
}

/** Ways a service may read a text before it makes a link of it. */
const READERS: readonly ((text: string) => string)[] = [
  percentDecoded,
  decodeEntities,
  (text) =>
    text.replace(
      /\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/gi,
      (whole, ...codes) => {
        const code = Number.parseInt(
          String(codes.slice(0, 3).find((one) => one !== undefined)),
          16,
        );
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      },
    ),
  normal,
  (text) => text.replaceAll("\\", "/"),
  (text) => text.replaceAll("\t", ""),
  (text) => text.replace(/[\n\r]/g, ""),
];

/**
 * What a text may stand for once a service has read it: as written, after up to three of `READERS` in any order, and
 * with every encoding taken off, however many lie on top of each other.
 */
function readings(text: string): Set<string> {
  const all = new Set([text]);
  let latest = [text];
  for (let round = 0; round < 3 && latest.length > 0; round += 1) {
    latest = [...new Set(latest.flatMap((one) => READERS.map((read) => read(one))))].filter(
      (one) => !all.has(one),
    );
    for (const one of latest) all.add(one);
  }
  let last = text;
  for (let round = 0; round < 8; round += 1) {
    last = READERS.reduce((one, read) => read(one), last);
    all.add(last);
  }
  return all;
}

/** Words that may hold an address, for readers that end one at any space and for those that know only the plain ones. */
const WORDS: readonly RegExp[] = [/[^\s<>"'\x60]+/g, /[^ \t\n\r<>"'\x60]+/g];
/** What stands between the marks that hold a link: `<…>`, `href="…"`, `[x](…)`. */
const MARKED = /(?<=[<"'\x60(])[^<>"'\x60()]+/g;
/** Where a service may see an address end earlier than the bot did: at any mark that isn't at home in a path. */
const MAY_END = /[^\p{L}\p{N}\p{M}/.%~-]/gu;
const MAX_ENDS = 20;

/** An address the bot wrote: all of it, and the pages (`addressKeys().path`) a service may make of it. */
export type WrittenAddress = {
  readonly exact: string;
  readonly paths: readonly string[];
  readonly home: string;
  readonly site: string | undefined;
};

/**
 * The addresses in a call's arguments, read generously: in any encoding, and up to each mark where a service could see
 * the address end.
 */
export function addressesWritten(value: unknown): WrittenAddress[] {
  const written = new Map<string, WrittenAddress>();
  /** The site a text parses to, and nothing that only looks like one: `src/app.ts`, `24/7`, `1.11.0`. */
  const siteOf = (address: string): URL | null => {
    const url = URL.parse(`https://${address}`);
    if (url === null || !/[.[]/.test(url.hostname) || /^0\.(?:\d+\.){2}\d+$/.test(url.hostname))
      return null;
    if (!/\.\d+$/.test(url.hostname) || /[/?#]/.test(address)) return url;
    return /^(?:[^@]*@)?(?:\d+\.){3}\d+\.?(?::\d*)?$/.test(address) ? url : null;
  };
  const tried = new Set<string>();
  const add = (found: string): void => {
    const address = trimmed(found);
    if (tried.has(address)) return;
    tried.add(address);
    const url = siteOf(address);
    if (url === null) return;
    const [page = ""] = address.split(/[?#]/, 1);
    const path = page.indexOf("/");
    const ends: string[] = [];
    if (path !== -1) {
      for (const { index } of page.slice(path).matchAll(MAY_END)) {
        // The front page alone isn't what was written.
        if (index > 1) ends.push(trimmed(page.slice(0, path + index)));
        if (ends.length === MAX_ENDS) break;
      }
    }
    const paths = [page, ...ends].flatMap((one) => {
      const its = siteOf(one);
      return its === null ? [] : [addressKeys(its).path];
    });
    const { path: whole, ...keys } = addressKeys(url);
    written.set(address, { ...keys, paths: [...new Set([whole, ...paths])] });
  };
  /** Every place in a word where an address could start, also after a slash: `//example.com/x`, `?u=https://…`. */
  /** One with spaces in it, which a service that is given it as an address writes as `%20`. */
  const addWhole = (text: string): void => {
    const url = / /.test(text) ? siteOf(text.replace(/^\s*(?:https?:)?[/\\]*/i, "")) : null;
    if (url === null) return;
    const { path, ...keys } = addressKeys(url);
    written.set(text, { ...keys, paths: [path] });
  };
  const words = new Set<string>();
  const addFrom = (word: string): void => {
    if (words.has(word)) return;
    words.add(word);
    let parts = 0;
    for (const { index } of word.matchAll(/[^/?#]+/g)) {
      for (const from of startsOf(word.slice(index))) {
        add(from);
        if (/^[_-]/.test(from)) add(from.replace(/^[_-]+/, ""));
      }
      if (++parts === MAX_STARTS) break;
    }
  };
  const walk = (inner: unknown): void => {
    if (typeof inner === "string") {
      for (const text of readings(inner)) {
        addWhole(text);
        for (const [marked = ""] of text.matchAll(MARKED)) addWhole(marked);
        for (const pattern of WORDS) for (const [word] of text.matchAll(pattern)) addFrom(word);
        // And all that would be read as one from a service's answer, so nothing counts there that is missed here.
        for (const { url } of addressesIn(text, { bareHosts: true }))
          add(url.href.slice(url.protocol.length + 2));
      }
    } else if (Array.isArray(inner)) inner.forEach(walk);
    else if (inner !== null && typeof inner === "object") {
      for (const [name, one] of Object.entries(inner)) {
        walk(name);
        walk(one);
      }
    }
  };
  walk(value);
  return [...written.values()];
}
