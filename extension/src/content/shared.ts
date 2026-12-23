/** Small pure helpers used by the content script (kept separate so they can be unit tested). */

/** What the backend's safety policy sees about an element before an action is allowed. */
export interface TargetInfo {
  local: number
  label: string
  tag: string
  type: string
  role: string
  hints: string
  icon: string
  href: string
  isPassword: boolean
  isTextEntry: boolean
  isSubmit: boolean
  /** The element is about to receive Enter rather than a click. */
  viaEnter: boolean
  formKind: '' | 'login' | 'search' | 'other'
  popupTitle: string
  popupText: string
  rowText: string
  url: string
}

export function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Name of the icon drawn by an unlabeled control, e.g. "trash" from Font Awesome / Material markup. */
export function iconHint(el: Element): string {
  for (const node of [el, ...Array.from(el.querySelectorAll('i, svg, span, use, mat-icon, fa-icon')).slice(0, 6)]) {
    const data = node.getAttribute('data-icon') || node.getAttribute('data-lucide') || node.getAttribute('icon')
    if (data && /^[\w-]{2,30}$/.test(data)) return data
    const cls = node.getAttribute('class') || ''
    const m = cls.match(/(?:^|\s)(?:fa|bi|pi|ti|icon|glyphicon|mdi|lucide|i-[A-Za-z]+)-(?!(?:fw|lg|sm|xs|\dx|spin|solid|regular|icon)\b)([A-Za-z][\w-]{1,28})/)
    if (m) return m[1]
    const href = node.getAttribute('href') || node.getAttribute('xlink:href')
    if (node.tagName.toLowerCase() === 'use' && href?.includes('#')) return href.split('#')[1].slice(0, 30)
  }
  return ''
}

const VALUE_FORMATS: Record<string, [RegExp, string]> = {
  date: [/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD, e.g. 2027-01-21'],
  time: [/^\d{2}:\d{2}(:\d{2})?$/, 'HH:MM (24-hour), e.g. 14:30'],
  month: [/^\d{4}-\d{2}$/, 'YYYY-MM, e.g. 2027-01'],
  week: [/^\d{4}-W\d{2}$/, 'YYYY-Www, e.g. 2027-W03'],
  'datetime-local': [/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, 'YYYY-MM-DDTHH:MM, e.g. 2027-01-21T14:30'],
  color: [/^#[0-9a-f]{6}$/i, '#rrggbb'],
  range: [/^-?\d+(\.\d+)?$/, 'a number'],
}

/** Returns an explanation when `text` can never be a value of this input type, otherwise ''. */
export function typedValueProblem(type: string, text: string): string {
  const rule = VALUE_FORMATS[type]
  if (!rule || text === '' || rule[0].test(text)) return ''
  return `Nothing entered: a type="${type}" field needs ${rule[1]}. Got "${text}". (Browsers show it to users in their own local format.)`
}
