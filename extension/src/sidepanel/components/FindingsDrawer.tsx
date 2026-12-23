import { useState } from 'react'
import type { FindingRecord } from '../../types'
import { FindingCard } from './FindingCard'

export function FindingsDrawer({
  findings,
  pageUrl,
  onClose,
}: {
  findings: FindingRecord[]
  pageUrl: string
  onClose: () => void
}) {
  const [filter, setFilter] = useState<'all' | 'pass' | 'fail' | 'warning' | 'info'>('all')
  const [copied, setCopied] = useState(false)

  const counts = {
    pass: findings.filter((f) => f.status === 'pass').length,
    fail: findings.filter((f) => f.status === 'fail').length,
    warning: findings.filter((f) => f.status === 'warning').length,
    info: findings.filter((f) => f.status === 'info').length,
  }

  const shown = filter === 'all' ? findings : findings.filter((f) => f.status === filter)

  const copyMarkdown = async () => {
    const lines = [
      `# UI Test Report`,
      pageUrl ? `**Page:** ${pageUrl}` : '',
      `**Summary:** ${counts.pass} passed · ${counts.fail} failed · ${counts.warning} warnings · ${counts.info} info`,
      '',
      ...findings.map(
        (f, i) =>
          `${i + 1}. **[${f.status.toUpperCase()}${f.severity !== 'info' ? ` / ${f.severity}` : ''}] ${f.title}**` +
          (f.details ? `\n   - Details: ${f.details}` : '') +
          (f.repro ? `\n   - Repro: ${f.repro}` : '') +
          (f.url ? `\n   - URL: ${f.url}` : ''),
      ),
    ].filter(Boolean)
    await navigator.clipboard.writeText(lines.join('\n'))
    setCopied(true)
    setTimeout(() => setCopied(false), 1800)
  }

  return (
    <div className="drawer">
      <div className="drawer-header">
        <h2>Test Report ({findings.length})</h2>
        <div className="drawer-actions">
          {findings.length > 0 ? (
            <button type="button" className="btn-ghost btn-sm" onClick={() => void copyMarkdown()}>
              {copied ? 'Copied!' : 'Copy MD'}
            </button>
          ) : null}
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close report">
            ✕
          </button>
        </div>
      </div>

      <div className="findings-summary-bar">
        <button
          type="button"
          className={`filter-pill ${filter === 'all' ? 'is-active' : ''}`}
          onClick={() => setFilter('all')}
        >
          All ({findings.length})
        </button>
        <button
          type="button"
          className={`filter-pill pill-pass ${filter === 'pass' ? 'is-active' : ''}`}
          onClick={() => setFilter('pass')}
        >
          Pass ({counts.pass})
        </button>
        <button
          type="button"
          className={`filter-pill pill-fail ${filter === 'fail' ? 'is-active' : ''}`}
          onClick={() => setFilter('fail')}
        >
          Fail ({counts.fail})
        </button>
        <button
          type="button"
          className={`filter-pill pill-warning ${filter === 'warning' ? 'is-active' : ''}`}
          onClick={() => setFilter('warning')}
        >
          Warn ({counts.warning})
        </button>
      </div>

      <div className="drawer-scroll">
        {shown.length === 0 ? (
          <div className="empty-hint">
            No test points logged yet. Ask the agent to test something on this page and findings will appear here.
          </div>
        ) : (
          <div className="findings-list">
            {shown.map((f) => (
              <FindingCard key={f.id} finding={f} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
