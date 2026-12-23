export interface VllmServer {
  id: string
  label: string
}

export interface AgentSettings {
  backendUrl: string
  server: string
  model: string
  apiKey: string
  systemPrompt: string
  temperature: number
  maxTokens: number
  enableThinking: boolean
  maxSteps: number
  /** What happens before a delete / pay / send / submit action. */
  safetyMode: 'ask' | 'readonly' | 'allow'
  /** Comma-separated hosts the agent may act on besides the site the run starts on. */
  allowedSites: string
}

/** A text file the user attached to explain the system under test. */
export interface ReferenceDocument {
  name: string
  content: string
}

export interface ActiveTabInfo {
  id?: number
  url: string
  title: string
  restricted?: boolean
}

export interface UserQuestionState {
  request_id: string
  question: string
  options: string[]
  context: string
  state: 'pending' | 'answered' | 'cancelled'
  answer: string
}

export interface TextPart {
  type: 'text'
  text: string
}

export interface ReasoningPart {
  type: 'reasoning'
  text: string
}

export interface ToolPart {
  type: 'tool'
  id: string
  name: string
  args: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  summary: string
  output: string
  progress: string[]
  screenshot?: string | null
  duration_ms?: number
  question?: UserQuestionState
}

export interface FindingPart {
  type: 'finding'
  id: string
  title: string
  status: 'pass' | 'fail' | 'warning' | 'info'
  severity: 'critical' | 'major' | 'minor' | 'info'
  details: string
  repro: string
  url: string
}

export type MessagePart = TextPart | ReasoningPart | ToolPart | FindingPart

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  parts: MessagePart[]
  status?: string
  notice?: string
}

export interface ChatSummary {
  id: string
  title: string
  page_url: string
  page_title: string
  created_at: number
  updated_at: number
}

export interface FindingRecord {
  id: string
  chat_id?: string
  message_id?: string
  title: string
  status: 'pass' | 'fail' | 'warning' | 'info'
  severity: 'critical' | 'major' | 'minor' | 'info'
  details: string
  repro: string
  url: string
  created_at?: number
}

export type StreamEvent =
  | { type: 'start'; chat_id: string; title: string; message_id: string }
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_start'; id: string; name: string; args?: Record<string, unknown> }
  | { type: 'tool_args'; id: string; args: Record<string, unknown> }
  | { type: 'tool_progress'; id: string; message: string }
  | {
      type: 'tool_end'
      id: string
      name: string
      ok: boolean
      summary?: string
      output?: string
      screenshot?: string
      duration_ms?: number
    }
  | {
      type: 'browser_action'
      request_id: string
      tool_call_id?: string
      action: string
      params?: Record<string, unknown>
    }
  | {
      type: 'finding'
      id: string
      title: string
      status: 'pass' | 'fail' | 'warning' | 'info'
      severity: 'critical' | 'major' | 'minor' | 'info'
      details: string
      repro: string
      url: string
    }
  | {
      type: 'user_question'
      request_id: string
      tool_call_id?: string
      question: string
      options?: string[]
      context?: string
    }
  | {
      type: 'user_question_resolved'
      request_id: string
      tool_call_id?: string
      answer: string
      cancelled?: boolean
    }
  | { type: 'error'; message: string }
  | {
      type: 'done'
      message_id: string
      status: string
      notice?: string
      usage?: { prompt_tokens: number; completion_tokens: number; steps: number; tool_calls: number }
    }
