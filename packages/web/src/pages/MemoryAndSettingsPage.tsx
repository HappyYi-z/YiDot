import { useAppStore } from '../state/use-app-store.js';
import { MemoryPanel } from './MemoryPanel.js';
import { SettingsPanel } from './SettingsPanel.js';

export function MemoryAndSettingsPage() {
  const route = useAppStore((s) => s.route);
  const setRoute = useAppStore((s) => s.setRoute);
  const notice = useAppStore((s) => s.notice);
  const tab: 'memory' | 'settings' = route === 'settings' ? 'settings' : 'memory';

  return (
    <div className="mx-auto max-w-4xl px-6 py-8">
      <div className="mb-6 flex gap-6 border-b border-hairline">
        <button
          type="button"
          onClick={() => setRoute('memory')}
          className={`border-b-2 pb-3 text-sm font-medium ${
            tab === 'memory' ? 'border-accent text-accent' : 'border-transparent text-ink-muted hover:text-ink'
          }`}
        >
          Memory
        </button>
        <button
          type="button"
          onClick={() => setRoute('settings')}
          className={`border-b-2 pb-3 text-sm font-medium ${
            tab === 'settings' ? 'border-accent text-accent' : 'border-transparent text-ink-muted hover:text-ink'
          }`}
        >
          Settings
        </button>
      </div>

      {notice !== null && (
        <div
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className={`mb-4 border-l-2 bg-rail px-3 py-2 text-xs ${
            notice.tone === 'error' ? 'border-danger text-danger' : 'border-accent text-ink'
          }`}
        >
          {notice.text}
        </div>
      )}

      {tab === 'memory' ? <MemoryPanel /> : <SettingsPanel />}
    </div>
  );
}
