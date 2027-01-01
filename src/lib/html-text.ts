/**
 * An HTML page as plain text, for `web_fetch` (M8), with the Workers runtime's HTMLRewriter. Scripts, styles and other
 * content that isn't text are dropped, block elements become line breaks so words don't run together, and entities
 * are decoded: HTMLRewriter hands text chunks over as they appear in the source.
 */

import { decodeEntities } from "./entities.ts";
import type { PageLink } from "./web-address.ts";

/** Elements whose content is never text a person reads. */
const SKIPPED = ["script", "style", "noscript", "svg", "template", "iframe", "object"];
/** Elements that start and end a line. */
const BLOCKS = [
  "p",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "nav",
  "main",
  "aside",
  "li",
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "tr",
  "td",
  "th",
  "table",
  "blockquote",
  "pre",
  "title",
  "figcaption",
  "hr",
];

/** Lines trimmed, runs of spaces made one, and at most one empty line in a row. */
export function tidyText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * An HTML document without the elements that aren't text, removed whole: a count of open ones would stick on a
 * self-closing one (`<svg />`), which never fires its end tag, and drop the rest of the page.
 */
const withoutSkipped = (html: string): Response =>
  new HTMLRewriter()
    .on(SKIPPED.join(", "), {
      element(element) {
        element.remove();
      },
    })
    .transform(new Response(html));

/** The readable text of an HTML document: what is left without the skipped elements, with line breaks at blocks. */
export async function htmlToText(html: string): Promise<string> {
  const parts: string[] = [];
  const reader = new HTMLRewriter()
    .on("br", {
      element() {
        parts.push("\n");
      },
    })
    .on(BLOCKS.join(", "), {
      element(element) {
        parts.push("\n");
        // A void element (`hr`) has no end tag to wait for.
        if (element.tagName !== "hr") {
          element.onEndTag(() => {
            parts.push("\n");
          });
        }
      },
    })
    .onDocument({
      text(chunk) {
        parts.push(chunk.text);
      },
    });
  await reader.transform(withoutSkipped(html)).arrayBuffer();
  return tidyText(decodeEntities(parts.join("")));
}

const isWeb = (url: URL): boolean => url.protocol === "http:" || url.protocol === "https:";

const withoutFragment = (address: string): string => address.split("#", 1)[0]!;

/** The most of a link's words that are kept. */
const MAX_LINK_TEXT = 300;
/** The longest address a link may have: `web_fetch` and the browser open none longer. */
const MAX_LINK_URL = 2048;

/** Where a page keeps its menus. */
const MENUS = ["nav", "header", "footer", "aside"];

/** What a link is worth to a reader, best first: the content's own, a menu's, one that only jumps within the page. */
type LinkRank = 0 | 1 | 2;

/**
 * The http(s) links of an HTML document, each address once, at most `max`. `htmlToText` keeps only the words, so
 * whoever reads the text needs these beside it, from the same parts of the page. Relative ones are resolved against the
 * page's `<base>`, which stands before them, or its address.
 *
 * The content's links come first, then those in menus, then those to a part of the page itself, each in page order: a
 * long page can hold hundreds of the last two before its first paragraph, and only so many are read (MIPI-215).
 *
 * What is held while reading is bounded too, at `max` links of each kind and `MAX_LINK_URL` for each: a page can name
 * tens of thousands, and its `<base>` makes each of them as long as itself, far past what a Durable Object may hold. A
 * `<base>` past that length is passed over.
 */
export async function htmlLinks(html: string, pageUrl: string, max: number): Promise<PageLink[]> {
  const links = new Map<string, { text: string; rank: LinkRank }>();
  /** How many links of each rank are held. */
  const held: Record<LinkRank, number> = { 0: 0, 1: 0, 2: 0 };
  const own = withoutFragment(pageUrl);
  let base: string | undefined;
  let inMenu = false;
  let open: { text: string } | undefined;
  const reader = new HTMLRewriter()
    .on("base[href]", {
      element(element) {
        if (base !== undefined) return;
        const url = URL.parse(decodeEntities(element.getAttribute("href") ?? "").trim(), pageUrl);
        // Every relative link after it is read with it, so a very long one can take a page's worth of links minutes.
        if (url !== null && isWeb(url) && url.href.length <= MAX_LINK_URL) base = url.href;
      },
    })
    // Before the next one, which runs for the same link right after it.
    .on(MENUS.map((menu) => `${menu} a[href]`).join(", "), {
      element() {
        inMenu = true;
      },
    })
    .on("a[href]", {
      element(element) {
        const menu = inMenu;
        inMenu = false;
        open = undefined;
        const href = decodeEntities(element.getAttribute("href") ?? "").trim();
        const url = URL.parse(href, base ?? pageUrl);
        if (url === null || !isWeb(url)) return;
        const address = url.toString();
        if (address.length > MAX_LINK_URL) return;
        const rank: LinkRank = withoutFragment(address) === own ? 2 : menu ? 1 : 0;
        // A picture often comes before its title, with the same link: the first words any of them shows are kept.
        let link = links.get(address);
        if (link === undefined) {
          if (held[rank] >= max) return;
          link = { text: "", rank };
          links.set(address, link);
          held[rank] += 1;
        } else if (rank < link.rank && held[rank] < max) {
          // In a menu first and in the content later: it stands where the content has it.
          held[link.rank] -= 1;
          held[rank] += 1;
          link.rank = rank;
          links.delete(address);
          links.set(address, link);
        }
        if (decodeEntities(link.text).trim() !== "") return;
        open = link;
        element.onEndTag(() => {
          if (open === link) open = undefined;
        });
      },
      text(chunk) {
        if (open !== undefined && open.text.length < 10 * MAX_LINK_TEXT) open.text += chunk.text;
      },
    });
  await reader.transform(withoutSkipped(html)).arrayBuffer();
  // `sort` keeps the page's order within a rank.
  const best = [...links].sort(([, a], [, b]) => a.rank - b.rank).slice(0, max);
  return best.map(([url, { text }]) => ({
    // Decoded before it is cut, so no entity is left in half.
    text: tidyText(decodeEntities(text)).replace(/\s+/g, " ").slice(0, MAX_LINK_TEXT),
    url,
  }));
}
