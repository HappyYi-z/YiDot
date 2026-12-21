import {
  Bookmark,
  CalendarClock,
  LogOut,
  MessageSquare,
  Plus,
  Settings,
  Users,
} from 'lucide-react';
import { useAppStore } from '../state/use-app-store.js';

interface LeftRailProps {
  readonly onNavigate?: () => void;
}

/**
 * Primary navigation rail (INV-WEB-07):
 * Strictly human product labels; zero infrastructure jargon or hardcoded legacy names.
 */
export function LeftRail({ onNavigate }: LeftRailProps) {
  const auth = useAppStore((s) => s.auth);
  const route = useAppStore((s) => s.route);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const dots = useAppStore((s) => s.dots);
  const activeDotId = useAppStore((s) => s.activeDotId);
  const setRoute = useAppStore((s) => s.setRoute);
  const selectSession = useAppStore((s) => s.selectSession);
  const startNewChat = useAppStore((s) => s.startNewChat);
  const logout = useAppStore((s) => s.logout);

  const activeDot = dots.find((d) => d.dotId === activeDotId) ?? dots[0] ?? null;
  const userName = auth.kind === 'authenticated' ? auth.user.displayName : '';

  const navBtnClass = (active: boolean): string =>
    `flex min-h-9 w-full items-center gap-2.5 px-3 text-left text-sm transition-colors ${
      active
        ? 'bg-canvas font-medium text-accent border-l-2 border-accent'
        : 'text-ink-muted hover:bg-canvas/70 hover:text-ink border-l-2 border-transparent'
    }`;

  return (
    <nav aria-label="Primary" className="flex h-full w-64 flex-col border-r border-hairline bg-rail">
      <div className="flex h-14 items-center justify-between border-b border-hairline px-4">
        <div className="flex items-center gap-2.5">
          <span className="h-3 w-3 rounded-full bg-accent" aria-hidden="true" />
          <span className="text-xs font-semibold uppercase tracking-[0.1em] text-ink">
            {activeDot?.displayName ?? 'YiDot'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => {
            startNewChat();
            onNavigate?.();
          }}
          className="inline-flex h-8 items-center gap-1 border border-hairline bg-canvas px-2 text-xs font-medium text-ink hover:border-accent hover:text-accent"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          New chat
        </button>
      </div>

      <div className="space-y-0.5 py-3">
        <button
          type="button"
          onClick={() => {
            setRoute('conversation');
            onNavigate?.();
          }}
          className={navBtnClass(route === 'conversation')}
        >
          <MessageSquare className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Conversations</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setRoute('rooms');
            onNavigate?.();
          }}
          className={navBtnClass(route === 'rooms')}
        >
          <Users className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Rooms</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setRoute('work');
            onNavigate?.();
          }}
          className={navBtnClass(route === 'work')}
        >
          <CalendarClock className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Tasks</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setRoute('memory');
            onNavigate?.();
          }}
          className={navBtnClass(route === 'memory')}
        >
          <Bookmark className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Memory</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setRoute('settings');
            onNavigate?.();
          }}
          className={navBtnClass(route === 'settings')}
        >
          <Settings className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Settings</span>
        </button>
      </div>

      <div className="mt-2 flex-1 overflow-y-auto border-t border-hairline px-3 py-3">
        <h2 className="mb-2 px-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-muted">
          Recent
        </h2>
        {sessions.length === 0 ? (
          <p className="px-1 text-xs text-ink-muted">No saved conversations yet.</p>
        ) : (
          <ul className="space-y-0.5">
            {sessions.map((sess) => {
              const selected = route === 'conversation' && activeSessionId === sess.sessionId;
              return (
                <li key={sess.sessionId}>
                  <button
                    type="button"
                    onClick={() => {
                      void selectSession(sess.sessionId);
                      onNavigate?.();
                    }}
                    className={`w-full truncate px-2 py-1.5 text-left text-xs transition-colors ${
                      selected
                        ? 'bg-canvas font-medium text-ink'
                        : 'text-ink-muted hover:bg-canvas/70 hover:text-ink'
                    }`}
                  >
                    {sess.title}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-hairline px-4 py-3">
        <span className="truncate text-xs font-medium text-ink">{userName}</span>
        <button
          type="button"
          onClick={() => void logout()}
          aria-label="Sign out"
          className="inline-flex h-8 w-8 items-center justify-center text-ink-muted hover:bg-canvas hover:text-danger"
        >
          <LogOut className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
