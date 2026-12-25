/**
 * The markdown the model writes, parsed for the doors that show it formatted: the web transcript renders the tree as
 * React elements (`src/client/Markdown.tsx`), and Telegram renders the inline part as its HTML subset
 * (the Telegram door's `html.ts`). markdown-it reads it (MIPI-221), and only its tokens are used: nothing here produces
 * markup. What a door makes of a node is up to the door, so text can never become a tag.
 *
 * The standard rules (CommonMark, GFM's tables) hold, except where a chat with a model needs others:
 *
 * - No indented code, underlined headings, HTML, entities, images or reference links: they stay text, as written.
 * - A backslash hides only a character that marks something here, so a path or a regular expression keeps its own.
 * - Links go to `http(s)://` only, and an address without a name is one too. Any other scheme stays text.
 * - A list's indentation is read loosely (`looseIndent`), and the tree has two levels.
 * - A pipe inside code in a table is content, and a table ends at a line without a pipe.
 * - `**` may close after a punctuation mark with a letter right behind it.
 */
import MarkdownIt, { type StateBlock, type StateInline, type Token } from "markdown-it";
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
  | { readonly type: "strong" | "em" | "strike"; readonly children: readonly Inline[] }
  /** A new line inside a list item. */
  | { readonly type: "break" };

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

/** Blocks nested deeper than this (a quote is one level, a list two) are read as text, so none can recurse without end. */
export const MAX_DEPTH = 16;

// ---- The parser ----

const isWord = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

const markdown = new MarkdownIt("zero", {
  // Past MAX_DEPTH, where `tooDeep` takes over: at its own limit markdown-it drops what is left.
  maxNesting: MAX_DEPTH * 4,
}).enable(
  (
    "fence blockquote hr list heading table " +
    "newline escape backticks strikethrough emphasis link autolink"
  ).split(" "),
);

