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

/**
 * Leaves a link without a name, or one that goes nowhere, as it was written: `[](https://…)`, `[x]()`, and
 * `[Symbol.iterator]() {`. The link rule would drop what they hold.
 */
function plainBracket(state: StateInline, silent: boolean): boolean {
  if (state.src[state.pos] !== "[") return false;
  const { parseLinkLabel, parseLinkDestination } = state.md.helpers;
  const end = parseLinkLabel(state, state.pos, true);
  if (end < 0 || state.src[end + 1] !== "(") return false;
  if (state.src.slice(state.pos + 1, end).trim() !== "") {
    let at = end + 2;
    while (at < state.posMax && /\s/.test(state.src[at]!)) at += 1;
    const { ok, str } = parseLinkDestination(state.src, at, state.posMax);
    if (ok && state.md.validateLink(state.md.normalizeLink(str))) return false;
  }
  if (!silent) state.pending += "[";
  state.pos += 1;
  return true;
}
markdown.inline.ruler.before("link", "plain_bracket", plainBracket);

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
    if (!state.pending.toLowerCase().endsWith(scheme)) return false;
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
 * with a letter on its other side, but models write both. `_` keeps the strict rule, for `snake_case`, and so does a
 * single `*`, for `2*(3+4)*5`.
 */
class ChatInline extends markdown.inline.State {
  override scanDelims(start: number, canSplitWord: boolean) {
    const scanned = super.scanDelims(start, canSplitWord);
    if (!canSplitWord || scanned.length < 2) return scanned;
    const last = this.src[start - 1] ?? " ";
    const next = this.src[start + scanned.length] ?? " ";
    const opens = isWord(last) && "\"'“‘([{（「".includes(next);
    const closes = isWord(next) && !isWord(last) && !/[\s"'“‘([{（「*~_]/.test(last);
    const closesQuote =
      isWord(next) && /["']/.test(last) && /[^\s([{]/.test(this.src[start - 2] ?? " ");
    return {
      ...scanned,
      can_open: scanned.can_open || opens,
      can_close: scanned.can_close || closes || closesQuote,
    };
  }
}
markdown.inline.State = ChatInline;

const textOf = (state: StateBlock, line: number): string =>
  state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]);

/** How wide a list line's marker is with the spaces after it (`- `, `1. `), or undefined for any other line. */
function markerWidth(state: StateBlock, line: number): number | undefined {
  const text = textOf(state, line);
  const marker = /^(?:[-*+]|\d{1,9}[.)])(?=(\s+))/.exec(text);
  if (marker === null) return undefined;
  const space = marker[1]!.length;
  return marker[0].length + (space > 4 ? 1 : space);
}

/**
 * Takes up to `columns` of the space before a line's text, whole characters only, and gives how much it took. A line's
 * text is cut by counting what is left; `bsCount` holds how far in a line starts, for its tabs.
 */
function takeSpace(state: StateBlock, line: number, columns: number): number {
  let taken = 0;
  while (state.tShift[line]! > 0) {
    const start = state.bsCount[line]!;
    const step = state.src[state.bMarks[line]!] === "\t" ? 4 - (start % 4) : 1;
    if (taken + step > columns) break;
    taken += step;
    state.bsCount[line] = start + step;
    state.bMarks[line]! += 1;
    state.tShift[line]! -= 1;
  }
  return taken;
}

/** Moves a list item's line to `column` exactly. */
function moveItem(state: StateBlock, line: number, column: number): void {
  const written = state.sCount[line]!;
  if (takeSpace(state, line, written - column) < written - column) {
    // Part of a tab is left: all of the space goes, since the marker is found by its column.
    takeSpace(state, line, Number.POSITIVE_INFINITY);
  }
  state.sCount[line] = column;
}

/** Moves any other line left. Where a tab can't be split it stays further in, as all lines of its code do. */
function moveLeft(state: StateBlock, line: number, columns: number): void {
  state.sCount[line]! -= takeSpace(state, line, columns);
}

