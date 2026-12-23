import { useState } from 'react'
import type { UserQuestionState } from '../../types'

export function QuestionCard({
  question,
  onAnswer,
}: {
  question: UserQuestionState
  onAnswer: (requestId: string, answer: string, cancelled?: boolean) => Promise<void>
}) {
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)

  if (question.state === 'answered') {
    return (
      <div className="question-card is-resolved">
        <div className="question-label">Agent asked</div>
        <p className="question-text">{question.question}</p>
        <div className="question-answer">
          <strong>Your reply:</strong> {question.answer}
        </div>
      </div>
    )
  }

  if (question.state === 'cancelled') {
    return (
      <div className="question-card is-cancelled">
        <div className="question-label">Question skipped</div>
        <p className="question-text">{question.question}</p>
      </div>
    )
  }

  const submit = async (text: string, cancelled = false) => {
    setBusy(true)
    try {
      await onAnswer(question.request_id, text, cancelled)
    } finally {
      setBusy(false)
      setReply('')
    }
  }

  return (
    <div className="question-card is-pending">
      <div className="question-label">Agent needs your input</div>
      <p className="question-text">{question.question}</p>
      {question.context ? <p className="question-context">{question.context}</p> : null}

      {question.options.length > 0 ? (
        <div className="question-options">
          {question.options.map((opt) => (
            <button
              key={opt}
              type="button"
              className="chip-btn"
              disabled={busy}
              onClick={() => void submit(opt)}
            >
              {opt}
            </button>
          ))}
        </div>
      ) : null}

      <form
        className="question-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (reply.trim()) void submit(reply.trim())
        }}
      >
        <textarea
          className="text-input"
          rows={2}
          placeholder="Type your answer… (Shift+Enter for new line)"
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              if (reply.trim() && !busy) void submit(reply.trim())
            }
          }}
          disabled={busy}
          autoFocus
        />
        <div className="question-actions">
          <button type="submit" className="btn-primary btn-sm" disabled={busy || !reply.trim()}>
            Reply
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={busy}
            onClick={() => void submit('', true)}
          >
            Skip
          </button>
        </div>
      </form>
    </div>
  )
}
