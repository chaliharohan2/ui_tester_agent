import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DocumentBar } from '../sidepanel/components/DocumentBar'
import { MAX_DOCUMENT_CHARS, decodeText, mergeDocuments, readDocument } from './documents'

const file = (name: string, bytes: number[] | string) => {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : new Uint8Array(bytes)
  return { name, arrayBuffer: async () => data.buffer } as unknown as File
}

describe('reference documents', () => {
  it('reads UTF-8, UTF-16 and old Windows text', () => {
    expect(decodeText(new TextEncoder().encode('Größe ₹5'))).toBe('Größe ₹5')
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x48, 0, 0x69, 0]))).toBe('Hi')
    expect(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toBe('café')
  })

  it('rejects other file types, binary data and empty files', async () => {
    await expect(readDocument(file('spec.md', '# Spec\n'))).resolves.toEqual({ name: 'spec.md', content: '# Spec' })
    await expect(readDocument(file('spec.pdf', 'x'))).rejects.toThrow(/not a \.md or \.txt/)
    await expect(readDocument(file('spec.txt', [0x50, 0, 1]))).rejects.toThrow(/not a text file/)
    await expect(readDocument(file('spec.txt', '  \n'))).rejects.toThrow(/empty/)
  })

  it('replaces a document of the same name and enforces the limit', () => {
    const a = { name: 'a.md', content: 'old' }
    expect(mergeDocuments([a], [{ name: 'a.md', content: 'new' }])).toEqual([{ name: 'a.md', content: 'new' }])
    expect(() => mergeDocuments([a], [{ name: 'b.md', content: 'x'.repeat(MAX_DOCUMENT_CHARS) }])).toThrow(/too long/)
  })

  it('lists documents and removes them', () => {
    const onRemove = vi.fn()
    render(<DocumentBar documents={[{ name: 'a.md', content: 'A' }]} disabled={false} onAdd={() => {}} onRemove={onRemove} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.md' }))
    expect(onRemove).toHaveBeenCalledWith('a.md')
  })
})
