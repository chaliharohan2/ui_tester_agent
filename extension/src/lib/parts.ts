import type { MessagePart, StreamEvent, ToolPart } from '../types'

const MAX_PROGRESS = 60

function findToolIndex(parts: MessagePart[], callId: string): number {
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]
    if (p.type === 'tool' && p.id === callId) return i
  }
  return -1
}

export function applyEvent(parts: MessagePart[], event: StreamEvent): MessagePart[] {
  const next = [...parts]

  if (event.type === 'text' || event.type === 'reasoning') {
    const last = next[next.length - 1]
    if (last && last.type === event.type) {
      next[next.length - 1] = { ...last, text: last.text + event.text }
    } else {
      next.push({ type: event.type, text: event.text })
    }
    return next
  }

  if (event.type === 'tool_start') {
    next.push({
      type: 'tool',
      id: event.id,
      name: event.name,
      args: event.args ?? {},
      status: 'running',
      summary: '',
      output: '',
      progress: [],
      screenshot: null,
    })
    return next
  }

  if (event.type === 'tool_args') {
    const idx = findToolIndex(next, event.id)
    if (idx >= 0) next[idx] = { ...(next[idx] as ToolPart), args: event.args }
    return next
  }

  if (event.type === 'tool_progress') {
    const idx = findToolIndex(next, event.id)
    if (idx >= 0) {
      const tool = next[idx] as ToolPart
      next[idx] = { ...tool, progress: [...tool.progress, event.message].slice(-MAX_PROGRESS) }
    }
    return next
  }

  if (event.type === 'tool_end') {
    const idx = findToolIndex(next, event.id)
    if (idx >= 0) {
      const tool = next[idx] as ToolPart
      next[idx] = {
        ...tool,
        status: event.ok ? 'done' : 'error',
        summary: event.summary ?? '',
        output: event.output ?? '',
        screenshot: event.screenshot ?? tool.screenshot,
        duration_ms: event.duration_ms ?? tool.duration_ms,
      }
    }
    return next
  }

  if (event.type === 'finding') {
    next.push({
      type: 'finding',
      id: event.id,
      title: event.title,
      status: event.status,
      severity: event.severity,
      details: event.details,
      repro: event.repro,
      url: event.url,
    })
    return next
  }

  if (event.type === 'user_question') {
    const idx = findToolIndex(next, event.tool_call_id ?? '')
    if (idx >= 0) {
      const tool = next[idx] as ToolPart
      next[idx] = {
        ...tool,
        question: {
          request_id: event.request_id,
          question: event.question,
          options: event.options ?? [],
          context: event.context ?? '',
          state: 'pending',
          answer: '',
        },
      }
    }
    return next
  }

  if (event.type === 'user_question_resolved') {
    const idx = findToolIndex(next, event.tool_call_id ?? '')
    if (idx >= 0) {
      const tool = next[idx] as ToolPart
      if (tool.question && tool.question.request_id === event.request_id) {
        next[idx] = {
          ...tool,
          question: {
            ...tool.question,
            state: event.cancelled ? 'cancelled' : 'answered',
            answer: event.answer,
          },
        }
      }
    }
    return next
  }

  return next
}

export function settleParts(parts: MessagePart[]): MessagePart[] {
  return parts.map((part) => {
    if (part.type !== 'tool') return part
    const updated: ToolPart = { ...part }
    if (updated.status === 'running') {
      updated.status = 'error'
      updated.summary = updated.summary || 'stopped'
    }
    if (updated.question && updated.question.state === 'pending') {
      updated.question = { ...updated.question, state: 'cancelled' }
    }
    return updated
  })
}
