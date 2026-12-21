import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useAppStore } from '../state/use-app-store.js';
import type { SecondarySurface } from '../state/types.js';
import { ApprovalSurface } from '../surfaces/ApprovalSurface.js';
import {
  ContextBudgetSurface,
  QueueControlSurface,
  ToolTraceSurface,
} from '../surfaces/ContextAndQueueSurface.js';

function surfaceMeta(surface: SecondarySurface): { title: string; description: string } {
  switch (surface.kind) {
    case 'none':
      return { title: '', description: '' };
    case 'approval':
      return {
        title: 'Approvals',
        description: 'Review the exact action summary and digest before deciding.',
      };
    case 'context_budget':
      return {
        title: 'Context',
        description: 'Token budget status and current snapshot integrity hashes.',
      };
    case 'queue_control':
      return {
        title: 'Queue',
        description: 'Inspect pending work and stop individual active tasks.',
      };
    case 'tool_trace':
      return {
        title: 'Activity Trace',
        description: 'Recent tool invocations observed in this conversation.',
      };
    default: {
      const _exhaustive: never = surface;
      return { title: String(_exhaustive), description: '' };
    }
  }
}

/**
 * Single-slot SecondarySurfaceHost (INV-WEB-02):
 * Renders AT MOST ONE Radix Dialog as a right drawer on desktop or bottom sheet on mobile.
 */
export function SecondarySurfaceHost() {
  const surface = useAppStore((s) => s.secondarySurface);
  const closeSecondarySurface = useAppStore((s) => s.closeSecondarySurface);

  const isOpen = surface.kind !== 'none';
  const meta = surfaceMeta(surface);

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) closeSecondarySurface();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-ink/25" />
        <Dialog.Content className="fixed right-0 bottom-0 z-50 flex max-h-[85dvh] w-full flex-col border-t border-hairline bg-canvas md:top-0 md:bottom-0 md:h-full md:max-h-full md:w-[420px] md:border-t-0 md:border-l">
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-hairline px-5">
            <div className="min-w-0">
              <Dialog.Title className="text-sm font-semibold text-ink">{meta.title}</Dialog.Title>
              <Dialog.Description className="sr-only">{meta.description}</Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close panel"
                className="inline-flex h-9 w-9 items-center justify-center text-ink-muted hover:bg-rail hover:text-ink"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>
          <div className="flex-1 overflow-y-auto p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
            {surface.kind === 'approval' && <ApprovalSurface />}
            {surface.kind === 'context_budget' && <ContextBudgetSurface />}
            {surface.kind === 'queue_control' && <QueueControlSurface />}
            {surface.kind === 'tool_trace' && <ToolTraceSurface />}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
