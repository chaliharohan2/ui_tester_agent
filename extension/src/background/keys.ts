/** Translates names such as "Enter", "a" or "Control+Shift+K" into DevTools key event fields. */

export interface KeyStroke {
  key: string
  code: string
  vk: number
  /** Character the key inserts, if any. */
  text: string
  /** DevTools bit field: Alt=1, Ctrl=2, Meta=4, Shift=8. */
  modifiers: number
  /** Editing commands Chrome only runs for DevTools input when named explicitly. */
  commands: string[]
}

const NAMED: Record<string, [string, number, string?]> = {
  Enter: ['Enter', 13, '\r'], Tab: ['Tab', 9], Escape: ['Escape', 27], Backspace: ['Backspace', 8], Delete: ['Delete', 46],
  Insert: ['Insert', 45], Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34],
  ArrowLeft: ['ArrowLeft', 37], ArrowUp: ['ArrowUp', 38], ArrowRight: ['ArrowRight', 39], ArrowDown: ['ArrowDown', 40],
  ' ': ['Space', 32, ' '],
}
const ALIASES: Record<string, string> = {
  space: ' ', spacebar: ' ', esc: 'Escape', return: 'Enter', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft',
  right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown',
}
const MODIFIERS: Record<string, number> = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 }
const PUNCTUATION: Record<string, [string, number]> = {
  ';': ['Semicolon', 186], ':': ['Semicolon', 186], '=': ['Equal', 187], '+': ['Equal', 187], ',': ['Comma', 188], '<': ['Comma', 188],
  '-': ['Minus', 189], _: ['Minus', 189], '.': ['Period', 190], '>': ['Period', 190], '/': ['Slash', 191], '?': ['Slash', 191],
  '`': ['Backquote', 192], '~': ['Backquote', 192], '[': ['BracketLeft', 219], '{': ['BracketLeft', 219], '\\': ['Backslash', 220],
  '|': ['Backslash', 220], ']': ['BracketRight', 221], '}': ['BracketRight', 221], "'": ['Quote', 222], '"': ['Quote', 222],
}
const SHIFTED_DIGITS = ')!@#$%^&*('
const EDIT_COMMANDS: Record<string, string> = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' }

export function charStroke(ch: string): KeyStroke {
  if (ch === '\n' || ch === '\r') return parseKey('Enter')
  if (ch === '\t') return parseKey('Tab')
  const base = { key: ch, text: ch, modifiers: 0, commands: [] }
  if (/^[a-z]$/i.test(ch)) return { ...base, code: `Key${ch.toUpperCase()}`, vk: ch.toUpperCase().charCodeAt(0) }
  if (/^\d$/.test(ch)) return { ...base, code: `Digit${ch}`, vk: ch.charCodeAt(0) }
  if (ch === ' ') return { ...base, code: 'Space', vk: 32 }
  const digit = SHIFTED_DIGITS.indexOf(ch)
  if (digit >= 0) return { ...base, code: `Digit${digit}`, vk: 48 + digit }
  const punct = PUNCTUATION[ch]
  return { ...base, code: punct?.[0] ?? '', vk: punct?.[1] ?? 0 }
}

export function parseKey(raw: string): KeyStroke {
  const parts = raw === '+' ? ['+'] : raw.endsWith('++') ? [...raw.slice(0, -2).split('+'), '+'] : raw.split('+')
  let modifiers = 0
  for (const mod of parts.slice(0, -1)) {
    const bit = MODIFIERS[mod.trim().toLowerCase()]
    if (!bit) throw new Error(`Unknown modifier "${mod}" in "${raw}". Use Control, Shift, Alt or Meta.`)
    modifiers |= bit
  }
  const last = parts[parts.length - 1]
  const name = last.length > 1 ? last.trim() : last
  const canonical = ALIASES[name.toLowerCase()] ?? Object.keys(NAMED).find((k) => k.toLowerCase() === name.toLowerCase()) ?? name
  let stroke: KeyStroke
  if (NAMED[canonical]) {
    const [code, vk, text = ''] = NAMED[canonical]
    stroke = { key: canonical, code, vk, text, modifiers, commands: [] }
  } else if (/^F([1-9]|1[0-2])$/i.test(canonical)) {
    const n = Number(canonical.slice(1))
    stroke = { key: `F${n}`, code: `F${n}`, vk: 111 + n, text: '', modifiers, commands: [] }
  } else if (Array.from(canonical).length === 1) {
    stroke = { ...charStroke(canonical), modifiers }
    if (modifiers & 8 && /^[a-z]$/.test(canonical)) stroke = { ...stroke, key: canonical.toUpperCase(), text: canonical.toUpperCase() }
  } else {
    throw new Error(`Unknown key "${raw}". Examples: Enter, Escape, Tab, ArrowDown, a, Control+a. To enter text use type_text.`)
  }
  if (modifiers & (1 | 2 | 4)) {
    stroke.text = ''
    const command = modifiers & (2 | 4) ? EDIT_COMMANDS[stroke.key.toLowerCase()] : undefined
    if (command) stroke.commands = [command]
  }
  return stroke
}
