import { Activity, Gauge, ListOrdered, Menu, ShieldAlert } from 'lucide-react';
import { useAppStore } from '../state/use-app-store.js';
import { Composer } from './Composer.js';
import { MessageTimeline } from './MessageTimeline.js';

function syncLabel(phase: string, isOnline: boolean): { text: string; tone: string } {
  if (!isOnline) return { text: 'Offline', tone: 'text-danger' };
  switch (phase) {
    case 'live': return { text: 'Live', tone: 'text-accent' };
    case 'syncing_snapshot': return { text: 'Syncing', tone: 'text-ink-muted' };
    case 'connecting':
    case 'reconnecting': return { text: 'Reconnecting', tone: 'text-danger' };
    default: return { text: 'Ready', tone: 'text-ink-muted' };
  }
}

export function ConversationCanvas({ onOpenMobileNav }: { readonly onOpenMobileNav: () => void }) {
  const dots = useAppStore((s) => s.dots);
  const activeDotId = useAppStore((s) => s.activeDotId);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const sync = useAppStore((s) => s.sync);
  const isOnline = useAppStore((s) => s.isOnline);
  const approvals = useAppStore((s) => s.approvals);
  const durableQueue = useAppStore((s) => s.durableQueue);
  const openSecondarySurface = useAppStore((s) => s.openSecondarySurface);

  const activeDot = dots.find((d) => d.dotId === activeDotId) ?? dots[0] ?? null;
  const dotName = activeDot?.displayName ?? 'YiDot';
  const activeSession = sessions.find((s) => s.sessionId === activeSessionId) ?? null;
  const pendingApprovalsCount = approvals.filter((a) => a.state === 'pending').length;
  const syncInfo = syncLabel(sync.phase, isOnline);

  return (
    <section className="flex min-h-0 flex-1 flex-col bg-canvas">
      {/* Top Swiss hairline editorial index strip */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-hairline px-4 md:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={onOpenMobileNav}
            aria-label="Open navigation"
            className="inline-flex h-9 w-9 items-center justify-center text-ink hover:bg-rail md:hidden"
          >
            <Menu className="h-5 w-5" aria-hidden="true" />
          </button>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold text-ink">
              {activeSession?.title ?? dotName}
            </h1>
            <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.06em]">
              <span className={syncInfo.tone}>{syncInfo.text}</span>
              {activeSession !== null && (
                <span className="text-ink-muted">{dotName}</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => openSecondarySurface({ kind: 'approval', approvalId: null })}
            className={`inline-flex min-h-9 items-center gap-1.5 border px-2.5 text-xs font-medium transition-colors ${
              pendingApprovalsCount > 0
                ? 'border-danger text-danger hover:bg-danger hover:text-white'
                : 'border-hairline text-ink hover:border-ink'
            }`}
          >
            <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Approvals</span>
            {pendingApprovalsCount > 0 && (
              <span className="tabular-nums font-semibold">{pendingApprovalsCount}</span>
            )}
          </button>

          <button
            type="button"
            onClick={() => openSecondarySurface({ kind: 'context_budget' })}
            aria-label="Context"
            className="inline-flex min-h-9 items-center gap-1.5 border border-hairline px-2.5 text-xs font-medium text-ink hover:border-ink"
          >
            <Gauge className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Context</span>
          </button>

          <button
            type="button"
            onClick={() => openSecondarySurface({ kind: 'tool_trace' })}
            aria-label="Trace"
            className="inline-flex min-h-9 items-center gap-1.5 border border-hairline px-2.5 text-xs font-medium text-ink hover:border-ink"
          >
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Trace</span>
          </button>

          {durableQueue !== null && (
            <button
              type="button"
              onClick={() => openSecondarySurface({ kind: 'queue_control' })}
              aria-label="Queue"
              className="inline-flex min-h-9 items-center gap-1.5 border border-hairline px-2.5 text-xs font-medium text-ink hover:border-ink"
            >
              <ListOrdered className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Queue</span>
            </button>
          )}
        </div>
      </header>

      <MessageTimeline dotName={dotName} />
      <Composer dotName={dotName} />
    </section>
  );
}
