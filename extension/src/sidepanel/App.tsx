import { useCallback, useEffect, useRef, useState } from 'react'
import {
  answerQuestion,
  deleteChat,
  fetchChat,
  fetchChats,
  fetchHealth,
  fetchModels,
  fetchServers,
  postBrowserResult,
  stopChat,
  streamAgentTurn,
} from '../api/backend'
import {
  connectPanel,
  endBrowserRun,
  executeBrowserAction,
  getActiveTabInfo,
  subscribeTabChanges,
} from '../lib/chromeBridge'
import { mergeDocuments, readDocument } from '../lib/documents'
import { applyEvent, settleParts } from '../lib/parts'
import type {
  ActiveTabInfo,
  AgentSettings,
  ChatMessage,
  ChatSummary,
  FindingRecord,
  MessagePart,
  ReferenceDocument,
  VllmServer,
} from '../types'
import { DocumentBar } from './components/DocumentBar'
import { FindingCard } from './components/FindingCard'
import { FindingsDrawer } from './components/FindingsDrawer'
import { HistoryDrawer } from './components/HistoryDrawer'
import { Markdown } from './components/Markdown'
import { SettingsDrawer } from './components/SettingsDrawer'
import { ToolCard } from './components/ToolCard'
import './styles.css'

const SETTINGS_KEY = 'ui-test-agent.settings.v1'

const DEFAULT_SETTINGS: AgentSettings = {
  backendUrl: 'http://127.0.0.1:8788',
  server: '',
  model: '',
  apiKey: '',
  systemPrompt: '',
  temperature: 0.2,
  maxTokens: 4096,
  enableThinking: false,
  maxSteps: 35,
  safetyMode: 'ask',
  allowedSites: '',
}

const QUICK_PROMPTS = [
  'Audit this page for layout bugs, broken images, accessibility issues, and console/network errors.',
  'Test the main form and validation states on this page. Ask me if you need specific test data.',
  'Explore the interactive controls and navigation on this page and report what passes or fails.',
]

function loadSettings(): AgentSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null') as Partial<AgentSettings> | null
    if (!raw || typeof raw !== 'object') return DEFAULT_SETTINGS
    return { ...DEFAULT_SETTINGS, ...raw, apiKey: '' }
  } catch {
    return DEFAULT_SETTINGS
  }
}

function makeId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function AssistantMessageBody({
  parts,
  isStreaming,
  onAnswerQuestion,
}: {
  parts: MessagePart[]
  isStreaming: boolean
  onAnswerQuestion: (requestId: string, answer: string, cancelled?: boolean) => Promise<void>
}) {
  return (
    <div className="parts-stack">
      {parts.map((part, idx) => {
        const isLast = idx === parts.length - 1
        if (part.type === 'reasoning') {
          return (
            <details className="reasoning-block" key={idx}>
              <summary>Thinking{isStreaming && isLast ? '…' : ''}</summary>
              <div className="reasoning-text">{part.text}</div>
            </details>
          )
        }
        if (part.type === 'tool') {
          return (
            <ToolCard
              key={part.id}
              part={part}
              onAnswerQuestion={onAnswerQuestion}
            />
          )
        }
        if (part.type === 'finding') {
          return <FindingCard key={part.id} finding={part} />
        }
        return (
          <div key={idx} className={`msg-text ${isStreaming && isLast ? 'is-streaming' : ''}`}>
            <Markdown content={part.text} />
          </div>
        )
      })}
    </div>
  )
}

