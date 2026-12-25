import React, { useMemo } from "react";
import {
  type InlineToken,
  type MarkdownBlock,
  parseMarkdown,
} from "../utils/markdownUtils";

interface MarkdownTextProps {
  content: string;
  className?: string;
}

function renderInline(tokens: InlineToken[], keyPrefix: string): React.ReactNode[] {
  return tokens.map((tok, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (tok.type) {
      case "strong":
        return <strong key={key}>{renderInline(tok.children, key)}</strong>;
      case "em":
        return <em key={key}>{renderInline(tok.children, key)}</em>;
      case "code":
        return (
          <code key={key} className="rs-md-inline-code">
            {tok.value}
          </code>
        );
      case "link":
        return (
          <a
            key={key}
            className="rs-md-link"
            href={tok.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {tok.label}
          </a>
        );
      default:
        return <React.Fragment key={key}>{tok.value}</React.Fragment>;
    }
  });
}

function renderBlock(block: MarkdownBlock, key: string): React.ReactNode {
  switch (block.type) {
    case "heading": {
      const Tag = `h${block.level}` as "h1" | "h2" | "h3" | "h4";
      return (
        <Tag key={key} className={`rs-md-heading rs-md-h${block.level}`}>
          {renderInline(block.tokens, key)}
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p key={key} className="rs-md-p">
          {block.lines.map((lineTokens, li) => (
            <React.Fragment key={`${key}-l${li}`}>
              {li > 0 && <br />}
              {renderInline(lineTokens, `${key}-l${li}`)}
            </React.Fragment>
          ))}
        </p>
      );
    case "code":
      return (
        <pre key={key} className="rs-md-pre">
          <code>{block.value}</code>
        </pre>
      );
    case "ul":
      return (
        <ul key={key} className="rs-md-list">
          {block.items.map((item, ii) => (
            <li key={`${key}-i${ii}`}>
              {renderInline(item.tokens, `${key}-i${ii}`)}
              {item.children?.map((child, ci) =>
                renderBlock(child, `${key}-i${ii}-c${ci}`)
              )}
            </li>
          ))}
        </ul>
      );
    case "ol":
      return (
        <ol key={key} className="rs-md-list rs-md-ol">
          {block.items.map((item, ii) => (
            <li key={`${key}-i${ii}`}>
              {renderInline(item.tokens, `${key}-i${ii}`)}
              {item.children?.map((child, ci) =>
                renderBlock(child, `${key}-i${ii}-c${ci}`)
              )}
            </li>
          ))}
        </ol>
      );
    case "blockquote":
      return (
        <blockquote key={key} className="rs-md-blockquote">
          {block.blocks.map((child, ci) => renderBlock(child, `${key}-q${ci}`))}
        </blockquote>
      );
    case "hr":
      return <hr key={key} className="rs-md-hr" />;
  }
}

export const MarkdownText: React.FC<MarkdownTextProps> = React.memo(
  ({ content, className }) => {
    const blocks = useMemo(() => parseMarkdown(content), [content]);
    return (
      <div className={className ? `rs-md ${className}` : "rs-md"}>
        {blocks.map((block, idx) => renderBlock(block, `md-${idx}`))}
      </div>
    );
  }
);

MarkdownText.displayName = "MarkdownText";
