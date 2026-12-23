import type { FindingPart, FindingRecord } from '../../types'

const STATUS_LABELS: Record<string, string> = {
  pass: 'PASS',
  fail: 'FAIL',
  warning: 'WARN',
  info: 'INFO',
}

export function FindingCard({ finding }: { finding: FindingPart | FindingRecord }) {
  return (
    <div className={`finding-card status-${finding.status}`}>
      <div className="finding-header">
        <span className={`finding-badge badge-${finding.status}`}>
          {STATUS_LABELS[finding.status] ?? finding.status.toUpperCase()}
        </span>
        {finding.severity && finding.severity !== 'info' ? (
          <span className={`severity-tag sev-${finding.severity}`}>{finding.severity}</span>
        ) : null}
        <strong className="finding-title">{finding.title}</strong>
      </div>
      {finding.details ? <p className="finding-details">{finding.details}</p> : null}
      {finding.repro ? (
        <div className="finding-repro">
          <span>Repro:</span> {finding.repro}
        </div>
      ) : null}
    </div>
  )
}
