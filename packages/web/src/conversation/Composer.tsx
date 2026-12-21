import { ArrowUp, RotateCcw, Square } from 'lucide-react';
import type { FormEvent, KeyboardEvent } from 'react';
import { useAppStore } from '../state/use-app-store.js';

export function Composer({ dotName }: { readonly dotName: string }) {
  const draft = useAppStore((s) => s.draft);
  const streaming = useAppStore((s) => s.streaming !== null);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const setDraftText = useAppStore((s) => s.setDraftText);
  const submitDraft = useAppStore((s) => s.submitDraft);
  const retryDraft = useAppStore((s) => s.retryDraft);
  const stopActiveSession = useAppStore((s) => s.stopActiveSession);

  const isBusy = draft.status === 'submitting' || streaming;

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (draft.status === 'failed') {
      void retryDraft();
      return;
    }
    void submitDraft();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (draft.status === 'submitting') return;
      if (draft.status === 'failed') {
        void retryDraft();
      } else {
        void submitDraft();
      }
    }
  }

  return (
    <div className="border-t border-hairline bg-canvas px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-8">
      <form className="mx-auto w-full max-w-3xl" onSubmit={handleSubmit}>
        {draft.status === 'failed' && (
          <div role="alert" className="mb-2 flex items-center justify-between gap-3 border-l-2 border-danger bg-rail px-3 py-2 text-xs text-danger">
            <span>{draft.userMessage}</span>
            <button
              type="button"
              onClick={() => void retryDraft()}
              className="inline-flex shrink-0 items-center gap-1 border border-danger px-2.5 py-1 font-medium text-danger hover:bg-danger hover:text-white"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry
            </button>
          </div>
        )}

        <div className="flex items-end gap-2 border border-hairline bg-canvas p-2 focus-within:border-accent">
          <textarea
            rows={2}
            value={draft.text}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={draft.status === 'submitting'}
            placeholder={`Message ${dotName}...`}
            aria-label={`Message ${dotName}`}
            className="max-h-40 min-h-[44px] flex-1 resize-none bg-transparent px-2 py-1.5 text-[15px] leading-snug text-ink placeholder:text-ink-muted focus:outline-none disabled:opacity-60"
          />

          {isBusy && activeSessionId !== null ? (
            <button
              type="button"
              onClick={() => void stopActiveSession()}
              aria-label="Stop"
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center border border-ink bg-ink text-white hover:bg-ink/85"
            >
              <Square className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={draft.text.trim().length === 0 || draft.status === 'submitting'}
              aria-label="Send"
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center bg-accent text-white transition-colors hover:bg-accent-hover disabled:bg-hairline disabled:text-ink-muted"
            >
              <ArrowUp className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
