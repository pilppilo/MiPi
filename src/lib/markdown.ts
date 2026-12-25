/**
 * The markdown the model writes, parsed for the doors that show it formatted: the web transcript renders the tree as
 * React elements (`src/client/Markdown.tsx`), and Telegram renders the inline part as its HTML subset
 * (the Telegram door's `html.ts`). Nothing here produces markup: what a door makes of a node is up to the door, so text can never
 * become a tag.
 *
 * Inline: code is read before anything else, so `*` and `_` inside code stay as they are; `_` and `__` are emphasis
 * only at word boundaries, so `MIPI_DAILY_RUN_CAP` keeps its underscores; a marker without its partner stays literal,
 * so spans are always well nested. Links are `[text](http(s)://…)`, `<http(s)://…>` and an `http(s)://` address in the
 * text: any other scheme stays text.
 */
import { addressesIn, parseAddress } from "./web-address.ts";

export type Inline =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "code"; readonly text: string }
  | {
      readonly type: "link";
      readonly href: string;
      /** An address written without a name; its only child is the address as written. Telegram links those itself. */
      readonly bare?: true;
      readonly children: readonly Inline[];
    }
  | { readonly type: "strong" | "em" | "strike"; readonly children: readonly Inline[] };

export const LINK = /^\[([^\]\n]+)\]\((https?:\/\/[^\s()<>"]+)\)/;

const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/gi;

/** An address without a name: where it ends (after the `>` of `<…>`), its text as written, and where it goes. */
type BareLink = { readonly end: number; readonly text: string; readonly href: string };

/**
 * The address that starts at `start`, which must be its scheme. `addressesIn` says where one ends. Here it also ends at
 * a doubled marker or an em dash, which no web address holds, and never keeps a closing `_`.
 */
function addressAt(text: string, start: number): BareLink | undefined {
  const stop = text.slice(start).search(/\s|—|\*\*|~~/);
  let end = stop === -1 ? text.length : start + stop;
  for (;;) {
    const found = addressesIn(text.slice(start, end))[0];
    if (found === undefined || found.start !== 0) return undefined;
    end = start + found.end;
    if (text[end - 1] !== "_") {
      return { end, text: text.slice(start, end), href: found.url.href };
    }
    // Without the `_`, what stood before it is at the end now, so it is read again.
    while ("_.,;:!?*~".includes(text[end - 1]!)) end -= 1;
  }
}

/** The addresses in a line that have no name, by where they start (at the `<` of `<…>`). */
function bareLinks(text: string): ReadonlyMap<number, BareLink> {
  const links = new Map<number, BareLink>();
  for (let at = text.indexOf("://"); at !== -1; at = text.indexOf("://", at + 1)) {
    const scheme = /https?$/i.exec(text.slice(Math.max(0, at - 5), at));
    if (scheme === null) continue;
    const start = at - scheme[0].length;
    // Not inside a word, but right after a `_`, which may open emphasis.
    if (isWord(text[start - 1])) continue;
    const link = addressAt(text, start);
    if (link === undefined) continue;
    links.set(start, link);
    // The next one can't start inside this one.
    at = link.end - 1;
  }
  for (const match of text.matchAll(AUTOLINK)) {
    const url = parseAddress(match[1]!);
    if (url === undefined) continue;
    links.set(match.index, {
      end: match.index + match[0].length,
      text: match[1]!,
      href: url.href,
    });
  }
  return links;
}

const NO_LINKS: ReadonlyMap<number, BareLink> = new Map();

const MARKERS = [
  { marker: "**", type: "strong" },
  { marker: "__", type: "strong" },
  { marker: "~~", type: "strike" },
  { marker: "*", type: "em" },
  { marker: "_", type: "em" },
] as const;

const isSpace = (char: string | undefined): boolean => char === undefined || /\s/.test(char);
const isWord = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);
const underscored = (marker: string): boolean => marker.startsWith("_");

function canOpen(text: string, at: number, marker: string): boolean {
  const after = text[at + marker.length];
  if (isSpace(after)) return false;
  // `**` is read before `*`: a lone `*` right before another is not an opener.
  if (marker.length === 1 && after === marker) return false;
  return !underscored(marker) || !isWord(text[at - 1]);
}

function canClose(text: string, at: number, marker: string): boolean {
  if (isSpace(text[at - 1])) return false;
  const after = text[at + marker.length];
  if (marker.length === 1 && (after === marker || text[at - 1] === marker)) return false;
  return !underscored(marker) || !isWord(after);
}

/**
 * Where the span opened just before `start` closes, or -1. The span holds at least one character, so `****` stays
 * literal. Code spans and links, named or not, are opaque: a marker inside one closes nothing.
 */
function closing(
  text: string,
  start: number,
  marker: string,
  bare: ReadonlyMap<number, BareLink>,
): number {
  // From `start` itself, so a code span or link that opens the span is skipped whole too.
  for (let at = start; at <= text.length - marker.length; at++) {
    if (text[at] === "`") {
      const end = text.indexOf("`", at + 1);
      if (end !== -1) {
        at = end;
        continue;
      }
    }
    if (text[at] === "[") {
      const link = LINK.exec(text.slice(at));
      if (link !== null) {
        at += link[0].length - 1;
        continue;
      }
    }
    const address = bare.get(at);
    if (address !== undefined) {
      at = address.end - 1;
      continue;
    }
    // Not right at the start: an empty span (`****`) stays literal.
    if (at === start) continue;
    if (!text.startsWith(marker, at) || !canClose(text, at, marker)) continue;
    // `***`: the double marker closes at its last two, leaving the first to close an inner single one.
    if (marker.length === 2 && text[at + 2] === marker[0]) continue;
    return at;
  }
  return -1;
}

/** One line's inline markdown, as nodes. Adjacent text is merged into one node. */
export const parseInline = (text: string): Inline[] => inlineNodes(text, false);

/** `named`: the text is a link's own name, so an address in it is not a second link. */
function inlineNodes(text: string, named: boolean): Inline[] {
  const nodes: Inline[] = [];
  const bare = named ? NO_LINKS : bareLinks(text);
  const pushText = (value: string) => {
    const last = nodes.at(-1);
    if (last?.type === "text") nodes[nodes.length - 1] = { type: "text", text: last.text + value };
    else nodes.push({ type: "text", text: value });
  };
  let at = 0;
  while (at < text.length) {
    const char = text[at]!;
    if (char === "`") {
      const end = text.indexOf("`", at + 1);
      if (end > at + 1) {
        nodes.push({ type: "code", text: text.slice(at + 1, end) });
        at = end + 1;
        continue;
      }
    }
    if (char === "[") {
      const link = LINK.exec(text.slice(at));
      if (link !== null) {
        nodes.push({ type: "link", href: link[2]!, children: inlineNodes(link[1]!, true) });
        at += link[0].length;
        continue;
      }
    }
    const address = bare.get(at);
    if (address !== undefined) {
      nodes.push({
        type: "link",
        href: address.href,
        bare: true,
        children: [{ type: "text", text: address.text }],
      });
      at = address.end;
      continue;
    }
    const span = MARKERS.find(({ marker }) => text.startsWith(marker, at));
    if (span !== undefined && canOpen(text, at, span.marker)) {
      const end = closing(text, at + span.marker.length, span.marker, bare);
      if (end !== -1) {
        nodes.push({
          type: span.type,
          children: inlineNodes(text.slice(at + span.marker.length, end), named),
        });
        at = end + span.marker.length;
        continue;
      }
    }
    pushText(char);
    at += 1;
  }
  return nodes;
}

// ---- Blocks (the web door; Telegram has no lists or paragraphs of its own) ----

/** An opening fence: its info string has no backtick (CommonMark), so "```foo```" on one line is not a fence. */
export const OPEN_FENCE = /^\s*```([^`]*)$/;
/** A closing fence has nothing after it; a fence with an info string inside a block is content. */
export const CLOSE_FENCE = /^\s*```\s*$/;
/** A code block's language is kept only when it is this simple. */
const LANGUAGE = /^[A-Za-z0-9_+-]{1,20}$/;

/** A fence's language, when it is one a class name may carry. */
export const languageOf = (info: string): string | undefined => {
  const word = info.trim().split(/\s+/)[0] ?? "";
  return LANGUAGE.test(word) ? word : undefined;
};

export type Block =
  /** Lines of one paragraph, each its own inline run (shown with line breaks between). */
  | { readonly type: "paragraph"; readonly lines: readonly (readonly Inline[])[] }
  | {
      readonly type: "heading";
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly children: readonly Inline[];
    }
  | { readonly type: "code"; readonly language?: string; readonly text: string }
  | { readonly type: "quote"; readonly blocks: readonly Block[] }
  | List
  | { readonly type: "rule" }
  | {
      readonly type: "table";
      /** Each column's alignment, from the delimiter row; `undefined` when it sets none. */
      readonly align: readonly TableAlign[];
      readonly header: readonly (readonly Inline[])[];
      /** Every row has exactly one cell per column: short rows are padded, long ones cut (GFM). */
      readonly rows: readonly (readonly (readonly Inline[])[])[];
    };

export type List = {
  readonly type: "list";
  readonly ordered: boolean;
  /** The first number of an ordered list. */
  readonly start: number;
  readonly items: readonly ListItem[];
};

export type ListItem = {
  /** Whether its box is ticked (`- [x]`); undefined for an item without a box. */
  readonly checked: boolean | undefined;
  readonly children: readonly Inline[];
  /** The lists under it, one level deep: more than one when bullets and numbers follow each other. */
  readonly lists: readonly List[];
};

export type TableAlign = "left" | "center" | "right" | undefined;

/** A closing run of `#` is dropped only after a space (CommonMark), so `## C#` keeps its `#`. */
const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const NUMBERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
/** A tick box needs a space after it, so `[x](https://…)` stays a link. */
const TICK_BOX = /^\[([ xX])\]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;

