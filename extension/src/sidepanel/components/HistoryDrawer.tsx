import type { ChatSummary } from '../../types'

export function HistoryDrawer({
  chats,
  activeChatId,
  onSelect,
  onDelete,
  onNewChat,
  onClose,
}: {
  chats: ChatSummary[]
  activeChatId: string | null
  onSelect: (chatId: string) => void
  onDelete: (chatId: string) => void
  onNewChat: () => void
  onClose: () => void
}) {
  return (
    <div className="drawer">
      <div className="drawer-header">
        <h2>Test Sessions</h2>
        <div className="drawer-actions">
          <button type="button" className="btn-primary btn-sm" onClick={onNewChat}>
            + New
          </button>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close history">
            ✕
          </button>
        </div>
      </div>

      <div className="drawer-scroll">
        {chats.length === 0 ? (
          <div className="empty-hint">No saved test sessions yet.</div>
        ) : (
          <div className="history-list">
            {chats.map((c) => (
              <div
                key={c.id}
                className={`history-item ${c.id === activeChatId ? 'is-active' : ''}`}
              >
                <button
                  type="button"
                  className="history-select"
                  onClick={() => onSelect(c.id)}
                >
                  <div className="history-title">{c.title}</div>
                  {c.page_url ? <div className="history-url">{c.page_url}</div> : null}
                </button>
                <button
                  type="button"
                  className="icon-btn history-delete"
                  onClick={() => onDelete(c.id)}
                  title="Delete session"
                  aria-label="Delete session"
                >
                  🗑
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
