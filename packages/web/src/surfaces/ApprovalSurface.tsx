import { AlertTriangle, Check, X } from 'lucide-react';
import { useAppStore } from '../state/use-app-store.js';

function stateBadgeStyle(state: string): string {
  switch (state) {
    case 'pending': return 'border-accent text-accent';
    case 'approved':
    case 'completed': return 'border-ink text-ink';
    case 'uncertain':
    case 'denied':
    case 'cancelled': return 'border-danger text-danger';
    default: return 'border-hairline text-ink-muted';
  }
}

/**
 * WYSIWYS approval surface (INV-WEB-04):
 * - Displays rendered operation kind, target descriptor, parametersDigest, and expiry.
 * - Submits the exact rendered parametersDigest + fresh requestId.
 * - Explicitly warns on terminal 'uncertain' state with Approve/Deny disabled.
 */
export function ApprovalSurface() {
  const approvals = useAppStore((s) => s.approvals);
  const notice = useAppStore((s) => s.notice);
  const decideApproval = useAppStore((s) => s.decideApproval);

  return (
    <div className="space-y-4">
      {notice !== null && (
        <div
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className={`border-l-2 px-3 py-2 text-xs ${
            notice.tone === 'error' ? 'border-danger bg-rail text-danger' : 'border-accent bg-rail text-ink'
          }`}
        >
          {notice.text}
        </div>
      )}

      {approvals.length === 0 ? (
        <p className="py-8 text-sm text-ink-muted">No pending or recent approvals for this conversation.</p>
      ) : (
        approvals.map((apr) => {
          const isPending = apr.state === 'pending';
          const isUncertain = apr.state === 'uncertain';
          return (
            <article key={apr.approvalId} className="border border-hairline bg-canvas p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-muted">
                    {apr.operation.kind}
                  </span>
                  <h3 className="mt-1 text-sm font-semibold text-ink">{apr.targetDescriptor}</h3>
                </div>
                <span className={`border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${stateBadgeStyle(apr.state)}`}>
                  {apr.state}
                </span>
              </div>

              <dl className="mt-3 space-y-1.5 border-t border-hairline pt-3 text-xs">
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">Digest</dt>
                  <dd className="tabular-nums truncate font-mono text-ink" title={apr.parametersDigest}>
                    {apr.parametersDigest.slice(0, 16)}…
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">Expires</dt>
                  <dd className="tabular-nums text-ink">{apr.expiresAt.slice(0, 16).replace('T', ' ')} UTC</dd>
                </div>
              </dl>

              {isUncertain && (
                <div className="mt-3 flex items-start gap-2 border-l-2 border-danger bg-rail p-2.5 text-xs text-danger">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>This side effect may have been sent. Verify externally and do not retry blindly.</span>
                </div>
              )}

              <div className="mt-4 flex gap-2">
                <button
                  type="button"
                  disabled={!isPending}
                  onClick={() => void decideApproval(apr.approvalId, 'approve')}
                  className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 bg-accent px-3 text-sm font-medium text-white hover:bg-accent-hover disabled:bg-hairline disabled:text-ink-muted"
                >
                  <Check className="h-4 w-4" aria-hidden="true" />
                  Approve
                </button>
                <button
                  type="button"
                  disabled={!isPending && apr.state !== 'approved'}
                  onClick={() => void decideApproval(apr.approvalId, 'deny')}
                  className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 border border-danger px-3 text-sm font-medium text-danger hover:bg-danger hover:text-white disabled:border-hairline disabled:text-ink-muted"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                  Deny
                </button>
              </div>
            </article>
          );
        })
      )}
    </div>
  );
}