/** The run of backticks or tildes that opens or closes a fence in `text`, and what follows it. */
const fenceRun = (text: string): { readonly run: string; readonly rest: string } | undefined => {
  const [, run = "", rest = ""] = /^(`{3,}|~{3,})(.*)$/.exec(text) ?? [];
  return run === "" || (run[0] === "`" && rest.includes("`")) ? undefined : { run, rest };
};

/**
 * Reads a list's indentation as models write it: an item two or more further in than another goes under it. CommonMark
 * wants it under that item's text (three after `1. `), and takes four more for code. This only moves lines to the column
 * where the block rules expect them: an item's own, and with it what stands under it. What is inside a fence keeps its
 * place in the fence.
 */
function looseIndent(state: StateBlock, startLine: number, endLine: number): boolean {
  const width = markerWidth(state, startLine);
  if (width === undefined) return false;
  const textAt = (line: number, skip = 0) => textOf(state, line).slice(skip);
  const first = state.sCount[startLine]!;
  const moved = first - state.blkIndent >= 4 ? state.blkIndent : first;
  /** The fence open now, how far its lines move, and the column that ends it: that of the item it stands in. */
  let fence: { readonly run: string; readonly shift: number; readonly end: number } | undefined;
  const openFence = (text: string, shift: number, end: number): void => {
    const run = fenceRun(text)?.run;
    if (run !== undefined) fence = { run, shift, end };
  };
  openFence(textAt(startLine, width), first - moved, first);
  moveItem(state, startLine, moved);
  /** The items a line could stand under, outermost first: the column as written, and as moved. */
  const items = [{ written: first, moved, width }];
  for (let line = startLine + 1; line < endLine; line++) {
    if (state.isEmpty(line)) continue;
    const written = state.sCount[line]!;
    if (written < state.blkIndent) break;
    if (fence !== undefined && written > fence.end) {
      const { run = "", rest = "" } = fenceRun(textAt(line)) ?? {};
      moveLeft(state, line, fence.shift);
      if (run.startsWith(fence.run) && rest.trim() === "") fence = undefined;
      continue;
    }
    fence = undefined;
    const ownWidth = markerWidth(state, line);
    if (ownWidth === undefined) {
      if (written <= items[0]!.written) break;
      const item = items.findLast((one) => one.written < written)!;
      const text = item.moved + item.width;
      const shift = Math.max(0, item.written - item.moved);
      if (fenceRun(textAt(line)) === undefined) moveLeft(state, line, shift);
      else {
        // Four further in than the item's text is no code either, just a fence written far in.
        const far = written - shift - text >= 4 ? written - text : shift;
        openFence(textAt(line), far, item.written);
        moveLeft(state, line, far);
      }
      continue;
    }
    while (items.length > 1 && written < items.at(-1)!.written) items.pop();
    const last = items.at(-1)!;
    const under = written >= last.written + 2;
    // On the first level one may stand further out than the last, so what is under it is counted from there.
    const beside = items.length === 1 ? Math.min(last.moved, written) : last.moved;
    const column = under ? last.moved + last.width : beside;
    if (!under) items.pop();
    items.push({ written, moved: column, width: ownWidth });
    openFence(textAt(line, ownWidth), written - column, written);
    moveItem(state, line, column);
  }
  return false;
}
markdown.block.ruler.before("list", "loose_indent", looseIndent);

/**
 * Lets a list or a fence start four spaces in or more, under a line of text too: `Steps:` and then `    - one`. There is
 * no indented code here for it to be.
 */
function looseStart(state: StateBlock, startLine: number, endLine: number): boolean {
  for (let line = startLine; line < endLine && !state.isEmpty(line); line++) {
    const far = state.sCount[line]! - state.blkIndent;
    if (far < 0) break;
    if (markerWidth(state, line) !== undefined) {
      if (far >= 4) moveItem(state, line, state.blkIndent + 3);
      break;
    }
    const open = fenceRun(textOf(state, line));
    if (open === undefined) continue;
    for (let inside = line; far >= 4 && inside < endLine; inside++) {
      const { run = "", rest = "" } = fenceRun(textOf(state, inside)) ?? {};
      moveLeft(state, inside, far);
      if (inside > line && run.startsWith(open.run) && rest.trim() === "") break;
    }
    break;
  }
  return false;
}
markdown.block.ruler.before("table", "loose_start", looseStart);

/**
 * What ends a paragraph here but not in CommonMark: a list that starts at any number, and in a list a line that is no
 * further in than its items. A model often writes its next sentence, or a table, straight under a list.
 */
const paragraphEnd = (
  state: StateBlock,
  line: number,
  _endLine: number,
  silent: boolean,
): boolean =>
  silent &&
  state.parentType === "paragraph" &&
  (markerWidth(state, line) !== undefined ||
    (state.listIndent >= 0 &&
      state.sCount[line]! < state.blkIndent &&
      state.sCount[line]! <= state.listIndent));
markdown.block.ruler.push("paragraph_end", paragraphEnd, { alt: ["paragraph"] });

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
 * rule can't cut a cell at one: models write `string | null` in a table without a backslash. A run of backticks with no
 * equal one after it protects nothing, nor does one after a backslash, and `\|` is the table rule's own.
 */
function shieldPipes(line: string, shield: string): string {
  if (!line.includes("`") || !line.includes("|")) return line;
  const runs = Array.from(line.matchAll(/`+/g), ({ 0: { length }, index }) => ({ index, length }));
  /** Lengths no later run has. */
  const alone = new Set<number>();
  let shielded = "";
  let from = 0;
  for (let at = 0; at < runs.length; at++) {
    const escaped = line[runs[at]!.index - 1] === "\\" ? 1 : 0;
    const start = runs[at]!.index + escaped;
    const length = runs[at]!.length - escaped;
    if (length === 0 || alone.has(length)) continue;
    let close = at + 1;
    while (close < runs.length && runs[close]!.length !== length) close += 1;
    if (close === runs.length) {
      alone.add(length);
      continue;
    }
    const end = runs[close]!.index + length;
    shielded += line.slice(from, start);
    shielded += line.slice(start, end).replaceAll(/(?<!\\)\|/g, shield);
    from = end;
    at = close;
  }
  return shielded + line.slice(from);
}
markdown.core.ruler.before("block", "shield_pipes", (state) => {
  if (state.inlineMode || !state.src.includes("|") || !state.src.includes("`")) return;
  // The private use area. A text that holds all of it goes without.
  let code = 0xe000;
  while (code <= 0xf8ff && state.src.includes(String.fromCharCode(code))) code += 1;
  if (code > 0xf8ff) return;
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
    if (span !== undefined && nodes.length > 0) add({ ...span, children: nodes });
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
      const href = String(token.attrGet("href"));
      open.push({
        span: { type: "link", href, ...(token.info === "auto" ? { bare: true } : {}) },
        nodes: [],
      });
    } else if (token.nesting === -1) close();
    else if (token.type === "softbreak" || token.type === "hardbreak") breakLine();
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
      // A bullet with nothing but a block in it would stand alone before that block.
      if (!ordered && item.children.length === 0 && item.lists.length === 0) list.items.pop();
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
