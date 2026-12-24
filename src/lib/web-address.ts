/**
 * Web addresses in text and in a call's arguments, for the address rule (MIPI-202, `src/agent/permission.ts`). An
 * address can carry data to whoever runs that site. Nothing here opens anything.
 *
 * - `addressesIn` reads the addresses out of a text.
 * - `namedAddresses` reads those a call's arguments give a service: in the fields that are for one, and `http(s)://`
 *   anywhere. It doesn't guess what else a service might take for one (owner's decision, 2026-12-24): that has no end,
 *   and it refused ordinary searches. `docs/vault.md` names the limit.
 * - `addressesWritten` reads those the bot wrote, to tell them when a service hands them back.
 */

/** Where a bare host can start: not inside a word, a longer host or a path (`src/app.ts`, `/vercel/next.js`). */
const HOST_START = String.raw`(?<![\p{L}\p{N}_/-])(?<![\p{L}\p{N}_-]\.)`;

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
 * `path` and `site` are for telling what the bot wrote when a service hands it back, so they are loose the other way.
 * `path` is the page without its query and port (which port goes without saying depends on the scheme), whatever the
 * case, the encoding and the closing slashes. `site` stands for every page of a host by number, or of one with
 * something in front of its own two parts, which can be data as well.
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
    path: host + percentDecoded(url.pathname).toLowerCase().replace(/\/+$/, ""),
    home: url.host,
    site: host.startsWith("[") || host.split(".").length > 2 ? `//${host}` : undefined,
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

/** A link in a text, up to the next space. `http://` alone is a word like any other. */
const LINK = /https?:\/\/(?=\S*[\p{L}\p{N}])\S*/giu;

/**
 * The `http(s)://` addresses in a text, each up to the next space. The text goes on as it was given, so one counts only
 * where it is written plainly, with no more after it than a sentence needs: one mark, and the bracket or quote that
 * closes one opened before it. Undefined for any other.
 */
function linksIn(text: string): (URL | undefined)[] {
  return Array.from(text.matchAll(LINK), ({ 0: raw, index }) => {
    const link = raw.replace(/[.,;:!?]$/, "");
    const last = link.at(-1) ?? "";
    // `(see https://example.com/x)`: a round or square one that the address itself didn't open.
    const opener = { ")": "(", "]": "[" }[last];
    const closes =
      opener === undefined
        ? PAIRS[text[index - 1] ?? ""] === last
        : link.split(last).length > link.split(opener).length;
    return plainAddress(closes ? link.slice(0, -1) : link);
  });
}

/** What a field is for: a web address, or the name of a host. */
type AddressField = "address" | "host";

/** Fields for an address, by the last word of their name (`page_url`, `sourceUrls`). */
const ADDRESS_FIELD = /(?:^|[^a-z])(?:url|uri|href|link|website)s?$/i;
const CAMEL_ADDRESS_FIELD = /[a-z0-9](?:Url|URL|Uri|URI|Href|Link|Website)s?$/;
const HOST_FIELD = /(?:^|[^a-z])(?:domain|host|hostname|server|origin|endpoint)s?$/i;
const CAMEL_HOST_FIELD = /[a-z0-9](?:Domain|Host|Hostname|HostName|Server|Origin|Endpoint)s?$/;

function fieldByName(name: string): AddressField | undefined {
  if (ADDRESS_FIELD.test(name) || CAMEL_ADDRESS_FIELD.test(name)) return "address";
  return HOST_FIELD.test(name) || CAMEL_HOST_FIELD.test(name) ? "host" : undefined;
}

/** The same by a JSON Schema's `format`, whatever the field is called. */
const FIELD_BY_FORMAT: ReadonlyMap<unknown, AddressField> = new Map<unknown, AddressField>([
  ...["uri", "uri-reference", "iri", "iri-reference", "url"].map(
    (one) => [one, "address"] as const,
  ),
  ...["hostname", "idn-hostname", "ipv4", "ipv6"].map((one) => [one, "host"] as const),
]);

type SchemaNode = Readonly<Record<string, unknown>>;

const isNode = (value: unknown): value is SchemaNode =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A tool's schema as its service wrote it. Every step gives all nodes that may describe a value. */
class ArgumentSchema {
  readonly #root: unknown;

  constructor(text: string | undefined) {
    try {
      this.#root = text === undefined ? undefined : JSON.parse(text);
    } catch {
      this.#root = undefined;
    }
  }

  root(): SchemaNode[] {
    return this.#all([this.#root]);
  }

