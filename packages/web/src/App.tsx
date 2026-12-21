import { useEffect } from 'react';
import type { StoreApi } from 'zustand';
import { AuthGate } from './auth/AuthGate.js';
import { AppShell } from './shell/AppShell.js';
import { defaultAppStore, type AppStoreFull } from './state/app-store.js';
import { AppStoreContext, useAppStore } from './state/use-app-store.js';

function AppRoot() {
  const auth = useAppStore((s) => s.auth);
  const bootstrapAuth = useAppStore((s) => s.bootstrapAuth);
  const setOnline = useAppStore((s) => s.setOnline);
  const dispose = useAppStore((s) => s.dispose);

  useEffect(() => {
    void bootstrapAuth();
    const onOnline = (): void => setOnline(true);
    const onOffline = (): void => setOnline(false);
    globalThis.window.addEventListener('online', onOnline);
    globalThis.window.addEventListener('offline', onOffline);
    return () => {
      globalThis.window.removeEventListener('online', onOnline);
      globalThis.window.removeEventListener('offline', onOffline);
      dispose();
    };
  }, [bootstrapAuth, setOnline, dispose]);

  switch (auth.kind) {
    case 'checking':
      return (
        <div className="flex min-h-[100dvh] items-center justify-center bg-canvas text-xs uppercase tracking-[0.12em] text-ink-muted">
          Loading...
        </div>
      );
    case 'unauthenticated':
      return <AuthGate />;
    case 'authenticated':
      return <AppShell />;
    default: {
      const _exhaustive: never = auth;
      return <div>{String(_exhaustive)}</div>;
    }
  }
}

export function App({ store = defaultAppStore }: { readonly store?: StoreApi<AppStoreFull> }) {
  return (
    <AppStoreContext.Provider value={store}>
      <AppRoot />
    </AppStoreContext.Provider>
  );
}
