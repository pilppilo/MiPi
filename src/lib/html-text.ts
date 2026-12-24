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
 * The readable text of an HTML document, in two passes. The first removes the elements that aren't text, whole: a
 * count of open ones would stick on a self-closing one (`<svg />`), which never fires its end tag, and drop the rest of
 * the page. The second reads the text of what is left, with line breaks at blocks.
 */
export async function htmlToText(html: string): Promise<string> {
  const stripped = new HTMLRewriter()
    .on(SKIPPED.join(", "), {
      element(element) {
        element.remove();
      },
    })
    .transform(new Response(html));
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
  await reader.transform(stripped).arrayBuffer();
  return tidyText(decodeEntities(parts.join("")));
}

/**
 * The http(s) links of an HTML document, in page order, each address once, at most `max`. `htmlToText` keeps only the
 * words, so whoever reads the text needs these beside it. Relative ones are resolved against the page's `<base>`, or
 * its address.
 */
export async function htmlLinks(html: string, pageUrl: string, max: number): Promise<PageLink[]> {
  const found: { href: string; text: string }[] = [];
  let base: string | undefined;
  let open: { href: string; text: string } | undefined;
  const reader = new HTMLRewriter()
    .on("base[href]", {
      element(element) {
        base ??= decodeEntities(element.getAttribute("href") ?? "");
      },
    })
    .on("a[href]", {
      element(element) {
        const link = { href: decodeEntities(element.getAttribute("href") ?? ""), text: "" };
        found.push(link);
        open = link;
        element.onEndTag(() => {
          if (open === link) open = undefined;
        });
      },
      text(chunk) {
        if (open !== undefined) open.text += chunk.text;
      },
    });
  await reader.transform(new Response(html)).arrayBuffer();
  const root = (base === undefined ? undefined : URL.parse(base, pageUrl)?.toString()) ?? pageUrl;
  const links = new Map<string, PageLink>();
  for (const { href, text } of found) {
    if (links.size >= max) break;
    const url = URL.parse(href.trim(), root);
    if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) continue;
    const address = url.toString();
    if (links.has(address)) continue;
    links.set(address, {
      text: tidyText(decodeEntities(text)).replace(/\s+/g, " "),
      url: address,
    });
  }
  return [...links.values()];
}
