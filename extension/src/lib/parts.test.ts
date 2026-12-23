import { describe, expect, it } from 'vitest'
import { applyEvent, settleParts } from './parts'
import type { MessagePart } from '../types'

describe('parts reducer', () => {
  it('reduces streaming text, tool lifecycle, user question, and findings', () => {
    let parts: MessagePart[] = []
    parts = applyEvent(parts, { type: 'text', text: 'Checking ' })
    parts = applyEvent(parts, { type: 'text', text: 'form.' })
    parts = applyEvent(parts, { type: 'tool_start', id: 'c1', name: 'ask_user', args: { question: 'Email?' } })
    parts = applyEvent(parts, {
      type: 'user_question',
      request_id: 'q1',
      tool_call_id: 'c1',
      question: 'Email?',
      options: ['a@b.com'],
    })
    parts = applyEvent(parts, {
      type: 'user_question_resolved',
      request_id: 'q1',
      tool_call_id: 'c1',
      answer: 'a@b.com',
    })
    parts = applyEvent(parts, {
      type: 'tool_end',
      id: 'c1',
      name: 'ask_user',
      ok: true,
      summary: 'answered',
    })
    parts = applyEvent(parts, {
      type: 'finding',
      id: 'f1',
      title: 'Email validation works',
      status: 'pass',
      severity: 'info',
      details: 'Shows error on invalid email',
      repro: '',
      url: 'https://example.com',
    })

    expect(parts).toHaveLength(3)
    expect(parts[0]).toEqual({ type: 'text', text: 'Checking form.' })
    expect(parts[1].type === 'tool' && parts[1].question?.state).toBe('answered')
    expect(parts[2].type === 'finding' && parts[2].status).toBe('pass')
  })

  it('settles interrupted tools and pending questions', () => {
    let parts: MessagePart[] = []
    parts = applyEvent(parts, { type: 'tool_start', id: 'c1', name: 'ask_user', args: {} })
    parts = applyEvent(parts, {
      type: 'user_question',
      request_id: 'q1',
      tool_call_id: 'c1',
      question: 'Continue?',
    })
    const settled = settleParts(parts)
    expect(settled[0].type === 'tool' && settled[0].status).toBe('error')
    expect(settled[0].type === 'tool' && settled[0].question?.state).toBe('cancelled')
  })
})
