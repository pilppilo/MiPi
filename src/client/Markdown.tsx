/**
 * An assistant reply's markdown as React elements (COD-190), from the parse shared with Telegram (`src/lib/markdown.ts`).
 * React escapes every string, so text in a reply (HTML, a script tag) shows as text and never becomes markup. Links
 * are http(s) only, open in a new tab, and carry no referrer.
 */
import { Fragment, type ReactNode } from "react";
import { type Block, type Inline, parseMarkdown, type TableAlign } from "../lib/markdown.ts";

/**
 * Inline code this short never wraps, so `-pc-servers` can't break at its hyphen; longer code may break anywhere and
 * keeps its chip on each line (styles.css).
 */
export const SHORT_CODE = 24;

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
          <a key={index} href={node.href} target="_blank" rel="noopener noreferrer">
            <InlineNodes nodes={node.children} />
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
      default: {
        const _: never = node;
        throw new Error("Unknown inline node");
      }
    }
  });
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
      return (
        <pre>
          <code className={block.language === undefined ? undefined : `language-${block.language}`}>
            {block.text}
          </code>
        </pre>
      );
    case "quote":
      return (
        <blockquote>
          <Blocks blocks={block.blocks} />
        </blockquote>
      );
    case "list": {
      const items = block.items.map((item, index) => (
        <li key={index}>
          <InlineNodes nodes={item} />
        </li>
      ));
      return block.ordered ? (
        <ol start={block.start === 1 ? undefined : block.start}>{items}</ol>
      ) : (
        <ul>{items}</ul>
      );
    }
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
