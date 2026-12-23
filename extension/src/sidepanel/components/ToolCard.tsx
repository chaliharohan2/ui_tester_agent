import type { ToolPart } from '../../types'
import { QuestionCard } from './QuestionCard'

const TOOL_LABELS: Record<string, string> = {
  get_page_snapshot: 'Inspect page',
  find_elements: 'Find elements',
  click_element: 'Click',
  type_text: 'Type text',
  select_option: 'Select option',
  press_key: 'Press key',
  hover_element: 'Hover',
  drag_element: 'Drag',
  upload_file: 'Attach file',
  handle_dialog: 'Answer dialog',
  switch_tab: 'Switch tab',
  scroll_page: 'Scroll',
  navigate: 'Navigate',
  browser_nav: 'Browser nav',
  wait_for: 'Wait for',
  inspect_element: 'Inspect CSS/DOM',
  check_layout_and_a11y: 'Layout & A11y audit',
  get_console_and_network_errors: 'Console & Network',
  take_screenshot: 'Screenshot',
  log_finding: 'Log test point',
  ask_user: 'Ask user',
}

function argHeadline(part: ToolPart): string {
  const args = part.args
  for (const key of ['title', 'question', 'url', 'text', 'selector', 'action', 'key', 'direction', 'label']) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      return val.replace(/\s+/g, ' ').trim().slice(0, 65)
    }
  }
  if (typeof args.index === 'number') return `element [${args.index}]`
  return ''
}

export function ToolCard({
  part,
  onAnswerQuestion,
}: {
  part: ToolPart
  onAnswerQuestion: (requestId: string, answer: string, cancelled?: boolean) => Promise<void>
}) {
  const label = TOOL_LABELS[part.name] ?? part.name
  const sub = part.summary || argHeadline(part)

  return (
    <div className={`tool-card is-${part.status}`}>
      <details open={Boolean(part.question && part.question.state === 'pending')}>
        <summary className="tool-summary">
          <span className={`tool-dot dot-${part.status}`} aria-hidden="true" />
          <span className="tool-name">{label}</span>
          {sub ? <span className="tool-sub">{sub}</span> : null}
          {part.duration_ms !== undefined ? (
            <span className="tool-time">{part.duration_ms}ms</span>
          ) : null}
        </summary>

        <div className="tool-body">
          {Object.keys(part.args).length > 0 ? (
            <div className="tool-section">
              <div className="tool-section-label">Args</div>
              <pre className="tool-pre">{JSON.stringify(part.args, null, 2)}</pre>
            </div>
          ) : null}

          {part.output ? (
            <div className="tool-section">
              <div className="tool-section-label">Result</div>
              <pre className="tool-pre">{part.output}</pre>
            </div>
          ) : null}
        </div>
      </details>

      {part.screenshot ? (
        <div className="tool-screenshot">
          <img src={part.screenshot} alt={part.summary || 'Captured tab screenshot'} />
        </div>
      ) : null}

      {part.question ? (
        <QuestionCard question={part.question} onAnswer={onAnswerQuestion} />
      ) : null}
    </div>
  )
}
