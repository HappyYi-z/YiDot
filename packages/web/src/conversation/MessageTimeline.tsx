import { memo, useEffect, useRef } from 'react';
import type { PersistedMessage } from '@yidot/protocol';
import { useAppStore } from '../state/use-app-store.js';
import { SafeMarkdownView } from './SafeMarkdownView.js';

const SettledMessageRow = memo(function SettledMessageRow({ message }: { readonly message: PersistedMessage }) {
  const isUser = message.senderKind === 'user';
  return (
    <article
      className={`border-b border-hairline py-6 ${isUser ? 'bg-rail/50 px-5' : 'px-1'}`}
      data-sender-kind={message.senderKind}
    >
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-muted">
          {isUser ? 'You' : message.senderName}
        </span>
        <time className="tabular-nums text-[11px] text-ink-muted">
          {message.createdAt.slice(11, 16)}
        </time>
      </div>
      {isUser ? (
        <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-ink">
          {message.content}
        </p>
      ) : (
        <SafeMarkdownView content={message.content} />
      )}
    </article>
  );
});

/** Isolated subscription so rAF text_delta flushes never re-render settled message history. */
function ActiveStreamBubble({ dotName }: { readonly dotName: string }) {
  const streaming = useAppStore((s) => s.streaming);
  if (streaming === null) return null;

  return (
    <article className="border-b border-hairline px-1 py-6" aria-live="polite">
      <div className="mb-2 flex items-center gap-2">
        <span className="h-2 w-2 rounded-full bg-accent" aria-hidden="true" />
        <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-accent">
          {dotName}
        </span>
        {streaming.statusText !== null && (
          <span className="text-xs text-ink-muted">{streaming.statusText}</span>
        )}
      </div>
      {streaming.thinking.length > 0 && (
        <details className="mb-3 border border-hairline bg-rail px-3 py-2 text-xs text-ink-muted">
          <summary className="cursor-pointer font-medium">Reasoning</summary>
          <p className="mt-2 whitespace-pre-wrap">{streaming.thinking}</p>
        </details>
      )}
      {streaming.text.length > 0 ? (
        <SafeMarkdownView content={streaming.text} />
      ) : (
        <p className="text-sm text-ink-muted">Thinking...</p>
      )}
    </article>
  );
}

export function MessageTimeline({ dotName }: { readonly dotName: string }) {
  const messages = useAppStore((s) => s.messages);
  const streamingActive = useAppStore((s) => s.streaming !== null);
  const setDraftText = useAppStore((s) => s.setDraftText);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof bottomRef.current?.scrollIntoView === 'function') {
      bottomRef.current.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
  }, [messages.length, streamingActive]);

  if (messages.length === 0 && !streamingActive) {
    return (
      <div className="flex flex-1 flex-col justify-center px-6 py-12">
        <div className="mx-auto w-full max-w-2xl">
          <div className="mb-3 flex items-center gap-2.5">
            <span className="h-3 w-3 rounded-full bg-accent" aria-hidden="true" />
            <span className="text-xs font-semibold uppercase tracking-[0.1em] text-ink-muted">
              {dotName}
            </span>
          </div>
          <h2 className="text-3xl font-semibold tracking-tight text-ink">
            What would you like to work on?
          </h2>
          <p className="mt-2 text-sm text-ink-muted">
            Start typing below. A conversation is saved only after you send your first message.
          </p>
          <div className="mt-8 grid gap-2 sm:grid-cols-2">
            {[
              'Summarize today’s open priorities',
              'Draft a concise technical specification',
              'Review a trade-off before deciding',
              'Capture a note I should remember',
            ].map((prompt) => (
              <button
                key={prompt}
                type="button"
                onClick={() => setDraftText(prompt)}
                className="border border-hairline px-4 py-3 text-left text-sm text-ink transition-colors hover:border-accent hover:text-accent"
              >
                {prompt}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto px-4 md:px-8">
      <div className="mx-auto w-full max-w-3xl pb-6">
        {messages.map((msg) => (
          <SettledMessageRow key={msg.id} message={msg} />
        ))}
        <ActiveStreamBubble dotName={dotName} />
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