/** A GFM delimiter row: cells of dashes with optional colons, at least one pipe (`---|---` or `| :-- |`). */
const TABLE_DELIMITER = /^\s{0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * A table row's cells. A pipe inside a code span or escaped as `\|` is content, not a boundary; one leading and one
 * trailing pipe are optional.
 */
export function tableCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  const text = line.trim();
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    const end = char === "`" ? text.indexOf("`", at + 1) : -1;
    if (char === "\\" && text[at + 1] === "|") {
      cell += "|";
      at += 1;
    } else if (end !== -1) {
      // A closed code span is copied whole, but `\|` in it is still a pipe (GFM); a lone backtick protects nothing.
      cell += text.slice(at, end + 1).replaceAll("\\|", "|");
      at = end;
    } else if (char === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell);
  if (text.startsWith("|")) cells.shift();
  if (text.endsWith("|") && !text.endsWith("\\|") && cells.length > 0) cells.pop();
  return cells.map((value) => value.trim());
}

/** Whether `header` and `delimiter` open a table: a delimiter row with a pipe, and as many cells as the header. */
function opensTable(header: string, delimiter: string | undefined): boolean {
  if (delimiter === undefined || !header.includes("|") || !delimiter.includes("|")) return false;
  if (!TABLE_DELIMITER.test(delimiter)) return false;
  return tableCells(header).length === tableCells(delimiter).length;
}

