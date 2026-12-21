import { useAppStore } from '../state/use-app-store.js';

export function ContextBudgetSurface() {
  const budget = useAppStore((s) => s.budget);
  const preview = useAppStore((s) => s.preview);

  if (budget === null && preview === null) {
    return <p className="py-8 text-sm text-ink-muted">Send a message to inspect context budget and hashes.</p>;
  }

  return (
    <div className="space-y-4">
      {budget !== null && (
        <section className="border border-hairline p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-muted">Budget Status</h3>
            <span
              className={`border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                budget.status === 'hard_exceeded'
                  ? 'border-danger text-danger'
                  : budget.status === 'warning'
                    ? 'border-accent text-accent'
                    : 'border-hairline text-ink'
              }`}
            >
              {budget.status}
            </span>
          </div>
          <dl className="mt-3 space-y-2 text-xs">
            <div className="flex justify-between">
              <dt className="text-ink-muted">Startup tokens</dt>
              <dd className="tabular-nums font-medium text-ink">{budget.startupTokens ?? '—'}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-ink-muted">Total tokens</dt>
              <dd className="tabular-nums font-medium text-ink">{budget.totalTokens ?? '—'}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-ink-muted">Window limit</dt>
              <dd className="tabular-nums font-medium text-ink">{budget.maxTokens ?? '—'}</dd>
            </div>
          </dl>
          {budget.warning !== undefined && (
            <p className="mt-3 border-l-2 border-accent bg-rail px-2.5 py-2 text-xs text-ink">{budget.warning}</p>
          )}
          {budget.error !== undefined && (
            <p className="mt-3 border-l-2 border-danger bg-rail px-2.5 py-2 text-xs text-danger">{budget.error}</p>
          )}
        </section>
      )}

      {preview !== null && (
        <section className="border border-hairline p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-muted">Snapshot Integrity</h3>
            <span className="text-xs font-medium text-ink">{preview.freshness}</span>
          </div>
          <dl className="mt-3 space-y-2 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-ink-muted">Prompt hash</dt>
              <dd className="tabular-nums font-mono text-ink">{preview.promptHash.slice(0, 12)}…</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-ink-muted">Config digest</dt>
              <dd className="tabular-nums font-mono text-ink">{preview.expectedConfigFingerprint.slice(0, 12)}…</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-ink-muted">Last run</dt>
              <dd className="tabular-nums text-ink">{preview.lastRunAt !== null ? preview.lastRunAt.slice(0, 16).replace('T', ' ') : '—'}</dd>
            </div>
          </dl>
        </section>
      )}
    </div>
  );
}

export function ToolTraceSurface() {
  const toolTrace = useAppStore((s) => s.toolTrace);
  if (toolTrace.length === 0) {
    return <p className="py-8 text-sm text-ink-muted">No tool activity recorded in this session view.</p>;
  }
  return (
    <ul className="divide-y divide-hairline border border-hairline">
      {toolTrace.map((item) => (
        <li key={item.toolCallId} className="flex items-center justify-between gap-2 px-3 py-2.5 text-xs">
          <span className="font-mono text-ink">{item.toolName}</span>
          <span
            className={`uppercase tracking-wider ${
              item.status === 'error' ? 'text-danger' : item.status === 'running' ? 'text-accent' : 'text-ink-muted'
            }`}
          >
            {item.status}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function QueueControlSurface() {
  const queue = useAppStore((s) => s.durableQueue);
  const sendQueueControl = useAppStore((s) => s.sendQueueControl);

  if (queue === null) {
    return <p className="py-8 text-sm text-ink-muted">Queue controls are available for long-running background tasks.</p>;
  }

  return (
    <div className="space-y-4">
      <section className="border border-hairline p-4 text-xs">
        <dl className="space-y-2">
          <div className="flex justify-between">
            <dt className="text-ink-muted">Scheduling</dt>
            <dd className="font-medium text-ink">{queue.scheduling}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-ink-muted">Pending items</dt>
            <dd className="tabular-nums font-medium text-ink">{queue.pendingSubmissionCount}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-ink-muted">Queue digest</dt>
            <dd className="tabular-nums font-mono text-ink">{queue.queueDigest.slice(0, 14)}…</dd>
          </div>
        </dl>
      </section>

      <section className="border border-hairline p-4">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-muted">Active Tasks</h3>
        {queue.liveTaskIds.length === 0 ? (
          <p className="mt-2 text-xs text-ink-muted">No running tasks.</p>
        ) : (
          <ul className="mt-3 divide-y divide-hairline">
            {queue.liveTaskIds.map((taskId) => (
              <li key={taskId} className="flex items-center justify-between py-2 text-xs">
                <span className="tabular-nums font-mono text-ink">Task #{taskId}</span>
                <button
                  type="button"
                  onClick={() => void sendQueueControl({ kind: 'abort_task', taskId })}
                  className="border border-danger px-2.5 py-1 font-medium text-danger hover:bg-danger hover:text-white"
                >
                  Abort
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
