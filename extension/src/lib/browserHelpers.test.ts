import { describe, expect, it } from 'vitest'
import { parseKey } from '../background/keys'
import { errorInBody } from '../background/session'
import { iconHint, typedValueProblem } from '../content/shared'

describe('parseKey', () => {
  it('describes named keys, characters and combinations', () => {
    expect(parseKey('enter')).toMatchObject({ key: 'Enter', vk: 13, text: '\r' })
    expect(parseKey('x')).toMatchObject({ key: 'x', code: 'KeyX', vk: 88, text: 'x' })
    expect(parseKey('Control+a')).toMatchObject({ key: 'a', modifiers: 2, text: '', commands: ['selectAll'] })
    expect(parseKey('Shift+Tab')).toMatchObject({ key: 'Tab', modifiers: 8 })
    expect(parseKey('Control++')).toMatchObject({ key: '+', modifiers: 2 })
    expect(parseKey(' ')).toMatchObject({ code: 'Space', text: ' ' })
  })
  it('rejects words that are not keys', () => {
    expect(() => parseKey('hello')).toThrow(/type_text/)
    expect(() => parseKey('Foo+a')).toThrow(/modifier/)
  })
})

describe('errorInBody', () => {
  it('spots failures hidden behind a 200', () => {
    expect(errorInBody('{"status":"error","message":"fail"}')).toBe('fail')
    expect(errorInBody('{"success":false,"msg":"No access"}')).toBe('No access')
  })
  it('ignores normal responses', () => {
    for (const ok of ['{"status":"ok","error":null}', '{"status":200,"data":[]}', '{"error":""}', '{"errors":[]}', '[1]', 'x']) expect(errorInBody(ok)).toBe('')
  })
})

describe('content helpers', () => {
  it('explains date formats', () => {
    expect(typedValueProblem('date', '20/01/2027')).toMatch(/YYYY-MM-DD/)
    expect(typedValueProblem('date', '2027-01-20')).toBe('')
    expect(typedValueProblem('text', 'anything')).toBe('')
  })
  it('names icons', () => {
    document.body.innerHTML = '<button><i class="fa fa-lg fa-trash"></i></button><button><svg data-icon="gear"></svg></button><button></button>'
    expect(Array.from(document.querySelectorAll('button')).map(iconHint)).toEqual(['trash', 'gear', ''])
  })
})