const alignOf = (cell: string): TableAlign => {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  return left && right ? "center" : right ? "right" : left ? "left" : undefined;
};

/** Block quotes nested deeper than this are read as text, so `> > > …` can't recurse without end. */
export const MAX_QUOTE_DEPTH = 8;

/** Whether `line` starts a block that ends a paragraph or a table: a fence, heading, rule, quote or list item. */
const startsBlock = (line: string, depth: number): boolean =>
  OPEN_FENCE.test(line) ||
  HEADING.test(line) ||
  RULE.test(line) ||
  (depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) ||
  BULLET.test(line) ||
  NUMBERED.test(line);

type ListLine = {
  readonly indent: number;
  /** The item's number; undefined for a bullet. */
  readonly number: number | undefined;
  readonly text: string;
};

function listLine(line: string | undefined): ListLine | undefined {
  if (line === undefined || RULE.test(line)) return undefined;
  const bullet = BULLET.exec(line);
  const numbered = bullet === null ? NUMBERED.exec(line) : null;
  const found = bullet ?? numbered;
  if (found === null) return undefined;
  return {
    indent: found[1]!.replaceAll("\t", "    ").length,
    number: numbered === null ? undefined : Number(numbered[2]),
    text: found.at(-1)!,
  };
}

type OpenItem = Omit<ListItem, "lists"> & { readonly lists: OpenList[] };
type OpenList = Omit<List, "items"> & { readonly items: OpenItem[] };

