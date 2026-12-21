import { useState, type FormEvent } from 'react';
import { useAppStore } from '../state/use-app-store.js';

export function RoomPage() {
  const rooms = useAppStore((s) => s.rooms);
  const activeRoomId = useAppStore((s) => s.activeRoomId);
  const roomMessages = useAppStore((s) => s.roomMessages);
  const dots = useAppStore((s) => s.dots);
  const notice = useAppStore((s) => s.notice);
  const selectRoom = useAppStore((s) => s.selectRoom);
  const createRoom = useAppStore((s) => s.createRoom);
  const sendRoomMessage = useAppStore((s) => s.sendRoomMessage);
  const handoffRoomToDot = useAppStore((s) => s.handoffRoomToDot);

  const [newRoomName, setNewRoomName] = useState('');
  const [messageText, setMessageText] = useState('');
  const defaultDot = dots[0] ?? null;

  async function onCreateRoom(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const ok = await createRoom(newRoomName.trim(), '');
    if (ok) setNewRoomName('');
  }

  async function onSend(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const ok = await sendRoomMessage(messageText.trim());
    if (ok) setMessageText('');
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6 px-6 py-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-xl font-semibold tracking-tight text-ink">Rooms</h1>
        <form className="flex gap-2" onSubmit={(e) => void onCreateRoom(e)}>
          <input
            type="text"
            required
            placeholder="New room name"
            value={newRoomName}
            onChange={(e) => setNewRoomName(e.target.value)}
            className="border border-hairline px-3 py-1.5 text-sm text-ink focus:border-accent"
          />
          <button type="submit" className="bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover">
            Create
          </button>
        </form>
      </div>

      {notice !== null && (
        <p className={`border-l-2 bg-rail px-3 py-2 text-xs ${notice.tone === 'error' ? 'border-danger text-danger' : 'border-accent text-ink'}`}>
          {notice.text}
        </p>
      )}

      <div className="flex flex-wrap gap-2 border-b border-hairline pb-3">
        {rooms.length === 0 ? (
          <p className="text-sm text-ink-muted">No rooms yet.</p>
        ) : (
          rooms.map((room) => (
            <button
              key={room.roomId}
              type="button"
              onClick={() => void selectRoom(room.roomId)}
              className={`border px-3 py-1.5 text-xs font-medium ${
                activeRoomId === room.roomId
                  ? 'border-accent text-accent'
                  : 'border-hairline text-ink-muted hover:text-ink'
              }`}
            >
              {room.name}
            </button>
          ))
        )}
      </div>

      {activeRoomId !== null && (
        <div className="space-y-4">
          {defaultDot !== null && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void handoffRoomToDot(defaultDot.dotId)}
                className="border border-hairline px-3 py-1.5 text-xs font-medium text-ink hover:border-accent hover:text-accent"
              >
                Delegate to {defaultDot.displayName}
              </button>
            </div>
          )}

          <div className="divide-y divide-hairline border border-hairline">
            {roomMessages.length === 0 ? (
              <p className="p-4 text-sm text-ink-muted">No messages in this room yet.</p>
            ) : (
              roomMessages.map((msg) => (
                <div key={msg.id} className="p-4">
                  <div className="flex justify-between text-xs text-ink-muted">
                    <span className="font-medium text-ink">{msg.senderName}</span>
                    <time className="tabular-nums">{msg.createdAt.slice(11, 16)}</time>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-sm text-ink">{msg.content}</p>
                </div>
              ))
            )}
          </div>

          <form className="flex gap-2" onSubmit={(e) => void onSend(e)}>
            <input
              type="text"
              required
              placeholder="Write to room..."
              value={messageText}
              onChange={(e) => setMessageText(e.target.value)}
              className="flex-1 border border-hairline px-3 py-2 text-sm text-ink focus:border-accent"
            />
            <button type="submit" className="bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover">
              Post
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
