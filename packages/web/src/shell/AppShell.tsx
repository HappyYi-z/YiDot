import * as Dialog from '@radix-ui/react-dialog';
import { Menu, WifiOff } from 'lucide-react';
import { useState } from 'react';
import { ConversationCanvas } from '../conversation/ConversationCanvas.js';
import { MemoryAndSettingsPage } from '../pages/MemoryAndSettingsPage.js';
import { RoomPage } from '../pages/RoomPage.js';
import { WorkPage } from '../pages/WorkPage.js';
import { useAppStore } from '../state/use-app-store.js';
import { LeftRail } from './LeftRail.js';
import { SecondarySurfaceHost } from './SecondarySurfaceHost.js';

/**
 * Dual-plane Swiss shell (INV-WEB-02):
 * - Desktop: fixed LeftRail + flexible MainCanvas (strictly 2 visual planes).
 * - Mobile: full-screen h-[100dvh] canvas with zero bottom navigation bar.
 */
export function AppShell() {
  const route = useAppStore((s) => s.route);
  const isOnline = useAppStore((s) => s.isOnline);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  return (
    <div className="flex h-[100dvh] w-full overflow-hidden bg-canvas">
      {/* Desktop LeftRail */}
      <aside className="hidden shrink-0 md:flex">
        <LeftRail />
      </aside>

      {/* Mobile slide-over navigation drawer */}
      <Dialog.Root open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-ink/25 md:hidden" />
          <Dialog.Content className="fixed inset-y-0 left-0 z-50 flex md:hidden">
            <Dialog.Title className="sr-only">Navigation</Dialog.Title>
            <Dialog.Description className="sr-only">Switch between conversations, rooms, tasks, and settings.</Dialog.Description>
            <LeftRail onNavigate={() => setMobileNavOpen(false)} />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Primary canvas plane */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {!isOnline && (
          <div role="status" className="flex shrink-0 items-center gap-2 border-b border-danger bg-rail px-4 py-2 text-xs text-danger">
            <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Offline — viewing current in-memory state. Refresh once connection returns.</span>
          </div>
        )}

        {route === 'conversation' ? (
          <ConversationCanvas onOpenMobileNav={() => setMobileNavOpen(true)} />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <header className="flex h-14 shrink-0 items-center gap-3 border-b border-hairline px-4 md:hidden">
              <button
                type="button"
                onClick={() => setMobileNavOpen(true)}
                aria-label="Open navigation"
                className="inline-flex h-9 w-9 items-center justify-center text-ink hover:bg-rail"
              >
                <Menu className="h-5 w-5" aria-hidden="true" />
              </button>
              <span className="text-sm font-semibold text-ink">
                {route === 'rooms' ? 'Rooms' : route === 'work' ? 'Tasks' : route === 'memory' ? 'Memory' : 'Settings'}
              </span>
            </header>
            <div className="flex-1 overflow-y-auto">
              {route === 'rooms' && <RoomPage />}
              {route === 'work' && <WorkPage />}
              {(route === 'memory' || route === 'settings') && <MemoryAndSettingsPage />}
            </div>
          </div>
        )}
      </main>

      {/* Single-slot on-demand secondary drawer / mobile bottom sheet */}
      <SecondarySurfaceHost />
    </div>
  );
}