export function App() {
  const [settings, setSettings] = useState<AgentSettings>(loadSettings)
  const [backendOnline, setBackendOnline] = useState(false)
  const [servers, setServers] = useState<VllmServer[]>([])
  const [models, setModels] = useState<string[]>([])
  const [modelStatus, setModelStatus] = useState<'idle' | 'loading' | 'error'>('idle')
  const [bannerError, setBannerError] = useState('')

  const [activeTab, setActiveTab] = useState<ActiveTabInfo | null>(null)
  const [chats, setChats] = useState<ChatSummary[]>([])
  const [chatId, setChatId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [findings, setFindings] = useState<FindingRecord[]>([])
  const [draft, setDraft] = useState('')
  const [documents, setDocuments] = useState<ReferenceDocument[]>([])
  const [isRunning, setIsRunning] = useState(false)

  const [drawer, setDrawer] = useState<'none' | 'findings' | 'settings' | 'history'>('none')

  const abortRef = useRef<AbortController | null>(null)
  const activeChatIdRef = useRef<string | null>(null)
  const endRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    activeChatIdRef.current = chatId
  }, [chatId])

  // Persist settings (excluding apiKey in memory)
  useEffect(() => {
    const { apiKey: _unused, ...persistable } = settings
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(persistable))
    } catch {
      // ignore quota errors
    }
  }, [settings])

  const refreshActiveTab = useCallback(async () => {
    const tab = await getActiveTabInfo()
    setActiveTab(tab)
  }, [])

  useEffect(connectPanel, [])

  useEffect(() => {
    void refreshActiveTab()
    return subscribeTabChanges(() => {
      void refreshActiveTab()
    })
  }, [refreshActiveTab])

  const loadBackendAndServers = useCallback(async () => {
    try {
      await fetchHealth(settings.backendUrl)
      setBackendOnline(true)
      const [srvList, chatList] = await Promise.all([
        fetchServers(settings.backendUrl),
        fetchChats(settings.backendUrl),
      ])
      setServers(srvList)
      setChats(chatList)
      if (srvList.length > 0 && !srvList.some((s) => s.id === settings.server)) {
        setSettings((prev) => ({ ...prev, server: srvList[0].id }))
      }
      setBannerError('')
    } catch {
      setBackendOnline(false)
    }
  }, [settings.backendUrl, settings.server])

  useEffect(() => {
    void loadBackendAndServers()
  }, [loadBackendAndServers])

  const loadModels = useCallback(async () => {
    if (!backendOnline || !settings.server) return
    setModelStatus('loading')
    try {
      const list = await fetchModels(settings.backendUrl, settings.server, settings.apiKey)
      setModels(list)
      setModelStatus('idle')
      if (list.length > 0 && !list.includes(settings.model)) {
        setSettings((prev) => ({ ...prev, model: list[0] }))
      }
      setBannerError('')
    } catch (err) {
      setModels([])
      setModelStatus('error')
      setBannerError(err instanceof Error ? err.message : 'Failed to load models from vLLM server.')
    }
  }, [backendOnline, settings.backendUrl, settings.server, settings.apiKey, settings.model])

  useEffect(() => {
    void loadModels()
  }, [loadModels])

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages])

  const updateSettings = (patch: Partial<AgentSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }))
  }

  const startNewChat = () => {
    if (isRunning) return
    setChatId(null)
    setMessages([])
    setFindings([])
    setDocuments([])
    setBannerError('')
    setDrawer('none')
  }

  const openChat = async (id: string) => {
    if (isRunning) return
    try {
      const data = await fetchChat(settings.backendUrl, id)
      setChatId(data.chat.id)
      setMessages(data.messages)
      setFindings(data.findings)
      setDocuments(data.documents ?? [])
      setDrawer('none')
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not load session.')
    }
  }

  const removeChat = async (id: string) => {
    try {
      await deleteChat(settings.backendUrl, id)
      setChats((prev) => prev.filter((c) => c.id !== id))
      if (chatId === id) {
        setChatId(null)
        setMessages([])
        setFindings([])
        setDocuments([])
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not delete session.')
    }
  }

  const handleAnswerQuestion = useCallback(
    async (requestId: string, answer: string, cancelled = false) => {
      await answerQuestion(settings.backendUrl, requestId, answer, cancelled)
    },
    [settings.backendUrl],
  )

  const addDocuments = async (files: File[]) => {
    try {
      setDocuments(mergeDocuments(documents, await Promise.all(files.map(readDocument))))
      setBannerError('')
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not read the document.')
    }
  }

  const handleStop = async () => {
    if (activeChatIdRef.current) {
      void stopChat(settings.backendUrl, activeChatIdRef.current).catch(() => {})
    }
    abortRef.current?.abort()
  }

  const sendMessage = async (textOverride?: string) => {
    const content = (textOverride ?? draft).trim()
    if (!content || isRunning) return
    if (!backendOnline) {
      setBannerError(`Python backend is offline at ${settings.backendUrl}. Start it with: .venv/bin/python backend/app.py`)
      return
    }
    if (!settings.model) {
      setBannerError('Select a local vLLM model in Settings first.')
      setDrawer('settings')
      return
    }

    // Lock the current active tab for the duration of this test turn
    const tab = (await getActiveTabInfo()) ?? activeTab
    setActiveTab(tab)
    const targetTabId = tab?.id

    setDraft('')
    setBannerError('')
    setIsRunning(true)

    const userMsg: ChatMessage = {
      id: makeId(),
      role: 'user',
      content,
      parts: [{ type: 'text', text: content }],
    }
    const assistantTempId = makeId()
    const assistantMsg: ChatMessage = {
      id: assistantTempId,
      role: 'assistant',
      content: '',
      parts: [],
      status: 'running',
    }
    setMessages((prev) => [...prev, userMsg, assistantMsg])

    const controller = new AbortController()
    abortRef.current = controller

    try {
      await streamAgentTurn(
        {
          chatId,
          content,
          documents,
          settings,
          page: tab,
          signal: controller.signal,
        },
        (event) => {
          if (event.type === 'start') {
            setChatId(event.chat_id)
            activeChatIdRef.current = event.chat_id
            return
          }

          if (event.type === 'browser_action') {
            // Execute in the locked Chrome tab and POST result back to Python backend
            void executeBrowserAction(targetTabId, event.action, event.params ?? {})
              .then((res) => postBrowserResult(settings.backendUrl, event.request_id, res))
              .catch((err) =>
                postBrowserResult(settings.backendUrl, event.request_id, {
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                }),
              )
              .finally(() => {
                // Keep top tab pill fresh after navigation/clicks
                void refreshActiveTab()
              })
            return
          }

          if (event.type === 'finding') {
            setFindings((prev) => [...prev, event])
          }

          if (event.type === 'error') {
            setBannerError(event.message)
          }

          if (event.type === 'done') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantTempId
                  ? {
                      ...m,
                      id: event.message_id || m.id,
                      status: event.status,
                      notice: event.notice || '',
                      parts: settleParts(m.parts),
                    }
                  : m,
              ),
            )
            return
          }

          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantTempId
                ? {
                    ...m,
                    parts: applyEvent(m.parts, event),
                    content: event.type === 'text' ? m.content + event.text : m.content,
                  }
                : m,
            ),
          )
        },
      )
      // Refresh chat history list
      fetchChats(settings.backendUrl).then(setChats).catch(() => {})
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setBannerError(err instanceof Error ? err.message : 'Stream failed.')
      }
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantTempId
            ? { ...m, status: 'stopped', parts: settleParts(m.parts) }
            : m,
        ),
      )
    } finally {
      void endBrowserRun(targetTabId)
      abortRef.current = null
      setIsRunning(false)
    }
  }

  const failCount = findings.filter((f) => f.status === 'fail').length
  const passCount = findings.filter((f) => f.status === 'pass').length

  return (
    <div className="panel-shell">
      {/* Top Bar */}
      <header className="topbar">
        <div className="brand">
          <span className={`conn-dot ${backendOnline ? 'is-online' : 'is-offline'}`} title={backendOnline ? 'Backend online' : 'Backend offline'} />
          <h1>UI Test Agent</h1>
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className={`tab-btn ${drawer === 'findings' ? 'is-active' : ''}`}
            onClick={() => setDrawer((d) => (d === 'findings' ? 'none' : 'findings'))}
            title="Test Report & Findings"
          >
            Report
            {findings.length > 0 ? (
              <span className={`count-badge ${failCount > 0 ? 'has-fail' : 'has-pass'}`}>
                {failCount > 0 ? `${failCount}✗` : `${passCount}✓`}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            className={`icon-btn ${drawer === 'history' ? 'is-active' : ''}`}
            onClick={() => setDrawer((d) => (d === 'history' ? 'none' : 'history'))}
            title="Test Sessions"
            aria-label="Test sessions"
          >
            ☰
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={startNewChat}
            disabled={isRunning}
            title="New Test Session"
            aria-label="New test session"
          >
            +
          </button>
          <button
            type="button"
            className={`icon-btn ${drawer === 'settings' ? 'is-active' : ''}`}
            onClick={() => setDrawer((d) => (d === 'settings' ? 'none' : 'settings'))}
            title="Settings"
            aria-label="Settings"
          >
            ⚙
          </button>
        </div>
      </header>

      {/* Active Page Bar */}
      <div className={`target-bar ${activeTab?.restricted ? 'is-restricted' : ''}`}>
        <div className="target-info">
          <span className="target-label">Target tab:</span>
          <span className="target-url" title={activeTab?.url || ''}>
            {activeTab?.title || activeTab?.url || 'No active webpage'}
          </span>
        </div>
        <button
          type="button"
          className="link-btn"
          onClick={() => void refreshActiveTab()}
          title="Refresh active tab info"
        >
          ↻
        </button>
      </div>

      {/* Model strip */}
      <div className="model-strip">
        <span className="model-pill" title={settings.model || 'No model selected'}>
          {settings.model || (backendOnline ? 'No model loaded' : 'Backend offline')}
        </span>
        {!backendOnline ? (
          <button type="button" className="link-btn" onClick={() => void loadBackendAndServers()}>
            Retry backend
          </button>
        ) : null}
      </div>

      {/* Error banner */}
      {bannerError ? (
        <div className="error-banner" role="alert">
          <span>{bannerError}</span>
          <button type="button" className="icon-btn" onClick={() => setBannerError('')} aria-label="Dismiss error">
            ✕
          </button>
        </div>
      ) : null}

      {/* Main Content or Drawer */}
      {drawer === 'findings' ? (
        <FindingsDrawer
          findings={findings}
          pageUrl={activeTab?.url || ''}
          onClose={() => setDrawer('none')}
        />
      ) : drawer === 'settings' ? (
        <SettingsDrawer
          settings={settings}
          servers={servers}
          models={models}
          modelStatus={modelStatus}
          backendOnline={backendOnline}
          onChange={updateSettings}
          onRefreshModels={() => {
            void loadBackendAndServers()
            void loadModels()
          }}
          onClose={() => setDrawer('none')}
        />
      ) : drawer === 'history' ? (
        <HistoryDrawer
          chats={chats}
          activeChatId={chatId}
          onSelect={(id) => void openChat(id)}
          onDelete={(id) => void removeChat(id)}
          onNewChat={startNewChat}
          onClose={() => setDrawer('none')}
        />
      ) : (
        <>
          <main className="chat-scroll">
            {messages.length === 0 ? (
              <div className="welcome">
                <h2>What would you like to test?</h2>
                <p>
                  I can inspect the DOM, click buttons, fill forms, check layout &amp; accessibility,
                  read console/network errors, log findings, and ask you if I need credentials or clarification.
                </p>
                <div className="quick-prompts">
                  {QUICK_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="quick-prompt-btn"
                      onClick={() => void sendMessage(prompt)}
                      disabled={isRunning}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="messages-list">
                {messages.map((msg, i) => {
                  const isLast = i === messages.length - 1
                  return (
                    <div key={msg.id} className={`msg msg-${msg.role}`}>
                      <div className="msg-role">{msg.role === 'user' ? 'You' : 'UI Test Agent'}</div>
                      {msg.role === 'user' ? (
                        <div className="msg-bubble">{msg.content}</div>
                      ) : (
                        <>
                          <AssistantMessageBody
                            parts={msg.parts}
                            isStreaming={isRunning && isLast}
                            onAnswerQuestion={handleAnswerQuestion}
                          />
                          {isRunning && isLast && msg.parts.length === 0 ? (
                            <div className="typing-hint">Starting test run…</div>
                          ) : null}
                          {msg.notice ? <div className="msg-notice">{msg.notice}</div> : null}
                        </>
                      )}
                    </div>
                  )
                })}
                <div ref={endRef} />
              </div>
            )}
          </main>

          {/* Composer */}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault()
              void sendMessage()
            }}
          >
            <DocumentBar
              documents={documents}
              disabled={isRunning}
              onAdd={(files) => void addDocuments(files)}
              onRemove={(name) => setDocuments((prev) => prev.filter((d) => d.name !== name))}
            />
            <textarea
              className="composer-input"
              rows={2}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void sendMessage()
                }
              }}
              placeholder="Tell me what to test on this website…"
              disabled={isRunning}
            />
            <div className="composer-footer">
              <span className="composer-hint">Enter to send · Shift+Enter for new line</span>
              {isRunning ? (
                <button type="button" className="btn-danger btn-sm" onClick={() => void handleStop()}>
                  Stop
                </button>
              ) : (
                <button type="submit" className="btn-primary btn-sm" disabled={!draft.trim()}>
                  Run Test
                </button>
              )}
            </div>
          </form>
        </>
      )}
    </div>
  )
}
