/**
 * An assistant reply's markdown as React elements (COD-190), from the parse shared with Telegram (`src/lib/markdown.ts`).
 * React escapes every string, so text in a reply (HTML, a script tag) shows as text and never becomes markup. Links
 * are http(s) only, open in a new tab, and carry no referrer.
 */
import { Fragment, type ReactNode, useEffect, useState } from "react";
import {
  type Block,
  type Inline,
  type List,
  type ListItem,
  parseMarkdown,
  type TableAlign,
} from "../lib/markdown.ts";
import { CheckIcon, CopyIcon } from "./marks.tsx";

/**
 * Inline code this short never wraps, so `-pc-servers` can't break at its hyphen; longer code may break anywhere and
 * keeps its chip on each line (styles.css).
 */
export const SHORT_CODE = 24;

/** The last part of a path is cut after this many characters. */
const SHORT_PATH = 40;
/** How long "Copied" shows. */
const COPY_NOTICE_MS = 1500;

/** An address's path as a browser shows it (`/café`), or as it is where that can't be read or could hide something. */
function readablePath(path: string): string {
  try {
    const shown = decodeURI(path);
    return /[\p{C}\p{Z}]/u.test(shown) ? path : shown;
  } catch {
    return path;
  }
}

/** An address without a name, short enough to read: its host and the end of its path. The link's title has all of it. */
function shortAddress(href: string): string {
  const url = new URL(href);
  const parts = readablePath(url.pathname)
    .split("/")
    .filter((part) => part !== "");
  const last = parts.at(-1);
  if (last === undefined) return url.host;
  const letters = Array.from(last);
  const shown = letters.length <= SHORT_PATH ? last : `${letters.slice(0, SHORT_PATH).join("")}…`;
  return url.host + (parts.length > 1 ? "/…/" : "/") + shown;
}

const alignClass = (align: TableAlign): string | undefined =>
  align === undefined ? undefined : `markdown-align-${align}`;

function InlineNodes({ nodes }: { readonly nodes: readonly Inline[] }): ReactNode {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text":
        return <Fragment key={index}>{node.text}</Fragment>;
      case "code":
        return (
          <code
            key={index}
            className={node.text.length <= SHORT_CODE ? "markdown-code-short" : undefined}
          >
            {node.text}
          </code>
        );
      case "link":
        return (
          <a
            key={index}
            href={node.href}
            title={node.bare ? node.href : undefined}
            target="_blank"
            rel="noopener noreferrer"
          >
            {node.bare ? shortAddress(node.href) : <InlineNodes nodes={node.children} />}
          </a>
        );
      case "strong":
        return (
          <strong key={index}>
            <InlineNodes nodes={node.children} />
          </strong>
        );
      case "em":
        return (
          <em key={index}>
            <InlineNodes nodes={node.children} />
          </em>
        );
      case "strike":
        return (
          <s key={index}>
            <InlineNodes nodes={node.children} />
          </s>
        );
      case "break":
        return <br key={index} />;
      default: {
        const _: never = node;
        throw new Error("Unknown inline node");
      }
    }
  });
}

function CodeBlock({
  language,
  text,
}: {
  readonly language: string | undefined;
  readonly text: string;
}) {
  // A new object for every press, so a second one starts the time again.
  const [notice, setNotice] = useState<{ readonly text: "Copied" | "Couldn't copy" }>();
  useEffect(() => {
    if (notice === undefined) return;
    const timer = setTimeout(() => setNotice(undefined), COPY_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ text: "Copied" });
    } catch {
      setNotice({ text: "Couldn't copy" });
    }
  };
  return (
    <div className="markdown-code">
      {/* Outside the scrolling code, so it stays put. */}
      <div className="markdown-code-head">
        <span>{language}</span>
        <button type="button" aria-label="Copy code" onClick={() => void copy()}>
          {notice?.text === "Copied" ? <CheckIcon /> : <CopyIcon />}
          {notice?.text ?? "Copy"}
        </button>
        {/* Apart from the button, so only what happened is read out, not "Copy" coming back. */}
        <span className="visually-hidden" role="status">
          {notice?.text}
        </span>
      </div>
      <pre>
        <code className={language === undefined ? undefined : `language-${language}`}>{text}</code>
      </pre>
    </div>
  );
}

function ListNode({ list }: { readonly list: List }): ReactNode {
  const items = list.items.map((item, index) => <ItemNode key={index} item={item} />);
  return list.ordered ? (
    <ol start={list.start === 1 ? undefined : list.start}>{items}</ol>
  ) : (
    <ul>{items}</ul>
  );
}

function ItemNode({ item }: { readonly item: ListItem }): ReactNode {
  const under = item.lists.map((list, index) => <ListNode key={index} list={list} />);
  if (item.checked === undefined) {
    return (
      <li>
        <InlineNodes nodes={item.children} />
        {under}
      </li>
    );
  }
  return (
    <li className="markdown-task">
      {/* Drawn, not an input: a browser greys out a box that can't be pressed. */}
      <span className="markdown-box" role="img" aria-label={item.checked ? "Done" : "Not done"}>
        {item.checked ? <CheckIcon /> : null}
      </span>
      <span className={item.checked ? "markdown-done" : undefined}>
        <InlineNodes nodes={item.children} />
      </span>
      {under}
    </li>
  );
}

function BlockNode({ block }: { readonly block: Block }): ReactNode {
  switch (block.type) {
    case "paragraph":
      return (
        <p>
          {block.lines.map((line, index) => (
            <Fragment key={index}>
              {index === 0 ? null : <br />}
              <InlineNodes nodes={line} />
            </Fragment>
          ))}
        </p>
      );
    case "heading": {
      const Heading = `h${block.level}` as const;
      return (
        <Heading>
          <InlineNodes nodes={block.children} />
        </Heading>
      );
    }
    case "code":
      return <CodeBlock language={block.language} text={block.text} />;
    case "quote":
      return (
        <blockquote>
          <Blocks blocks={block.blocks} />
        </blockquote>
      );
    case "list":
      return <ListNode list={block} />;
    case "rule":
      return <hr />;
    case "table":
      // The wrapper scrolls sideways, so a wide table never widens the transcript on a phone.
      return (
        <div className="markdown-table" role="region" aria-label="Table" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {block.header.map((cell, column) => (
                  <th key={column} scope="col" className={alignClass(block.align[column])}>
                    <InlineNodes nodes={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, column) => (
                    <td key={column} className={alignClass(block.align[column])}>
                      <InlineNodes nodes={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    default: {
      const _: never = block;
      throw new Error("Unknown markdown block");
    }
  }
}

function Blocks({ blocks }: { readonly blocks: readonly Block[] }): ReactNode {
  return blocks.map((block, index) => <BlockNode key={index} block={block} />);
}

/** A reply's markdown, formatted. */
export function Markdown({ text }: { readonly text: string }) {
  return (
    <div className="markdown">
      <Blocks blocks={parseMarkdown(text)} />
    </div>
  );
}
