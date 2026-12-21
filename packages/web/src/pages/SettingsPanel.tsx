import { useState, type FormEvent } from 'react';
import type { ProviderApiKind } from '@yidot/protocol';
import { useAppStore } from '../state/use-app-store.js';

export function SettingsPanel() {
  const auth = useAppStore((s) => s.auth);
  const dots = useAppStore((s) => s.dots);
  const usage = useAppStore((s) => s.usage);
  const providers = useAppStore((s) => s.providers);
  const updateDot = useAppStore((s) => s.updateDot);
  const createProvider = useAppStore((s) => s.createProvider);

  const defaultDot = dots[0] ?? null;
  const [dotName, setDotName] = useState(defaultDot?.displayName ?? '');
  const [provName, setProvName] = useState('');
  const [provKind, setProvKind] = useState<ProviderApiKind>('anthropic-messages');
  const [provUrl, setProvUrl] = useState('https://api.anthropic.com');
  const [provModel, setProvModel] = useState('claude-sonnet-4-5');
  const [provKey, setProvKey] = useState('');

  const isAdmin = auth.kind === 'authenticated' && auth.user.role === 'admin';

  async function onRenameDot(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (defaultDot === null || dotName.trim().length === 0) return;
    await updateDot(defaultDot.dotId, { displayName: dotName.trim() });
  }

  async function onAddProvider(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const ok = await createProvider({
      name: provName.trim(),
      apiKind: provKind,
      baseUrl: provUrl.trim(),
      defaultModel: provModel.trim(),
      apiKey: provKey.trim(),
      isDefault: providers.length === 0,
    });
    if (ok) {
      setProvName('');
      setProvKey('');
    }
  }

  return (
    <div className="space-y-8">
      {defaultDot !== null && (
        <section className="border border-hairline p-4">
          <h2 className="text-sm font-semibold text-ink">Assistant Profile</h2>
          <p className="mt-1 text-xs text-ink-muted">Version {defaultDot.version}</p>
          <form className="mt-3 flex gap-2" onSubmit={(e) => void onRenameDot(e)}>
            <input
              type="text"
              value={dotName}
              onChange={(e) => setDotName(e.target.value)}
              placeholder={defaultDot.displayName}
              aria-label="Assistant display name"
              className="flex-1 border border-hairline px-3 py-2 text-sm text-ink focus:border-accent"
            />
            <button type="submit" className="bg-accent px-4 text-xs font-medium text-white hover:bg-accent-hover">
              Save
            </button>
          </form>
        </section>
      )}

      {usage !== null && (
        <section className="border border-hairline p-4">
          <h2 className="text-sm font-semibold text-ink">Usage Summary</h2>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
            <div>
              <dt className="text-ink-muted">Runs</dt>
              <dd className="tabular-nums mt-0.5 text-base font-semibold text-ink">{usage.totalRuns}</dd>
            </div>
            <div>
              <dt className="text-ink-muted">Input tokens</dt>
              <dd className="tabular-nums mt-0.5 text-base font-semibold text-ink">{usage.inputTokens}</dd>
            </div>
            <div>
              <dt className="text-ink-muted">Output tokens</dt>
              <dd className="tabular-nums mt-0.5 text-base font-semibold text-ink">{usage.outputTokens}</dd>
            </div>
            <div>
              <dt className="text-ink-muted">Unpriced runs</dt>
              <dd className="tabular-nums mt-0.5 text-base font-semibold text-ink">{usage.unpricedRuns}</dd>
            </div>
          </dl>
          {usage.pricedRuns > 0 && (
            <p className="tabular-nums mt-3 text-xs text-ink-muted">
              Verified cost: ${usage.verifiedCostUsd.toFixed(4)} ({usage.pricedRuns} priced)
            </p>
          )}
        </section>
      )}

      {isAdmin && (
        <section className="border border-hairline p-4">
          <h2 className="text-sm font-semibold text-ink">Model Providers</h2>
          <ul className="mt-3 divide-y divide-hairline border border-hairline">
            {providers.length === 0 ? (
              <li className="p-3 text-xs text-ink-muted">No providers configured.</li>
            ) : (
              providers.map((p) => (
                <li key={p.providerId} className="flex items-center justify-between p-3 text-xs">
                  <div>
                    <p className="font-medium text-ink">{p.name}</p>
                    <p className="font-mono text-ink-muted">{p.apiKind} · {p.defaultModel}</p>
                  </div>
                  {p.isDefault && <span className="border border-accent px-2 py-0.5 text-[10px] font-semibold uppercase text-accent">Default</span>}
                </li>
              ))
            )}
          </ul>

          <form className="mt-4 grid gap-2 sm:grid-cols-2" onSubmit={(e) => void onAddProvider(e)}>
            <input required placeholder="Name" value={provName} onChange={(e) => setProvName(e.target.value)} className="border border-hairline px-3 py-2 text-xs text-ink" />
            <select value={provKind} onChange={(e) => setProvKind(e.target.value === 'openai-completions' ? 'openai-completions' : 'anthropic-messages')} className="border border-hairline bg-canvas px-3 py-2 text-xs text-ink">
              <option value="anthropic-messages">anthropic-messages</option>
              <option value="openai-completions">openai-completions</option>
            </select>
            <input required placeholder="Base URL" value={provUrl} onChange={(e) => setProvUrl(e.target.value)} className="border border-hairline px-3 py-2 text-xs text-ink" />
            <input required placeholder="Default model" value={provModel} onChange={(e) => setProvModel(e.target.value)} className="border border-hairline px-3 py-2 text-xs text-ink" />
            <input required type="password" placeholder="API key" value={provKey} onChange={(e) => setProvKey(e.target.value)} className="border border-hairline px-3 py-2 text-xs text-ink sm:col-span-2" />
            <button type="submit" className="bg-accent px-4 py-2 text-xs font-medium text-white hover:bg-accent-hover sm:col-span-2">
              Add provider
            </button>
          </form>
        </section>
      )}
    </div>
  );
}