// Links: http(s) without a login, going where they say.
markdown.validateLink = (href) => /^https?:\/\//i.test(href) && parseAddress(href) !== undefined;
markdown.normalizeLink = (href) => (/[\s<>"]/.test(href) ? (URL.parse(href)?.href ?? href) : href);
markdown.normalizeLinkText = (href) => href;

/** A backslash before anything but these stays, as in `C:\new.txt` and `/\.ts$/`. The escape rule would drop more. */
const ESCAPABLE = "*_`~[]<>#";
markdown.inline.ruler.before("escape", "kept_backslash", (state, silent) => {
  const next = state.src[state.pos + 1];
  if (state.src[state.pos] !== "\\" || (next !== undefined && ESCAPABLE.includes(next)))
    return false;
  if (!silent) state.pending += "\\";
  state.pos += 1;
  return true;
});

/**
 * The address that starts at `start`, which must be its scheme. `addressesIn` says where one ends. Here it also ends at
 * a doubled marker, an em dash or the `](` of a link it names, which no web address holds, and never keeps a closing
 * `_`.
 */
function addressAt(
  text: string,
  start: number,
): { readonly end: number; readonly href: string } | undefined {
  const stop = text.slice(start).search(/\s|—|\*\*|~~|\]\(/);
  let end = stop === -1 ? text.length : start + stop;
  for (let rounds = 0; ; rounds++) {
    const found = addressesIn(text.slice(start, end))[0];
    if (found === undefined || found.start !== 0) return undefined;
    end = start + found.end;
    // Only made-up text needs more than a few rounds, and each reads the address again.
    if (text[end - 1] !== "_" || rounds === 20) return { end, href: found.url.href };
    // Without the `_`, what stood before it is at the end now, so it is read again.
    while ("_.,;:!?*~".includes(text[end - 1]!)) end -= 1;
  }
}

/** An address without a name. The text rule stops at its `:`, with the scheme already read as text. */
function bareLink(state: StateInline, silent: boolean): boolean {
  if (state.linkLevel > 0 || !state.src.startsWith("://", state.pos)) return false;
  const before = state.src.slice(Math.max(0, state.pos - 5), state.pos).toLowerCase();
  const scheme = ["https", "http"].find((one) => before.endsWith(one));
  if (scheme === undefined) return false;
  const start = state.pos - scheme.length;
  // Not inside a word, but right after a `_`, which may open emphasis.
  if (isWord(state.src[start - 1])) return false;
  const address = addressAt(state.src, start);
  if (address === undefined || address.end > state.posMax) return false;
  if (!silent) {
    state.pending = state.pending.slice(0, -scheme.length);
    const open = state.push("link_open", "a", 1);
    open.attrs = [["href", address.href]];
    open.info = "auto";
    state.push("text", "", 0).content = state.src.slice(start, address.end);
    state.push("link_close", "a", -1);
  }
  state.pos = address.end;
  return true;
}
markdown.inline.ruler.push("bare_link", bareLink);

/**
 * `**Note:**text` and `text**(note)**`: CommonMark doesn't let a marker close after punctuation, or open before it,
 * with a letter on its other side, but models write both. `_` keeps the strict rule, for `snake_case`.
 */
class ChatInline extends markdown.inline.State {
  override scanDelims(start: number, canSplitWord: boolean) {
    const scanned = super.scanDelims(start, canSplitWord);
    if (!canSplitWord) return scanned;
    const last = this.src[start - 1] ?? " ";
    const next = this.src[start + scanned.length] ?? " ";
    const opens = isWord(last) && "\"'“‘([{（「".includes(next);
    const closes = isWord(next) && !isWord(last) && !/[\s"'“‘([{（「*~_]/.test(last);
    const closesQuote = isWord(next) && /["']/.test(last) && isWord(this.src[start - 2]);
    return {
      ...scanned,
      can_open: scanned.can_open || opens,
      can_close: scanned.can_close || closes || closesQuote,
    };
  }
}
markdown.inline.State = ChatInline;

/** How wide a list line's marker is with the spaces after it (`- `, `1. `), or undefined for any other line. */
function markerWidth(state: StateBlock, line: number): number | undefined {
  const text = state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]);
  const marker = /^(?:[-*+]|\d{1,9}[.)])(?=(\s+))/.exec(text);
  if (marker === null) return undefined;
  const space = marker[1]!.length;
  return marker[0].length + (space > 4 ? 1 : space);
}

/** Moves a list line to `column`. The spaces before it are left out, since a line's text is cut by counting them. */
function moveLine(state: StateBlock, line: number, column: number): void {
  if (column < state.sCount[line]!) {
    state.bMarks[line]! += state.tShift[line]!;
    state.tShift[line] = 0;
    state.bsCount[line] = 0;
  }
  state.sCount[line] = column;
}

/**
 * Reads a list's indentation as models write it: an item two or more further in than another goes under it. CommonMark
 * wants it under that item's text (three after `1. `), and takes four more for code. This only moves each item's line to
 * the column where the list rule expects it.
 */
function looseIndent(state: StateBlock, startLine: number, endLine: number): boolean {
  const width = markerWidth(state, startLine);
  if (width === undefined) return false;
  /** The items a line could stand under, outermost first: the column as written, and as moved. */
  const items = [{ written: state.sCount[startLine]!, moved: state.sCount[startLine]!, width }];
  if (items[0]!.moved - state.blkIndent >= 4) {
    items[0]!.moved = state.blkIndent;
    moveLine(state, startLine, state.blkIndent);
  }
  for (let line = startLine + 1; line < endLine; line++) {
    if (state.isEmpty(line)) continue;
    const written = state.sCount[line]!;
    if (written < state.blkIndent) break;
    const ownWidth = markerWidth(state, line);
    if (ownWidth === undefined) {
      if (written <= items[0]!.written && state.isEmpty(line - 1)) break;
      continue;
    }
    while (items.length > 1 && written < items.at(-1)!.written) items.pop();
    const last = items.at(-1)!;
    const under = written >= last.written + 2;
    const moved = under ? last.moved + last.width : last.moved;
    if (!under) items.pop();
    items.push({ written, moved, width: ownWidth });
    moveLine(state, line, moved);
  }
  return false;
}
markdown.block.ruler.before("list", "loose_indent", looseIndent);

/** What is nested too deep, as one paragraph of text. */
function tooDeep(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (silent || state.level < MAX_DEPTH) return false;
  let next = startLine + 1;
  while (next < endLine && !state.isEmpty(next) && state.sCount[next]! >= state.blkIndent)
    next += 1;
  state.push("paragraph_open", "p", 1);
  const inline = state.push("inline", "", 0);
  inline.content = state.getLines(startLine, next, state.blkIndent, false).trim();
  inline.children = [];
  state.push("paragraph_close", "p", -1);
  state.line = next;
  return true;
}
markdown.block.ruler.before("table", "too_deep", tooDeep);

/**
 * Ends a table at a line without a pipe. GFM would take a plain line as a row too, but a model often writes its next
 * sentence straight under a table. The table rule asks the rules that may interrupt a quote.
 */
const tableEnd = (state: StateBlock, line: number, _endLine: number, silent: boolean): boolean =>
  silent &&
  state.parentType === "table" &&
  !state.src.slice(state.bMarks[line], state.eMarks[line]).includes("|");
markdown.block.ruler.push("table_end", tableEnd, { alt: ["blockquote"] });

/**
 * The pipes inside code spans, each swapped for a character the text doesn't hold while blocks are read, so the table
 * rule can't cut a cell at one: models write `string | null` in a table without a backslash. A lone backtick protects
 * nothing, and `\|` is the table rule's own.
 */
function shieldPipes(line: string, shield: string): string {
  if (!line.includes("`") || !line.includes("|")) return line;
  let shielded = "";
  for (let at = 0; at < line.length; at++) {
    let end = at;
    if (line[at] === "`") {
      while (line[end + 1] === "`") end += 1;
      const ticks = line.slice(at, end + 1);
      const close = line.indexOf(ticks, end + 1);
      if (close !== -1) {
        shielded += line.slice(at, close + ticks.length).replaceAll(/(?<!\\)\|/g, shield);
        at = close + ticks.length - 1;
        continue;
      }
    }
    shielded += line.slice(at, end + 1);
    at = end;
  }
  return shielded;
}
markdown.core.ruler.before("block", "shield_pipes", (state) => {
  if (state.inlineMode) return;
  let code = 0xe000;
  while (state.src.includes(String.fromCharCode(code))) code += 1;
  const shield = String.fromCharCode(code);
  state.env["shield"] = shield;
  state.src = state.src
    .split("\n")
    .map((line) => shieldPipes(line, shield))
    .join("\n");
});
markdown.core.ruler.after("block", "unshield_pipes", (state) => {
  const shield: unknown = state.env["shield"];
  if (typeof shield !== "string") return;
  for (const token of state.tokens) {
    token.content = token.content.replaceAll(shield, "|");
    token.info = token.info.replaceAll(shield, "|");
  }
});

// ---- Its tokens, as the tree ----

const SPANS: Readonly<Record<string, "strong" | "em" | "strike">> = {
  strong_open: "strong",
  em_open: "em",
  s_open: "strike",
};

type Span =
  | { readonly type: "strong" | "em" | "strike" }
  | { readonly type: "link"; readonly href: string; readonly bare?: true };

/** Inline tokens as lines of nodes. A span open at a line's end is closed there and opened again on the next. */
function inlineLines(tokens: readonly Token[]): Inline[][] {
  const lines: Inline[][] = [];
  /** The spans open now, outermost first, each with what it holds on this line; the first is the line itself. */
  let open: { readonly span?: Span; readonly nodes: Inline[] }[] = [{ nodes: [] }];
  const add = (node: Inline) => {
    const { nodes } = open.at(-1)!;
    const last = nodes.at(-1);
    if (node.type === "text" && last?.type === "text") {
      nodes[nodes.length - 1] = { type: "text", text: last.text + node.text };
    } else if (node.type !== "text" || node.text !== "") nodes.push(node);
  };
  const close = () => {
    const { span, nodes } = open.pop()!;
    if (span === undefined || nodes.length === 0) return;
    if (span.type === "link" && span.href === "") nodes.forEach(add);
    else add({ ...span, children: nodes });
  };
  const breakLine = () => {
    const spans = open.slice(1).map(({ span }) => span!);
    while (open.length > 1) close();
    lines.push(open[0]!.nodes);
    open = [{ nodes: [] }, ...spans.map((span) => ({ span, nodes: [] }))];
  };
  for (const token of tokens) {
    const span = SPANS[token.type];
    if (span !== undefined) open.push({ span: { type: span }, nodes: [] });
    else if (token.type === "link_open") {
      const href = String(token.attrGet("href") ?? "");
      // `[x]()` goes nowhere, so it is what was written.
      if (href === "") add({ type: "text", text: "[" });
      open.push({
        span: { type: "link", href, ...(token.info === "auto" ? { bare: true } : {}) },
        nodes: [],
      });
    } else if (token.nesting === -1) {
      const { span } = open.at(-1)!;
      close();
      if (span?.type === "link" && span.href === "") add({ type: "text", text: "]()" });
    } else if (token.type === "softbreak" || token.type === "hardbreak") breakLine();
    else add({ type: token.type === "code_inline" ? "code" : "text", text: token.content });
  }
  while (open.length > 1) close();
  lines.push(open[0]!.nodes);
  return lines;
}

/** The same as one run, its lines apart by a break. Only a list item has more than one. */
const oneRun = (tokens: readonly Token[]): Inline[] =>
  inlineLines(tokens).flatMap((line, index) =>
    index === 0 ? line : [{ type: "break" as const }, ...line],
  );

/** One line's inline markdown, as nodes. Adjacent text is merged into one node. */
export const parseInline = (text: string): Inline[] =>
  oneRun(markdown.parseInline(text, {})[0]?.children ?? []);

/** A block token with what stands inside it: markdown-it gives a flat run of opening and closing ones. */
type Node = { readonly token: Token; readonly inside: readonly Node[] };

function nest(tokens: readonly Token[]): Node[] {
  const roots: Node[] = [];
  const open = [roots];
  for (const token of tokens) {
    if (token.nesting === -1) {
      open.pop();
      continue;
    }
    const inside: Node[] = [];
    open.at(-1)!.push({ token, inside });
    if (token.nesting === 1) open.push(inside);
  }
  return roots;
}

/** The inline tokens of a paragraph, heading or cell. */
const inlineOf = ({ inside }: Node): readonly Token[] => inside[0]?.token.children ?? [];

const isList = ({ token }: Node): boolean =>
  token.type === "bullet_list_open" || token.type === "ordered_list_open";

type OpenItem = Omit<ListItem, "lists"> & { readonly lists: OpenList[] };
type OpenList = Omit<List, "items"> & { readonly items: OpenItem[] };

const openList = (ordered: boolean, start: number): OpenList => ({
  type: "list",
  ordered,
  start,
  items: [],
});

/** An item's text without its tick box, which needs text after it: `[x](https://…)` is a link. */
function listItem(tokens: readonly Token[]): OpenItem {
  const children = oneRun(tokens);
  const [first, ...rest] = children;
  const box = first?.type === "text" ? /^\[([ xX])\]\s+/.exec(first.text) : null;
  if (first?.type !== "text" || box === null) return { checked: undefined, children, lists: [] };
  const text = first.text.slice(box[0].length);
  return {
    checked: box[1] !== " ",
    children: text === "" ? rest : [{ type: "text", text }, ...rest],
    lists: [],
  };
}

const startOf = ({ token }: Node): number => Number(token.attrGet("start") ?? 1);

/**
 * A list as blocks. What the tree has no place for inside an item (a second paragraph, code, a quote) stands between
 * two lists instead, and a numbered one counts on after it.
 */
function listBlocks(node: Node, start: number = startOf(node)): Block[] {
  const ordered = node.token.type === "ordered_list_open";
  const blocks: Block[] = [];
  let list = openList(ordered, start);
  let number = list.start;
  const flush = () => {
    if (list.items.length > 0) blocks.push(list);
    list = openList(ordered, ordered ? number : 1);
  };
  /** Every item below the first level, however deep, one after the other. */
  const under = (parent: OpenItem, child: Node): void => {
    const childOrdered = child.token.type === "ordered_list_open";
    let start = startOf(child);
    for (const [index, { inside }] of child.inside.entries()) {
      // After something that stands between two lists, the rest comes after it too.
      if (hoisted.length > 0) {
        const left = { token: child.token, inside: child.inside.slice(index) };
        hoisted.push(...listBlocks(left, start));
        return;
      }
      const { item, rest } = read(inside);
      const last = parent.lists.at(-1);
      const target = last?.ordered === childOrdered ? last : openList(childOrdered, start);
      if (target !== last) parent.lists.push(target);
      target.items.push(item);
      start += 1;
      for (const one of rest) {
        if (isList(one) && hoisted.length === 0) under(parent, one);
        else hoisted.push(...blocksOf([one]));
      }
    }
  };
  let hoisted: Block[] = [];
  for (const { inside } of node.inside) {
    const { item, rest } = read(inside);
    list.items.push(item);
    number += 1;
    for (const one of rest) {
      if (isList(one) && hoisted.length === 0) under(item, one);
      else hoisted.push(...blocksOf([one]));
    }
    if (hoisted.length > 0) {
      flush();
      blocks.push(...hoisted);
      hoisted = [];
    }
  }
  flush();
  return blocks;
}

/** An item's own line, and the blocks after it. */
function read(inside: readonly Node[]): {
  readonly item: OpenItem;
  readonly rest: readonly Node[];
} {
  const own = inside[0]?.token.type === "paragraph_open" ? inside[0] : undefined;
  return {
    item: listItem(own === undefined ? [] : inlineOf(own)),
    rest: own === undefined ? inside : inside.slice(1),
  };
}

const alignOf = ({ token }: Node): TableAlign => {
  const style = String(token.attrGet("style") ?? "");
  return (["left", "center", "right"] as const).find((align) => style.endsWith(align));
};

function blocksOf(nodes: readonly Node[]): Block[] {
  const blocks: Block[] = [];
  for (const node of nodes) {
    const { token, inside } = node;
    switch (token.type) {
      case "paragraph_open":
        blocks.push({ type: "paragraph", lines: inlineLines(inlineOf(node)) });
        break;
      case "heading_open":
        blocks.push({
          type: "heading",
          level: Number(token.tag.slice(1)) as 1 | 2 | 3 | 4 | 5 | 6,
          children: oneRun(inlineOf(node)),
        });
        break;
      case "fence": {
        const language = languageOf(token.info);
        blocks.push({
          type: "code",
          ...(language === undefined ? {} : { language }),
          text: token.content.replace(/\n$/, ""),
        });
        break;
      }
      case "blockquote_open":
        blocks.push({ type: "quote", blocks: blocksOf(inside) });
        break;
      case "hr":
        blocks.push({ type: "rule" });
        break;
      case "bullet_list_open":
      case "ordered_list_open": {
        const lists = listBlocks(node);
        const [first, last] = [lists[0], blocks.at(-1)];
        // `-` then `*` is a new list in CommonMark; here the bullets go on.
        if (first?.type === "list" && last?.type === "list" && !first.ordered && !last.ordered) {
          blocks[blocks.length - 1] = { ...last, items: [...last.items, ...first.items] };
          lists.shift();
        }
        blocks.push(...lists);
        break;
      }
      case "table_open": {
        const rows = inside.flatMap((part) => part.inside.map((row) => row.inside));
        const [header = [], ...body] = rows;
        const cells = (row: readonly Node[]) => row.map((cell) => oneRun(inlineOf(cell)));
        blocks.push({
          type: "table",
          align: header.map(alignOf),
          header: cells(header),
          rows: body.map(cells),
        });
        break;
      }
      default:
        throw new Error(`Unknown markdown token ${token.type}`);
    }
  }
  return blocks;
}

/**
 * A reply's markdown as blocks: fenced code, headings, rules, block quotes, bullet and numbered lists (two levels, with
 * tick boxes), GFM tables, and paragraphs. A fence still open at the end (a reply still streaming) runs to the end as
 * code; a table shows once its delimiter row has arrived.
 */
export const parseMarkdown = (text: string): Block[] => blocksOf(nest(markdown.parse(text, {})));
