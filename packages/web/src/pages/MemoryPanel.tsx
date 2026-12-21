import { useState, type FormEvent } from 'react';
import type { MemoryKind } from '@yidot/protocol';
import { useAppStore } from '../state/use-app-store.js';

export function MemoryPanel() {
  const memoryItems = useAppStore((s) => s.memoryItems);
  const memoryConflict = useAppStore((s) => s.memoryConflict);
  const loadMemory = useAppStore((s) => s.loadMemory);
  const createMemory = useAppStore((s) => s.createMemory);
  const updateMemory = useAppStore((s) => s.updateMemory);
  const deleteMemory = useAppStore((s) => s.deleteMemory);
  const keepServer = useAppStore((s) => s.resolveMemoryConflictKeepServer);
  const overwriteServer = useAppStore((s) => s.resolveMemoryConflictOverwrite);

  const [query, setQuery] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editKind, setEditKind] = useState<MemoryKind>('fact');
  const [editRev, setEditRev] = useState(1);

  async function onCreate(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const ok = await createMemory({ kind: 'fact', title: title.trim(), content: content.trim() });
    if (ok) {
      setTitle('');
      setContent('');
    }
  }

  async function onSaveEdit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (editingId === null) return;
    const ok = await updateMemory(editingId, {
      expectedRevision: editRev,
      kind: editKind,
      title: editTitle,
      content: editContent,
    });
    if (ok) setEditingId(null);
  }

  return (
    <div className="space-y-6">
      {/* INV-WEB-05: Side-by-side 409 conflict preservation editor */}
      {memoryConflict !== null && (
        <section role="alert" className="border-2 border-danger bg-rail p-4">
          <h3 className="text-sm font-semibold text-danger">
            Version conflict — your draft was preserved
          </h3>
          <div className="mt-3 grid gap-4 md:grid-cols-2">
            <div className="border border-hairline bg-canvas p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-accent">Your local draft</p>
              <p className="mt-1 text-sm font-medium text-ink">{memoryConflict.localTitle}</p>
              <p className="mt-1 whitespace-pre-wrap text-xs text-ink">{memoryConflict.localContent}</p>
            </div>
            <div className="border border-hairline bg-canvas p-3">
              <p className="tabular-nums text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
                Server version (rev {memoryConflict.serverItem.revision})
              </p>
              <p className="mt-1 text-sm font-medium text-ink">{memoryConflict.serverItem.title}</p>
              <p className="mt-1 whitespace-pre-wrap text-xs text-ink">{memoryConflict.serverItem.content}</p>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                void overwriteServer().then((ok) => {
                  if (ok) setEditingId(null);
                });
              }}
              className="bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
            >
              Overwrite with my draft
            </button>
            <button
              type="button"
              onClick={() => {
                keepServer();
                setEditingId(null);
              }}
              className="border border-hairline bg-canvas px-3 py-1.5 text-xs font-medium text-ink hover:border-ink"
            >
              Keep server version
            </button>
          </div>
        </section>
      )}

      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void loadMemory(query); }}>
        <input
          type="search"
          placeholder="Search memory..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="flex-1 border border-hairline px-3 py-2 text-sm text-ink focus:border-accent"
        />
        <button type="submit" className="border border-hairline px-4 text-xs font-medium text-ink hover:border-ink">
          Search
        </button>
      </form>

      <form className="space-y-2 border border-hairline p-4" onSubmit={(e) => void onCreate(e)}>
        <input
          type="text"
          required
          placeholder="Memory title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="w-full border border-hairline px-3 py-2 text-sm text-ink focus:border-accent"
        />
        <textarea
          rows={2}
          required
          placeholder="Content to remember..."
          value={content}
          onChange={(e) => setContent(e.target.value)}
          className="w-full border border-hairline px-3 py-2 text-sm text-ink focus:border-accent"
        />
        <button type="submit" className="bg-accent px-4 py-2 text-xs font-medium text-white hover:bg-accent-hover">
          Save memory
        </button>
      </form>

      <div className="divide-y divide-hairline border border-hairline">
        {memoryItems.length === 0 ? (
          <p className="p-4 text-sm text-ink-muted">No saved memories.</p>
        ) : (
          memoryItems.map((item) => (
            <div key={item.memoryId} className="p-4">
              {editingId === item.memoryId ? (
                <form className="space-y-2" onSubmit={(e) => void onSaveEdit(e)}>
                  <input
                    type="text"
                    required
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="w-full border border-hairline px-3 py-1.5 text-sm text-ink"
                  />
                  <textarea
                    rows={3}
                    required
                    value={editContent}
                    onChange={(e) => setEditContent(e.target.value)}
                    className="w-full border border-hairline px-3 py-1.5 text-sm text-ink"
                  />
                  <div className="flex gap-2">
                    <button type="submit" className="bg-accent px-3 py-1.5 text-xs font-medium text-white">
                      Save
                    </button>
                    <button type="button" onClick={() => setEditingId(null)} className="border border-hairline px-3 py-1.5 text-xs text-ink">
                      Cancel
                    </button>
                  </div>
                </form>
              ) : (
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h3 className="text-sm font-medium text-ink">{item.title}</h3>
                    <p className="mt-1 whitespace-pre-wrap text-xs text-ink-muted">{item.content}</p>
                    <p className="tabular-nums mt-1 text-[10px] uppercase tracking-wider text-ink-muted">
                      {item.kind} · rev {item.revision}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(item.memoryId);
                        setEditTitle(item.title);
                        setEditContent(item.content);
                        setEditKind(item.kind);
                        setEditRev(item.revision);
                      }}
                      className="border border-hairline px-2.5 py-1 text-xs text-ink hover:border-ink"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => void deleteMemory(item.memoryId, item.revision)}
                      className="border border-danger px-2.5 py-1 text-xs text-danger hover:bg-danger hover:text-white"
                    >
                      Forget
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
