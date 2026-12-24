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

/** The most of a link's words that are kept. */
const MAX_LINK_TEXT = 300;

/**
 * The http(s) links of an HTML document, in page order, each address once, at most `max`. `htmlToText` keeps only the
 * words, so whoever reads the text needs these beside it, from the same parts of the page. Relative ones are resolved
 * against the page's `<base>`, which stands before them, or its address.
 */
export async function htmlLinks(html: string, pageUrl: string, max: number): Promise<PageLink[]> {
  const links = new Map<string, { text: string }>();
  let base: string | undefined;
  let open: { text: string } | undefined;
  const reader = new HTMLRewriter()
    .on("base[href]", {
      element(element) {
        if (base !== undefined) return;
        const url = URL.parse(
          decodeEntities(element.getAttribute("href") ?? "", "attribute").trim(),
          pageUrl,
        );
        if (url !== null && isWeb(url)) base = url.toString();
      },
    })
    .on("a[href]", {
      element(element) {
        open = undefined;
        const href = decodeEntities(element.getAttribute("href") ?? "", "attribute").trim();
        const url = URL.parse(href, base ?? pageUrl);
        if (url === null || !isWeb(url)) return;
        if (links.size >= max && !links.has(url.toString())) return;
        // A picture often comes before its title, with the same link: the first words any of them shows are kept.
        const link = links.get(url.toString()) ?? { text: "" };
        if (decodeEntities(link.text).trim() !== "") return;
        links.set(url.toString(), link);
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
  return [...links].map(([url, { text }]) => ({
    // Decoded before it is cut, so no entity is left in half.
    text: tidyText(decodeEntities(text)).replace(/\s+/g, " ").slice(0, MAX_LINK_TEXT),
    url,
  }));
}
