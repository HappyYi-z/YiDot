import { useState, type FormEvent } from 'react';
import { useAppStore } from '../state/use-app-store.js';

export function AuthGate() {
  const authError = useAppStore((s) => s.authError);
  const login = useAppStore((s) => s.login);
  const register = useAppStore((s) => s.register);

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      if (mode === 'login') {
        await login(username.trim(), password);
      } else {
        await register(username.trim(), displayName.trim(), password);
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-canvas px-4 py-10">
      <div className="w-full max-w-sm border border-hairline bg-canvas p-8">
        <div className="mb-8 flex items-center gap-3">
          <span className="inline-block h-3.5 w-3.5 rounded-full bg-accent" aria-hidden="true" />
          <span className="text-sm font-semibold tracking-[0.08em] uppercase text-ink">YiDot</span>
        </div>

        <h1 className="text-2xl font-semibold tracking-tight text-ink">
          {mode === 'login' ? 'Sign in' : 'Create account'}
        </h1>
        <p className="mt-1.5 text-sm text-ink-muted">
          {mode === 'login'
            ? 'Continue to your conversations.'
            : 'The first account becomes the instance administrator.'}
        </p>

        <form className="mt-6 space-y-4" onSubmit={(e) => void handleSubmit(e)}>
          <div>
            <label htmlFor="auth-username" className="block text-xs font-medium uppercase tracking-wider text-ink-muted">
              Username
            </label>
            <input
              id="auth-username"
              type="text"
              autoComplete="username"
              required
              minLength={2}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="mt-1.5 w-full border border-hairline bg-canvas px-3 py-2 text-sm text-ink focus:border-accent"
            />
          </div>

          {mode === 'register' && (
            <div>
              <label htmlFor="auth-display" className="block text-xs font-medium uppercase tracking-wider text-ink-muted">
                Display name
              </label>
              <input
                id="auth-display"
                type="text"
                autoComplete="name"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="mt-1.5 w-full border border-hairline bg-canvas px-3 py-2 text-sm text-ink focus:border-accent"
              />
            </div>
          )}

          <div>
            <label htmlFor="auth-password" className="block text-xs font-medium uppercase tracking-wider text-ink-muted">
              Password
            </label>
            <input
              id="auth-password"
              type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              required
              minLength={mode === 'register' ? 8 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1.5 w-full border border-hairline bg-canvas px-3 py-2 text-sm text-ink focus:border-accent"
            />
          </div>

          {authError !== null && (
            <div role="alert" className="border-l-2 border-danger bg-rail px-3 py-2 text-xs text-danger">
              {authError}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="min-h-11 w-full bg-accent px-4 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-50"
          >
            {submitting ? 'Working...' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </form>

        <div className="mt-6 border-t border-hairline pt-4 text-xs text-ink-muted">
          {mode === 'login' ? (
            <button
              type="button"
              onClick={() => setMode('register')}
              className="font-medium text-accent hover:underline"
            >
              Need an account? Create one
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setMode('login')}
              className="font-medium text-accent hover:underline"
            >
              Already have an account? Sign in
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