const openList = ({ number }: ListLine): OpenList => ({
  type: "list",
  ordered: number !== undefined,
  start: number ?? 1,
  items: [],
});

function listItem(text: string): OpenItem {
  const box = TICK_BOX.exec(text);
  return {
    checked: box === null ? undefined : box[1] !== " ",
    children: parseInline(box === null ? text : box[2]!),
    lists: [],
  };
}

/**
 * The list that opens with `first` at `index`, and the line after it. An item indented at least two more than the last
 * one of the first level goes under it, however deep, so a numbered list keeps counting across its bullets.
 */
function readList(
  lines: readonly string[],
  index: number,
  first: ListLine,
): { readonly list: List; readonly next: number } {
  const list = openList(first);
  let next = index;
  let indent = first.indent;
  for (
    let line: ListLine | undefined = first;
    line !== undefined;
    next += 1, line = listLine(lines[next])
  ) {
    const parent = list.items.at(-1);
    const ordered = line.number !== undefined;
    if (parent !== undefined && line.indent >= indent + 2) {
      let under = parent.lists.at(-1);
      if (under === undefined || under.ordered !== ordered) {
        under = openList(line);
        parent.lists.push(under);
      }
      under.items.push(listItem(line.text));
      continue;
    }
    if (ordered !== list.ordered) break;
    list.items.push(listItem(line.text));
    indent = line.indent;
  }
  return { list, next };
}

/**
 * A reply's markdown as blocks: fenced code, headings, rules, block quotes, bullet and numbered lists (two levels, with
 * tick boxes), GFM tables, and paragraphs. A fence still open at the end (a reply still streaming)
 * runs to the end as code; a table shows once its delimiter row has arrived.
 */
export function parseMarkdown(markdown: string, depth = 0): Block[] {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const blocks: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    const fence = OPEN_FENCE.exec(line);
    if (fence !== null) {
      let end = lines.findIndex((candidate, at) => at > index && CLOSE_FENCE.test(candidate));
      if (end === -1) end = lines.length;
      const language = languageOf(fence[1] ?? "");
      blocks.push({
        type: "code",
        ...(language === undefined ? {} : { language }),
        text: lines.slice(index + 1, end).join("\n"),
      });
      index = end + 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push({
        type: "heading",
        level: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
        children: parseInline(heading[2]!),
      });
      index += 1;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      index += 1;
      continue;
    }
    if (depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index]!)) {
        quoted.push(QUOTE.exec(lines[index]!)![1]!);
        index += 1;
      }
      blocks.push({ type: "quote", blocks: parseMarkdown(quoted.join("\n"), depth + 1) });
      continue;
    }
    if (opensTable(line, lines[index + 1])) {
      const header = tableCells(line);
      const align = tableCells(lines[index + 1]!).map(alignOf);
      const columns = header.length;
      const fit = (cells: readonly string[]): Inline[][] =>
        Array.from({ length: columns }, (_, column) => parseInline(cells[column] ?? ""));
      const rows: Inline[][][] = [];
      index += 2;
      // The table ends at a line without a pipe or one that starts another block. GFM would take a plain line as a
      // row too, but a model often writes its next sentence straight under a table.
      while (
        index < lines.length &&
        lines[index]!.includes("|") &&
        !startsBlock(lines[index]!, depth)
      ) {
        rows.push(fit(tableCells(lines[index]!)));
        index += 1;
      }
      blocks.push({
        type: "table",
        align,
        header: fit(header),
        rows,
      });
      continue;
    }
    const item = listLine(line);
    if (item !== undefined) {
      const { list, next } = readList(lines, index, item);
      blocks.push(list);
      index = next;
      continue;
    }
    const paragraph: Inline[][] = [];
    while (index < lines.length) {
      const next = lines[index]!;
      if (
        next.trim().length === 0 ||
        startsBlock(next, depth) ||
        // A table interrupts a paragraph (GFM), so "Workers:\n| a | b |\n|---|---|" is text, then a table.
        opensTable(next, lines[index + 1])
      ) {
        break;
      }
      paragraph.push(parseInline(next.trim()));
      index += 1;
    }
    blocks.push({ type: "paragraph", lines: paragraph });
  }
  return blocks;
}
