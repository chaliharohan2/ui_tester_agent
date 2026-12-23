import type {
  ActiveTabInfo,
  AgentSettings,
  ChatMessage,
  ChatSummary,
  FindingRecord,
  ReferenceDocument,
  StreamEvent,
  VllmServer,
} from '../types'

const base = (url: string) => url.trim().replace(/\/+$/, '') || 'http://127.0.0.1:8788'

async function readError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string }
    if (data.error) return data.error
  } catch {
    // fallback below
  }
  return `Backend answered HTTP ${res.status}`
}

export async function fetchHealth(backendUrl: string): Promise<{ ok: boolean }> {
  const res = await fetch(`${base(backendUrl)}/api/health`)
  if (!res.ok) throw new Error(await readError(res))
  return (await res.json()) as { ok: boolean }
}

export async function fetchServers(backendUrl: string): Promise<VllmServer[]> {
  const res = await fetch(`${base(backendUrl)}/api/servers`)
  if (!res.ok) throw new Error(await readError(res))
  const data = (await res.json()) as { servers: VllmServer[] }
  return data.servers ?? []
}

export async function fetchModels(
  backendUrl: string,
  serverId: string,
  apiKey: string,
): Promise<string[]> {
  const headers: Record<string, string> = {}
  if (apiKey.trim()) headers['X-Api-Key'] = apiKey.trim()
  const res = await fetch(`${base(backendUrl)}/api/servers/${encodeURIComponent(serverId)}/models`, {
    headers,
  })
  if (!res.ok) throw new Error(await readError(res))
  const data = (await res.json()) as { data?: Array<{ id: string }> }
  return (data.data ?? []).map((m) => m.id).filter(Boolean)
}

export async function fetchChats(backendUrl: string): Promise<ChatSummary[]> {
  const res = await fetch(`${base(backendUrl)}/api/chats`)
  if (!res.ok) throw new Error(await readError(res))
  const data = (await res.json()) as { chats: ChatSummary[] }
  return data.chats ?? []
}

export async function fetchChat(
  backendUrl: string,
  chatId: string,
): Promise<{
  chat: ChatSummary
  messages: ChatMessage[]
  findings: FindingRecord[]
  documents?: ReferenceDocument[]
  running: boolean
}> {
  const res = await fetch(`${base(backendUrl)}/api/chats/${encodeURIComponent(chatId)}`)
  if (!res.ok) throw new Error(await readError(res))
  return (await res.json()) as {
    chat: ChatSummary
    messages: ChatMessage[]
    findings: FindingRecord[]
    documents?: ReferenceDocument[]
    running: boolean
  }
}

export async function deleteChat(backendUrl: string, chatId: string): Promise<void> {
  const res = await fetch(`${base(backendUrl)}/api/chats/${encodeURIComponent(chatId)}`, {
    method: 'DELETE',
  })
  if (!res.ok) throw new Error(await readError(res))
}

export async function stopChat(backendUrl: string, chatId: string): Promise<void> {
  await fetch(`${base(backendUrl)}/api/chats/${encodeURIComponent(chatId)}/stop`, {
    method: 'POST',
  })
}

export async function postBrowserResult(
  backendUrl: string,
  requestId: string,
  result: { ok: boolean; data?: unknown; error?: string; fatal?: boolean },
): Promise<void> {
  await fetch(`${base(backendUrl)}/api/browser-result/${encodeURIComponent(requestId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(result),
  })
}

export async function answerQuestion(
  backendUrl: string,
  requestId: string,
  answer: string,
  cancelled = false,
): Promise<void> {
  const res = await fetch(`${base(backendUrl)}/api/questions/${encodeURIComponent(requestId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answer, cancelled }),
  })
  if (!res.ok) throw new Error(await readError(res))
}

export async function streamAgentTurn(
  options: {
    chatId: string | null
    content: string
    documents: ReferenceDocument[]
    settings: AgentSettings
    page: ActiveTabInfo | null
    signal?: AbortSignal
  },
  onEvent: (event: StreamEvent) => void,
): Promise<void> {
  const res = await fetch(`${base(options.settings.backendUrl)}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: options.signal,
    body: JSON.stringify({
      chatId: options.chatId,
      message: { content: options.content },
      documents: options.documents,
      page: options.page ? { url: options.page.url, title: options.page.title } : {},
      settings: {
        server: options.settings.server,
        model: options.settings.model,
        apiKey: options.settings.apiKey,
        systemPrompt: options.settings.systemPrompt,
        temperature: options.settings.temperature,
        maxTokens: options.settings.maxTokens,
        enableThinking: options.settings.enableThinking,
        maxSteps: options.settings.maxSteps,
        safetyMode: options.settings.safetyMode,
        allowedSites: options.settings.allowedSites,
      },
    }),
  })

  if (!res.ok) {
    throw new Error(await readError(res))
  }
  if (!res.body) {
    throw new Error('Backend stream response had no body.')
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''

    for (const raw of lines) {
      const line = raw.trim()
      if (!line.startsWith('data:')) continue
      const jsonStr = line.slice(5).trim()
      if (!jsonStr) continue
      try {
        const event = JSON.parse(jsonStr) as StreamEvent
        onEvent(event)
      } catch {
        // skip malformed SSE chunk
      }
    }
  }
}
