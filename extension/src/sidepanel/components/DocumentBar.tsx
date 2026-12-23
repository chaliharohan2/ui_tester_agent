import { useRef } from 'react'
import { DOCUMENT_ACCEPT } from '../../lib/documents'
import type { ReferenceDocument } from '../../types'

export function DocumentBar({
  documents,
  disabled,
  onAdd,
  onRemove,
}: {
  documents: ReferenceDocument[]
  disabled: boolean
  onAdd: (files: File[]) => void
  onRemove: (name: string) => void
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  return (
    <div className="document-bar">
      {documents.map((d) => (
        <span className="document-chip" key={d.name} title={`${d.name} (${d.content.length.toLocaleString('en-US')} characters)`}>
          <span className="document-name">{d.name}</span>
          <button type="button" onClick={() => onRemove(d.name)} disabled={disabled} aria-label={`Remove ${d.name}`}>
            ✕
          </button>
        </span>
      ))}
      <button
        type="button"
        className="link-btn"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        title="Optional .md or .txt file explaining the system under test. Used for this whole session."
      >
        + Attach document
      </button>
      <input
        ref={inputRef}
        type="file"
        hidden
        multiple
        accept={DOCUMENT_ACCEPT}
        aria-label="Attach document"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = '' // so the same file can be picked again after an edit
          if (files.length) onAdd(files)
        }}
      />
    </div>
  )
}