  /** The nodes for an object's field. */
  field(nodes: readonly SchemaNode[], name: string): SchemaNode[] {
    return this.#all(
      nodes.flatMap(({ properties, patternProperties, additionalProperties }) => {
        if (isNode(properties) && Object.hasOwn(properties, name)) return [properties[name]];
        // Which pattern fits isn't looked at: the service wrote it, and it could be a slow one.
        const byPattern = isNode(patternProperties) ? Object.values(patternProperties) : [];
        return [...byPattern, additionalProperties];
      }),
    );
  }

  /** The nodes for one place in a list. */
  item(nodes: readonly SchemaNode[], at: number): SchemaNode[] {
    return this.#all(
      nodes.map(({ prefixItems, items, additionalItems }) => {
        // Older schemas list the first places in `items` itself.
        const [places, others] = Array.isArray(items)
          ? [items, additionalItems]
          : [prefixItems, items];
        return Array.isArray(places) && at < places.length ? places[at] : others;
      }),
    );
  }

  /** These with every alternative they offer, and what they point to in the same schema (`#/$defs/Page`). */
  #all(given: readonly unknown[]): SchemaNode[] {
    const nodes = new Set<SchemaNode>();
    const waiting = [...given];
    while (waiting.length > 0) {
      const node = waiting.pop();
      if (!isNode(node) || nodes.has(node)) continue;
      nodes.add(node);
      waiting.push(...[node["anyOf"], node["oneOf"], node["allOf"]].flat());
      const ref = node["$ref"];
      if (typeof ref === "string" && ref.startsWith("#/")) {
        waiting.push(
          ref
            .slice(2)
            .split("/")
            .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
            .reduce<unknown>(
              (at, part) => (isNode(at) && Object.hasOwn(at, part) ? at[part] : undefined),
              this.#root,
            ),
        );
      }
    }
    return [...nodes];
  }
}

function fieldBySchema(nodes: readonly SchemaNode[]): AddressField | undefined {
  const fields = nodes.map(({ format }) => FIELD_BY_FORMAT.get(format));
  return fields.includes("address") ? "address" : fields.find((field) => field !== undefined);
}

/**
 * Whether what stands in a field for hosts is more than a name someone registered, such as `github.com`: a host with
 * something in front of its own two parts, one by number, or a page of one.
 */
function saysMore(host: string): boolean {
  const url = URL.parse(`https://${host}`) ?? URL.parse(`https://[${host}]`);
  if (url === null) return false;
  if (addressKeys(url).site !== undefined) return true;
  return url.hostname.includes(".") && url.href !== `https://${url.host}/`;
}

/**
 * The addresses in a call's arguments, at any depth, for the service that gets them as they were given. In a field for
 * an address, by its name or by the tool's JSON Schema, the whole value has to be one. In a field for a host a plain
 * name passes. Anywhere else, and in the names of fields, only `http(s)://` counts.
 */
export function namedAddresses(value: unknown, schemaText?: string): NamedAddresses {
  const schema = new ArgumentSchema(schemaText);
  const urls: URL[] = [];
  let unclear = false;
  const take = (url: URL | undefined): void => {
    if (url === undefined) unclear = true;
    else urls.push(url);
  };
  const leaf = (text: string, field: AddressField | undefined): void => {
    if (text.trim() === "") return;
    if (field === "address") return take(plainAddress(text));
    linksIn(text).forEach(take);
    if (field !== "host") return;
    // One host, or several with marks between them. A link can hold such marks itself.
    for (const host of text.replace(LINK, " ").split(/[\s,;|]+/)) {
      if (saysMore(host)) take(plainAddress(host) ?? plainAddress(`[${host}]`));
    }
  };
  const walk = (
    inner: unknown,
    field: AddressField | undefined,
    nodes: readonly SchemaNode[],
  ): void => {
    if (typeof inner === "string") leaf(inner, field);
    else if (typeof inner === "number") {
      if (field !== undefined) unclear = true;
    } else if (Array.isArray(inner)) {
      for (const [at, one] of inner.entries()) {
        const own = schema.item(nodes, at);
        walk(one, fieldWithin(field, fieldBySchema(own)), own);
      }
    } else if (inner !== null && typeof inner === "object") {
      for (const [name, one] of Object.entries(inner)) {
        leaf(name, undefined);
        const own = schema.field(nodes, name);
        walk(one, fieldWithin(field, fieldBySchema(own) ?? fieldByName(name)), own);
      }
    }
  };
  walk(value, undefined, schema.root());
  return { urls, unclear };
}

/** What a value inside a field is for: what it says itself, but inside a field for an address always an address. */
const fieldWithin = (
  outer: AddressField | undefined,
  own: AddressField | undefined,
): AddressField | undefined => (outer === "address" ? outer : (own ?? outer));

/**
 * The addresses in a call's arguments as a service would show them again: in the text, also where it is
 * percent-encoded, and in the fields for one.
 */
export function addressesWritten(value: unknown): URL[] {
  const written = new Map<string, URL>();
  const walk = (inner: unknown, field: AddressField | undefined): void => {
    if (typeof inner === "string") {
      const texts = inner.includes("%") ? [inner, percentDecoded(inner)] : [inner];
      const urls = texts.flatMap((text) => addressesIn(text).map(({ url }) => url));
      const whole = field === undefined ? undefined : parseAddress(inner.trim());
      for (const url of whole === undefined ? urls : [...urls, whole]) written.set(url.href, url);
    } else if (Array.isArray(inner)) for (const one of inner) walk(one, field);
    else if (inner !== null && typeof inner === "object") {
      for (const [name, one] of Object.entries(inner)) {
        walk(name, undefined);
        walk(one, fieldWithin(field, fieldByName(name)));
      }
    }
  };
  walk(value, undefined);
  return [...written.values()];
}
