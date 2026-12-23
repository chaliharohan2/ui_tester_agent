import type { ReferenceDocument } from '../types'

/** Keep in step with MAX_DOCUMENT_CHARS in backend/app.py. */
export const MAX_DOCUMENT_CHARS = 100_000
export const DOCUMENT_ACCEPT = '.md,.markdown,.txt'

const ALLOWED_NAME = /\.(md|markdown|txt)$/i

export function decodeText(bytes: Uint8Array): string {
  // Windows editors may save as UTF-16 (with a byte order mark) or in the old Windows encoding.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

export async function readDocument(file: File): Promise<ReferenceDocument> {
  if (!ALLOWED_NAME.test(file.name)) {
    throw new Error(`"${file.name}" is not a .md or .txt file. Save it as text or Markdown first.`)
  }
  const content = decodeText(new Uint8Array(await file.arrayBuffer())).trim()
  if (content.includes('\0')) throw new Error(`"${file.name}" is not a text file.`)
  if (!content) throw new Error(`"${file.name}" is empty.`)
  return { name: file.name, content }
}

/** Adds documents, replacing any with the same name. Throws if the result is too long for the model. */
export function mergeDocuments(current: ReferenceDocument[], added: ReferenceDocument[]): ReferenceDocument[] {
  const byName = new Map([...current, ...added].map((d) => [d.name, d]))
  const merged = [...byName.values()]
  const total = merged.reduce((sum, d) => sum + d.content.length, 0)
  if (total > MAX_DOCUMENT_CHARS) {
    throw new Error(
      `The documents are too long together: ${total.toLocaleString('en-US')} characters, ` +
        `the limit is ${MAX_DOCUMENT_CHARS.toLocaleString('en-US')}. Attach only the parts needed for this test.`,
    )
  }
  return merged
}
