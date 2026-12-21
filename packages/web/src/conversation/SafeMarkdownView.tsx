import { memo, type ReactNode } from 'react';
import { parseSafeMarkdown, type MarkdownInline } from './safe-markdown.js';

function renderInlines(inlines: readonly MarkdownInline[], keyPrefix: string): ReactNode[] {
  return inlines.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.kind) {
      case 'text':
        return <span key={key}>{node.value}</span>;
      case 'strong':
        return <strong key={key} className="font-semibold text-ink">{node.value}</strong>;
      case 'em':
        return <em key={key} className="italic">{node.value}</em>;
      case 'code':
        return (
          <code key={key} className="rounded bg-rail px-1.5 py-0.5 font-mono text-[0.875em] text-ink">
            {node.value}
          </code>
        );
      case 'link':
        return (
          <a
            key={key}
            href={node.href}
            target={node.href.startsWith('mailto:') ? undefined : '_blank'}
            rel="noopener noreferrer"
            className="text-accent underline underline-offset-2 hover:text-accent-hover"
          >
            {node.label}
          </a>
        );
      default: {
        const _exhaustive: never = node;
        return <span key={key}>{String(_exhaustive)}</span>;
      }
    }
  });
}

/**
 * Pure safe-subset Markdown renderer (INV-WEB-06).
 * Strictly zero dangerouslySetInnerHTML; raw HTML is rendered as escaped plain text.
 */
export const SafeMarkdownView = memo(function SafeMarkdownView({ content }: { readonly content: string }) {
  const blocks = parseSafeMarkdown(content);
  return (
    <div className="space-y-2.5 text-[15px] leading-relaxed text-ink">
      {blocks.map((block, idx) => {
        const key = `blk-${idx}`;
        switch (block.kind) {
          case 'heading': {
            const cls =
              block.level === 1
                ? 'text-lg font-semibold tracking-tight'
                : block.level === 2
                  ? 'text-base font-semibold tracking-tight'
                  : 'text-sm font-semibold uppercase tracking-wide text-ink-muted';
            return <div key={key} className={cls}>{renderInlines(block.inlines, key)}</div>;
          }
          case 'paragraph':
            return <p key={key} className="whitespace-pre-wrap break-words">{renderInlines(block.inlines, key)}</p>;
          case 'code_block':
            return (
              <pre key={key} className="overflow-x-auto border border-hairline bg-rail p-3 font-mono text-xs leading-5 text-ink">
                <code>{block.code}</code>
              </pre>
            );
          case 'list':
            return block.ordered ? (
              <ol key={key} className="list-decimal space-y-1 pl-5">
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-i-${itemIdx}`}>{renderInlines(item, `${key}-i-${itemIdx}`)}</li>
                ))}
              </ol>
            ) : (
              <ul key={key} className="list-disc space-y-1 pl-5">
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-i-${itemIdx}`}>{renderInlines(item, `${key}-i-${itemIdx}`)}</li>
                ))}
              </ul>
            );
          default: {
            const _exhaustive: never = block;
            return <p key={key}>{String(_exhaustive)}</p>;
          }
        }
      })}
    </div>
  );
});
