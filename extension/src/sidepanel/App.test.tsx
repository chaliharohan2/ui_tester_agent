import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FindingsDrawer } from './components/FindingsDrawer'
import { QuestionCard } from './components/QuestionCard'

describe('QuestionCard', () => {
  it('lets user click a quick-reply option', async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined)
    render(
      <QuestionCard
        question={{
          request_id: 'q_123',
          question: 'Which test user should I log in as?',
          options: ['Admin', 'Standard User'],
          context: 'Login screen detected',
          state: 'pending',
          answer: '',
        }}
        onAnswer={onAnswer}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Admin' }))
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('q_123', 'Admin', false))
  })

  it('lets user type and submit a custom reply', async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined)
    render(
      <QuestionCard
        question={{
          request_id: 'q_456',
          question: 'What coupon code should I test?',
          options: [],
          context: '',
          state: 'pending',
          answer: '',
        }}
        onAnswer={onAnswer}
      />,
    )

    fireEvent.change(screen.getByPlaceholderText(/Type your answer/i), {
      target: { value: 'SAVE20' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }))
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('q_456', 'SAVE20', false))
  })

  it('does not submit on Shift+Enter and submits on Enter', async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined)
    render(
      <QuestionCard
        question={{
          request_id: 'q_789',
          question: 'Enter credentials',
          options: [],
          context: '',
          state: 'pending',
          answer: '',
        }}
        onAnswer={onAnswer}
      />,
    )

    const textarea = screen.getByPlaceholderText(/Type your answer/i)
    fireEvent.change(textarea, { target: { value: 'user@example.com' } })
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
    expect(onAnswer).not.toHaveBeenCalled()

    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('q_789', 'user@example.com', false))
  })
})

describe('FindingsDrawer', () => {
  it('filters findings by status', () => {
    render(
      <FindingsDrawer
        pageUrl="https://example.com"
        onClose={() => {}}
        findings={[
          {
            id: 'f1',
            title: 'Login succeeded',
            status: 'pass',
            severity: 'info',
            details: '',
            repro: '',
            url: '',
          },
          {
            id: 'f2',
            title: 'Broken hero image',
            status: 'fail',
            severity: 'major',
            details: 'naturalWidth=0',
            repro: '',
            url: '',
          },
        ]}
      />,
    )

    expect(screen.getByText('Login succeeded')).toBeInTheDocument()
    expect(screen.getByText('Broken hero image')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Fail \(1\)/i }))
    expect(screen.queryByText('Login succeeded')).not.toBeInTheDocument()
    expect(screen.getByText('Broken hero image')).toBeInTheDocument()
  })
})
