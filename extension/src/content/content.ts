/**
 * Content script injected into every frame of the tested tab (isolated world).
 *
 * It only *reads* the page: finding elements, describing them, hit-testing where a real mouse would
 * land, and reporting what changed. Mouse and keyboard input is sent by the background worker through
 * the Chrome debugger, so the page receives genuine (trusted) events. The few actions performed here
 * (native <select>, date/colour/range values, file inputs, scrolling) have no reliable input equivalent.
 */
import { iconHint, typedValueProblem, normalize, type TargetInfo } from './shared'

interface IndexedElementInfo {
  local: number
  tag: string
  role: string
  type: string
  name: string
  placeholder: string
  value: string
  href: string
  flags: string[]
  testId: string
  selector: string
  icon: string
  media: string
  zone: 'popup' | 'view' | 'page'
}

interface ActionMessage {
  type: 'UI_TEST_AGENT_ACTION'
  action: string
  params: Record<string, unknown>
}

interface MonitorLogs {
  console: Array<{ level: string; message: string; ts: number }>
  network: Array<{ method: string; url: string; status: number | string; error: string; ts: number }>
}

declare global {
  interface Window {
    __UI_TEST_AGENT_CONTENT_V2__?: boolean
  }
}

type TextInput = HTMLInputElement | HTMLTextAreaElement

(() => {
  if (window.__UI_TEST_AGENT_CONTENT_V2__) return
  window.__UI_TEST_AGENT_CONTENT_V2__ = true

  // Indices are stable for the lifetime of an element, so an index never silently points at another one.
  const pageToken = Math.random().toString(36).slice(2, 10)
  const localIds = new WeakMap<Element, number>()
  const byLocal = new Map<number, WeakRef<Element>>()
  let nextLocal = 1

  function localId(el: Element): number {
    let id = localIds.get(el)
    if (id === undefined) {
      id = nextLocal++
      localIds.set(el, id)
      byLocal.set(id, new WeakRef(el))
    }
    return id
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  const NON_CLICKABLE_CONTAINERS = new Set([
    'html', 'body', 'main', 'nav', 'ul', 'ol', 'header', 'footer', 'section', 'aside', 'form', 'table',
    'thead', 'tbody', 'tfoot', 'tr', 'script', 'style', 'svg', 'path',
  ])
  const SKIP_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'svg', 'template'])
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'option', 'menuitem',
    'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'slider', 'searchbox', 'spinbutton', 'gridcell',
  ])
  /** Inputs whose value is picked in a browser widget rather than typed. */
  const VALUE_ONLY_TYPES = new Set(['date', 'time', 'month', 'week', 'datetime-local', 'color', 'range'])
  const EDITOR_SELECTOR = '.CodeMirror, .cm-editor, .monaco-editor, .ace_editor'
  const POPUP_SELECTOR = [
    'dialog[open]', '[role="dialog"]', '[role="alertdialog"]', '[aria-modal="true"]', '.modal.show', '.offcanvas.show',
    '.dropdown-menu.show', '.popover', '.cdk-overlay-pane', '[role="listbox"]', '[role="menu"]', '.ui-dialog',
    '.ui-datepicker', '.swal2-popup', '.p-dialog', '.p-dropdown-panel', '.ant-modal', '.ant-select-dropdown',
    '.ant-picker-dropdown', '.MuiPopover-root', '.MuiDialog-root', '.ng-dropdown-panel', '.select2-dropdown',
    '.flatpickr-calendar.open', '.bs-datepicker-container', 'bs-dropdown-container',
  ].join(',')
  const ALWAYS_POPUP = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], .modal.show'

  // ------------------------------------------------------------------ Highlight overlay

  let overlayBox: HTMLDivElement | null = null
  let overlayTimer: number | null = null

  function flashHighlight(el: Element, label: string) {
    try {
      const rect = el.getBoundingClientRect()
      if (!overlayBox || !overlayBox.isConnected) {
        overlayBox = document.createElement('div')
        overlayBox.setAttribute('data-ui-test-agent-overlay', 'true')
        overlayBox.style.cssText =
          'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #4f46e5;' +
          'background:rgba(79,70,229,.12);border-radius:4px;box-shadow:0 0 0 3px rgba(79,70,229,.25);' +
          'transition:opacity .25s ease'
        const badge = document.createElement('div')
        badge.style.cssText =
          'position:absolute;top:-22px;left:0;background:#4f46e5;color:#fff;font:600 11px/1.2 system-ui,sans-serif;' +
          'padding:3px 6px;border-radius:4px;white-space:nowrap;max-width:240px;overflow:hidden;text-overflow:ellipsis'
        overlayBox.appendChild(badge)
        document.documentElement.appendChild(overlayBox)
      }
      ;(overlayBox.firstElementChild as HTMLDivElement).textContent = `AI: ${label}`
      overlayBox.style.left = `${Math.max(0, rect.left - 2)}px`
      overlayBox.style.top = `${Math.max(0, rect.top - 2)}px`
      overlayBox.style.width = `${Math.max(8, rect.width + 4)}px`
      overlayBox.style.height = `${Math.max(8, rect.height + 4)}px`
      overlayBox.style.opacity = '1'
      if (overlayTimer) window.clearTimeout(overlayTimer)
      overlayTimer = window.setTimeout(() => {
        if (overlayBox) overlayBox.style.opacity = '0'
      }, 1400)
    } catch {
      // ignore overlay errors on restricted DOMs
    }
  }

  const isOverlay = (el: Element) => Boolean(el.closest('[data-ui-test-agent-overlay="true"]'))

  // ------------------------------------------------------------------ DOM traversal (incl. shadow DOM)

  function shadowOf(el: Element): ShadowRoot | null {
    if (el.shadowRoot) return el.shadowRoot
    if (el instanceof HTMLElement && el.tagName.includes('-')) {
      try {
        return chrome.dom?.openOrClosedShadowRoot?.(el) ?? null
      } catch {
        return null
      }
    }
    return null
  }

  /** Every element in document order, descending into shadow roots right after their host. */
  function allElements(root: ParentNode = document): Element[] {
    const out: Element[] = []
    const visit = (node: ParentNode) => {
      for (const el of node.querySelectorAll('*')) {
        out.push(el)
        const shadow = shadowOf(el)
        if (shadow) visit(shadow)
      }
    }
    visit(root)
    return out
  }

  function queryAllDeep(selector: string): Element[] {
    const out = Array.from(document.querySelectorAll(selector))
    for (const el of allElements()) {
      const shadow = shadowOf(el)
      if (shadow) out.push(...shadow.querySelectorAll(selector))
    }
    return out
  }

  function parentsOf(node: Node): Node[] {
    const out: Node[] = []
    if (node instanceof Element && node.assignedSlot) out.push(node.assignedSlot)
    if (node.parentNode) out.push(node.parentNode)
    if (node instanceof ShadowRoot) out.push(node.host)
    return out
  }

  /** Node.contains() that also crosses shadow boundaries and slots. */
  function deepContains(ancestor: Element, node: Node | null): boolean {
    const queue: Node[] = node ? [node] : []
    const seen = new Set<Node>()
    while (queue.length) {
      const cur = queue.pop()!
      if (cur === ancestor) return true
      if (seen.has(cur)) continue
      seen.add(cur)
      queue.push(...parentsOf(cur))
    }
    return false
  }

  function parentElementDeep(el: Element): Element | null {
    if (el.parentElement) return el.parentElement
    const root = el.getRootNode()
    return root instanceof ShadowRoot ? root.host : null
  }

  function closestDeep(el: Element, test: (e: Element) => boolean): Element | null {
    for (let cur: Element | null = el; cur; cur = parentElementDeep(cur)) if (test(cur)) return cur
    return null
  }

  function hitTest(x: number, y: number): Element | null {
    let hit = document.elementFromPoint(x, y)
    while (hit) {
      const inner: Element | null = shadowOf(hit)?.elementFromPoint(x, y) ?? null
      if (!inner || inner === hit) return hit
      hit = inner
    }
    return hit
  }

  function activeDeep(): Element | null {
    let active = document.activeElement
    while (active) {
      const inner: Element | null = shadowOf(active)?.activeElement ?? null
      if (!inner) return active
      active = inner
    }
    return active
  }

  // ------------------------------------------------------------------ Visibility and text

  /** Rendered and not transparent, taking ancestors into account. */
  function isVisible(el: Element): boolean {
    if (isOverlay(el)) return false
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 || rect.height > 0
  }

  /** Native controls are often made transparent and laid over a styled replacement; a user still clicks them. */
  function isUsableControl(el: Element): boolean {
    if (isVisible(el)) return true
    const styledOver =
      el instanceof HTMLSelectElement ||
      (el instanceof HTMLInputElement && ['checkbox', 'radio', 'file'].includes(el.type))
    if (!styledOver || !el.checkVisibility({ checkVisibilityCSS: true })) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 4 && rect.height > 4
  }

  function clip(raw: string | null | undefined, max = 100): string {
    // Zero-width characters and icon-font glyphs look like a label to code but mean nothing to a reader.
    const s = (raw || '').replace(/[\u200b\u2060\ufeff\ue000-\uf8ff]/g, '').replace(/\s+/g, ' ').trim()
    return s.length > max ? `${s.slice(0, max - 1)}…` : s
  }

  /** Text a person can actually see inside `el` (hidden captions, closed menus etc. are left out). */
  function visibleText(el: Element, max = 200): string {
    let out = ''
    let lastParent: Element | null = null
    const visit = (node: Node) => {
      if (out.length > max * 2) return
      if (node.nodeType === Node.TEXT_NODE) {
        const raw = node.textContent || ''
        const parent = node.parentElement
        if (!raw.trim()) {
          out += ' '
          return
        }
        if (parent && !isVisible(parent)) return
        if (parent && parent !== lastParent && getComputedStyle(parent).display !== 'inline') out += ' '
        lastParent = parent
        out += raw
        return
      }
      if (!(node instanceof Element) && !(node instanceof ShadowRoot)) return
      if (node instanceof Element) {
        const tag = node.tagName.toLowerCase()
        if (SKIP_TEXT_TAGS.has(tag) || tag === 'select') return
        if (tag === 'br') {
          out += ' '
          return
        }
        const shadow = shadowOf(node)
        if (shadow) {
          visit(shadow)
        } else if (node instanceof HTMLSlotElement && node.assignedNodes().length) {
          node.assignedNodes().forEach(visit)
          return
        }
        if (shadow) return
      }
      node.childNodes.forEach(visit)
      if (node instanceof Element && getComputedStyle(node).display !== 'inline') out += ' '
    }
    visit(el)
    return clip(out, max)
  }

  /** Labels carried by icons inside an element, e.g. an "Absent" status image in a calendar tile. */
  function mediaLabels(el: Element): string {
    const labels = new Set<string>()
    for (const node of el.querySelectorAll('img, [title], svg')) {
      if (labels.size >= 4) break
      const label =
        node instanceof HTMLImageElement
          ? node.alt || node.title
          : node.getAttribute('title') || node.querySelector('title')?.textContent || node.getAttribute('aria-label') || ''
      const text = clip(label, 40)
      if (text && isVisible(node)) labels.add(text)
    }
    return Array.from(labels).join(', ')
  }

  function buildSelector(el: Element): string {
    const unique = (sel: string) => {
      try {
        return document.querySelectorAll(sel).length === 1
      } catch {
        return false
      }
    }
    for (const attr of ['data-testid', 'data-test-id', 'data-test']) {
      const v = el.getAttribute(attr)
      if (v) return `[${attr}="${CSS.escape(v)}"]`
    }
    // Attribute form stays valid for ids such as "2026-12-16" and is easy for a model to copy.
    if (el.id) return /^[A-Za-z][\w-]*$/.test(el.id) ? `#${el.id}` : `[id="${el.id.replace(/"/g, '\\"')}"]`
    const tag = el.tagName.toLowerCase()
    for (const attr of ['name', 'aria-label', 'data-date', 'formcontrolname']) {
      const v = el.getAttribute(attr)
      if (v) return `${tag}[${attr}="${v.replace(/"/g, '\\"')}"]`
    }
    const cls = Array.from(el.classList).slice(0, 2).map((c) => `.${CSS.escape(c)}`).join('')
    const short = `${tag}${cls}`
    if (unique(short)) return short
    const parent = el.parentElement
    if (parent) {
      const nth = Array.from(parent.children).indexOf(el) + 1
      const pid = parent.id && /^[A-Za-z][\w-]*$/.test(parent.id) ? `#${parent.id}` : ''
      if (pid) return `${pid} > ${tag}:nth-child(${nth})`
    }
    return short
  }

  function accessibleName(el: Element): string {
    const ariaLabel = el.getAttribute('aria-label')
    if (ariaLabel?.trim()) return clip(ariaLabel)

    const labelledBy = el.getAttribute('aria-labelledby')
    if (labelledBy) {
      const root = el.getRootNode() as Document | ShadowRoot
      const text = labelledBy.split(/\s+/).map((id) => root.getElementById?.(id)?.textContent || '').join(' ')
      if (text.trim()) return clip(text)
    }

    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      for (const label of el.labels ?? []) {
        const text = visibleText(label, 100)
        if (text) return text
      }
      if (el instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(el.type)) {
        return clip(el.value || (el.type === 'submit' ? 'Submit' : el.type === 'reset' ? 'Reset' : ''))
      }
      if (el instanceof HTMLInputElement && el.type === 'image' && el.alt) return clip(el.alt)
      if ('placeholder' in el && el.placeholder) return clip(el.placeholder)
      return clip(el.title || el.name || '')
    }
    if (el instanceof HTMLImageElement && el.alt) return clip(el.alt)

    const text = visibleText(el, 100)
    if (text) return text
    return clip(el.getAttribute('title') || mediaLabels(el))
  }

  // ------------------------------------------------------------------ What counts as interactive

  function isNativeInteractive(el: Element): boolean {
    const tag = el.tagName.toLowerCase()
    if (['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)) {
      return !(tag === 'input' && (el as HTMLInputElement).type === 'hidden')
    }
    // A label is what the user clicks when its real checkbox/radio/file input is hidden.
    if (el instanceof HTMLLabelElement) return Boolean(el.control && !isUsableControl(el.control))
    if (INTERACTIVE_ROLES.has((el.getAttribute('role') || '').toLowerCase())) return true
    if (el instanceof HTMLElement && el.isContentEditable && !el.parentElement?.isContentEditable) return true
    for (const attr of ['onclick', 'routerlink', 'ng-reflect-router-link', 'data-bs-toggle', 'data-toggle', 'aria-haspopup']) {
      if (el.hasAttribute(attr)) return true
    }
    const tabIndex = el.getAttribute('tabindex')
    return tabIndex !== null && tabIndex !== '-1'
  }

  function isPointerClickable(el: Element, indexed: Set<Element>): boolean {
    if (NON_CLICKABLE_CONTAINERS.has(el.tagName.toLowerCase())) return false
    if (getComputedStyle(el).cursor !== 'pointer') return false
    const rect = el.getBoundingClientRect()
    if (rect.width > innerWidth * 0.85 && rect.height > innerHeight * 0.7) return false
    // Children that merely inherit cursor:pointer from an indexed ancestor add nothing.
    for (let p = parentElementDeep(el); p; p = parentElementDeep(p)) if (indexed.has(p)) return false
    if (accessibleName(el)) return (el.textContent || '').replace(/\s+/g, ' ').trim().length <= 140
    return rect.width >= 10 && rect.height >= 10 && rect.width <= 64 && rect.height <= 64
  }

  function isClickableCandidate(el: Element): boolean {
    if (isNativeInteractive(el)) return true
    if (NON_CLICKABLE_CONTAINERS.has(el.tagName.toLowerCase())) return false
    return getComputedStyle(el).cursor === 'pointer'
  }

  /** Go from a matched text node's element up to the control that carries it, if the label is about the same. */
  function promoteToClickable(el: Element): Element {
    if (isNativeInteractive(el)) return el
    const ownLen = visibleText(el, 200).length
    let best = el
    let cur: Element | null = el
    for (let depth = 0; depth < 5 && cur; depth++, cur = parentElementDeep(cur)) {
      if (!isClickableCandidate(cur)) continue
      if (visibleText(cur, 260).length > ownLen + 30) break
      best = cur
      if (isNativeInteractive(cur)) break
    }
    return best
  }

  // ------------------------------------------------------------------ Popups

  /** Dialogs, dropdowns, menus and pickers currently floating above the page. */
  function openPopups(): Element[] {
    const found = queryAllDeep(POPUP_SELECTOR).filter((el) => {
      if (!isVisible(el)) return false
      if (el.matches(ALWAYS_POPUP)) return true
      let cur: Element | null = el
      for (let i = 0; i < 4 && cur; i++, cur = parentElementDeep(cur)) {
        if (['absolute', 'fixed'].includes(getComputedStyle(cur).position)) return true
      }
      return false
    })
    return found.filter((el) => !found.some((other) => other !== el && deepContains(other, el)))
  }

  const inAny = (roots: Element[], el: Element) => roots.some((r) => deepContains(r, el))

  // ------------------------------------------------------------------ Resolving a target

  function findByText(query: string, within?: Element[]): { el: Element; score: number; ties: number } | null {
    const target = normalize(query)
    if (!target) return null
    const squeezed = target.replace(/\s+/g, '')
    const popups = openPopups()
    const best = new Map<Element, number>()

    for (const el of within ?? allElements()) {
      const tag = el.tagName.toLowerCase()
      if (['html', 'body', 'script', 'style', 'noscript', 'option'].includes(tag)) continue
      // Cheap raw check first; only likely matches pay for the visibility-aware one.
      const attrs = ['aria-label', 'title', 'alt', 'value', 'placeholder', 'aria-labelledby']
      const raw = (el.textContent || '').length < 5000 ? el.textContent || '' : ''
      const maybe =
        raw.toLowerCase().replace(/\s+/g, '').includes(squeezed) ||
        attrs.some((a) => el.hasAttribute(a)) ||
        el instanceof HTMLInputElement
      if (!maybe || !(isVisible(el) || isUsableControl(el))) continue

      const name = normalize(accessibleName(el))
      const text = normalize(visibleText(el, 260))
      const exact = name === target || text === target
      if (!exact && !name.includes(target) && !text.includes(target)) continue

      let score = exact ? 100 : 40
      if (isClickableCandidate(el)) score += 50
      if (el.children.length === 0 || (el.children.length <= 3 && text.length <= target.length + 25)) score += 25
      score -= Math.min(60, Math.floor(Math.max(0, text.length - target.length) / 3))
      if (popups.length) score += inAny(popups, el) ? 60 : 0
      if (el.matches(':disabled')) score -= 20

      const promoted = promoteToClickable(el)
      best.set(promoted, Math.max(best.get(promoted) ?? -Infinity, score))
    }
    if (!best.size) return null
    const ranked = Array.from(best).sort((a, b) => b[1] - a[1])
    const [el, score] = ranked[0]
    const ties = ranked.filter(([other, s]) => other !== el && s === score && !deepContains(other, el) && !deepContains(el, other)).length
    return { el, score, ties }
  }

  /** Standard CSS, plus the :has-text("…") / :contains("…") forms models like to write. Prefers visible matches. */
  function findBySelector(raw: string): Element | null {
    const pseudo = raw.match(/^(.*?):(?:has-text|contains)\(\s*["']([^"']+)["']\s*\)$/i)
    if (pseudo) {
      return findByText(pseudo[2], pseudo[1].trim() ? queryAllDeep(pseudo[1].trim()) : undefined)?.el ?? null
    }
    let matches: Element[]
    try {
      matches = queryAllDeep(raw)
    } catch {
      const id = raw.match(/^#([\w-]+)$/)
      if (!id) throw new Error(`"${raw}" is not a valid CSS selector. Use 'text' or an [index] instead.`)
      matches = queryAllDeep(`[id="${id[1]}"]`)
    }
    return matches.find((el) => isVisible(el) || isUsableControl(el)) ?? matches[0] ?? null
  }

  function elementByLocal(params: Record<string, unknown>): Element {
    const el = byLocal.get(Number(params.local))?.deref()
    if (params.token === pageToken && el?.isConnected) return el
    throw new Error(
      `That element is no longer on the page (it was re-rendered or the page reloaded). ` +
        `Call get_page_snapshot or find_elements for a fresh index.`,
    )
  }

  /** Text/selector lookup used by the background worker to pick the best match across frames. */
  function resolve(params: Record<string, unknown>) {
    const text = typeof params.text === 'string' ? params.text.trim() : ''
    const selector = typeof params.selector === 'string' ? params.selector.trim() : ''
    if (text) {
      const hit = findByText(text)
      return hit ? { local: localId(hit.el), score: hit.score, ties: hit.ties } : null
    }
    const el = selector ? findBySelector(selector) : null
    return el ? { local: localId(el), score: isVisible(el) ? 100 : 10, ties: 0 } : null
  }

  // ------------------------------------------------------------------ Describing

  function flagsOf(el: Element): string[] {
    const flags: string[] = []
    const control = el instanceof HTMLLabelElement && el.control ? el.control : el
    if (control.matches(':disabled') || control.getAttribute('aria-disabled') === 'true') flags.push('disabled')
    if (control instanceof HTMLInputElement && ['checkbox', 'radio'].includes(control.type)) {
      flags.push(control.checked ? 'checked' : 'unchecked')
    } else if (el.getAttribute('aria-checked')) {
      flags.push(el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked')
    }
    if ((control as TextInput).readOnly) flags.push('readonly')
    if ((control as TextInput).required || el.getAttribute('aria-required') === 'true') flags.push('required')
    if (el.getAttribute('aria-invalid') === 'true') flags.push('invalid')
    if (el.getAttribute('aria-expanded')) flags.push(el.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed')
    if (el.getAttribute('aria-selected') === 'true') flags.push('selected')
    if (getComputedStyle(el).pointerEvents === 'none') flags.push('ignores clicks')
    if (el instanceof HTMLInputElement && el.validationMessage && !el.form?.noValidate) {
      flags.push(`browser validation: "${clip(el.validationMessage, 50)}"`)
    }
    return flags
  }

  function valueOf(el: Element): string {
    if (el instanceof HTMLInputElement) {
      if (el.type === 'password') return el.value ? '••••••' : ''
      if (['checkbox', 'radio', 'submit', 'button', 'reset'].includes(el.type)) return ''
      return clip(el.type === 'file' ? Array.from(el.files ?? []).map((f) => f.name).join(', ') : el.value, 80)
    }
    if (el instanceof HTMLTextAreaElement) return clip(el.value, 80)
    if (el instanceof HTMLSelectElement) return clip(el.selectedOptions[0]?.textContent || el.value, 80)
    return ''
  }

  function describe(el: Element, zone: IndexedElementInfo['zone'] = 'page'): IndexedElementInfo {
    const name = accessibleName(el)
    const media = mediaLabels(el)
    const control = el instanceof HTMLLabelElement ? el.control : el
    return {
      local: localId(el),
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      type: control instanceof HTMLInputElement ? control.type : '',
      name,
      placeholder: el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.placeholder || '' : '',
      value: valueOf(el),
      href: clip(el.getAttribute('href') || el.getAttribute('routerlink') || el.getAttribute('ng-reflect-router-link'), 100),
      flags: flagsOf(el),
      testId: el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-test') || '',
      selector: buildSelector(el),
      icon: name ? '' : iconHint(el),
      media: media && !name.includes(media) ? media : '',
      zone,
    }
  }

  function headingOf(container: Element | null): string {
    if (!container) return ''
    const h = container.querySelector('h1,h2,h3,h4,h5,h6,.modal-title,[class*="title"]')
    return h ? visibleText(h, 80) : ''
  }

  function defaultButton(form: HTMLFormElement): Element | null {
    return Array.from(form.elements).find(
      (e) => (e instanceof HTMLButtonElement && e.type === 'submit') || (e instanceof HTMLInputElement && ['submit', 'image'].includes(e.type)),
    ) ?? null
  }

  /** Facts the backend's safety policy needs before it lets an action through. */
  function targetInfo(el: Element, viaEnter = false): TargetInfo {
    const form = closestDeep(el, (e) => e instanceof HTMLFormElement) as HTMLFormElement | null
    const isTextField = (el instanceof HTMLInputElement && !['submit', 'button', 'image', 'reset', 'checkbox', 'radio'].includes(el.type))
    // Pressing Enter in a field triggers the form's default button, so that is what has to be judged.
    const acting = viaEnter && isTextField && form ? defaultButton(form) ?? el : el
    const button = closestDeep(acting, (e) => e instanceof HTMLButtonElement || (e instanceof HTMLInputElement && e.type === 'submit'))
    const popup = openPopups().find((p) => deepContains(p, acting)) ?? null
    const row = closestDeep(acting, (e) => e.matches('tr, li, [role="row"]'))
    const fields = form ? Array.from(form.elements) : []
    const searchy = (e: Element) => /search|filter|query/i.test(`${(e as HTMLInputElement).type} ${(e as HTMLInputElement).name} ${e.id} ${(e as HTMLInputElement).placeholder ?? ''}`)
    let formKind: TargetInfo['formKind'] = form ? 'other' : ''
    if (form && fields.filter((f) => f instanceof HTMLInputElement && f.type === 'password').length === 1 && fields.length <= 8) formKind = 'login'
    else if (form && (form.getAttribute('role') === 'search' || (fields.some(searchy) && fields.filter((f) => isVisible(f)).length <= 3))) formKind = 'search'
    return {
      local: localId(el),
      label: accessibleName(acting),
      tag: acting.tagName.toLowerCase(),
      type: el instanceof HTMLInputElement ? el.type : '',
      role: acting.getAttribute('role') || '',
      hints: clip(`${acting.id} ${acting.getAttribute('name') || ''} ${acting.getAttribute('data-testid') || ''} ${acting.getAttribute('class') || ''}`, 160),
      icon: iconHint(acting),
      href: acting.closest('a')?.getAttribute('href') || '',
      isPassword: el instanceof HTMLInputElement && el.type === 'password',
      isTextEntry: isTextField || el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable),
      isSubmit: Boolean(form && button && (button as HTMLButtonElement).type === 'submit') || (viaEnter && isTextField && Boolean(form)),
      viaEnter,
      formKind,
      popupTitle: headingOf(popup),
      popupText: popup ? visibleText(popup, 300) : '',
      rowText: row && row !== acting ? visibleText(row, 120) : '',
      url: location.href,
    }
  }

  // ------------------------------------------------------------------ Snapshot

  function readableLines(maxChars: number, roots?: Element[]): { lines: string[]; truncated: boolean } {
    const lines: string[] = []
    let total = 0
    let truncated = false
    const visit = (node: Node) => {
      if (truncated) return
      if (node.nodeType === Node.TEXT_NODE) {
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim()
        const parent = node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)
        if (!text || !parent || !isVisible(parent)) return
        if (total + text.length > maxChars) {
          truncated = true
          return
        }
        const heading = /^H[1-6]$/.test(parent.tagName) ? `# ${parent.tagName}: ` : ''
        lines.push(heading + text)
        total += text.length + heading.length + 1
        return
      }
      if (node instanceof Element) {
        if (SKIP_TEXT_TAGS.has(node.tagName.toLowerCase()) || node.tagName === 'SELECT' || isOverlay(node)) return
        if (node instanceof HTMLImageElement || (node.childElementCount === 0 && !node.textContent?.trim() && node.hasAttribute('title'))) {
          const label = clip((node as HTMLImageElement).alt || node.getAttribute('title'), 60)
          if (label && isVisible(node)) {
            lines.push(`[icon: ${label}]`)
            total += label.length + 9
          }
        }
        const shadow = shadowOf(node)
        if (shadow) shadow.childNodes.forEach(visit)
      }
      node.childNodes.forEach(visit)
    }
    ;(roots ?? [document.body ?? document.documentElement]).forEach(visit)
    return { lines, truncated }
  }

  async function snapshot(params: Record<string, unknown>) {
    const popups = openPopups()
    const indexed = new Set<Element>()
    const elements: IndexedElementInfo[] = []
    let total = 0
    for (const el of allElements()) {
      if (isOverlay(el)) continue
      const native = isNativeInteractive(el)
      if (!(native ? isUsableControl(el) : isVisible(el))) continue
      if (!native && !isPointerClickable(el, indexed)) continue
      indexed.add(el)
      total++
      if (elements.length >= 1500) continue
      const r = el.getBoundingClientRect()
      const inView = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth
      elements.push(describe(el, inAny(popups, el) ? 'popup' : inView ? 'view' : 'page'))
    }

    const alerts: string[] = []
    for (const a of queryAllDeep('[role="alert"], [role="status"], .error, .alert, .toast, .toast-container, [aria-live], .invalid-feedback')) {
      if (alerts.length >= 10) break
      if (a.matches('.toast-header, .card-header') || !isVisible(a)) continue
      const t = visibleText(a, 200)
      if (t && !alerts.some((x) => x.includes(t))) alerts.push(t)
    }

    const active = activeDeep()
    const logs = await monitorLogs(false)
    const body = readableLines(6000)
    return {
      url: location.href,
      title: document.title,
      viewport: {
        width: innerWidth,
        height: innerHeight,
        scrollY: Math.round(scrollY),
        scrollHeight: document.documentElement.scrollHeight,
        horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 2,
      },
      activeElement: active && active !== document.body ? `<${active.tagName.toLowerCase()}> "${accessibleName(active) || buildSelector(active)}"` : '',
      popups: popups.map((p) => ({ title: headingOf(p) || clip(accessibleName(p), 60), text: visibleText(p, 1200) })),
      alerts,
      elements,
      total,
      text: params.include_text === false ? '' : body.lines.join('\n'),
      textTruncated: body.truncated,
      consoleErrorCount: logs.console.filter((l) => l.level !== 'warn').length,
      monitorNetwork: logs.network,
    }
  }

  function findElements(params: Record<string, unknown>) {
    const query = normalize(String(params.query || ''))
    const selector = String(params.selector || '').trim()
    const includeHidden = Boolean(params.include_hidden)
    const max = Math.max(1, Math.min(Number(params.max_results) || 20, 100))
    const popups = openPopups()

    let pool: Element[]
    try {
      pool = selector ? queryAllDeep(selector) : allElements()
    } catch {
      throw new Error(`"${selector}" is not a valid CSS selector.`)
    }

    const matches: Array<IndexedElementInfo & { visible: boolean; clickable: boolean }> = []
    const seen = new Set<Element>()
    let total = 0
    for (const raw of pool) {
      const tag = raw.tagName.toLowerCase()
      if (['html', 'body', 'script', 'style', 'noscript', 'head', 'meta', 'link'].includes(tag) || isOverlay(raw)) continue
      const visible = isVisible(raw) || isUsableControl(raw)
      if (!includeHidden && !visible) continue
      let el = raw
      if (query) {
        const text = normalize(visible ? visibleText(raw, 400) : raw.textContent || '')
        const own = [
          accessibleName(raw), raw.getAttribute('href'), raw.getAttribute('routerlink'), raw.id, raw.getAttribute('title'),
          raw.getAttribute('data-date'), raw.getAttribute('data-testid'), raw.getAttribute('data-test'),
          raw.getAttribute('name'), raw.getAttribute('class'), tag,
        ].some((v) => v && v.toLowerCase().includes(query))
        // Containers match only through their text; keep the tight ones.
        if (!own && !(text.includes(query) && text.length <= query.length + 60)) continue
        if (own && text.length > query.length + 200 && !raw.id.toLowerCase().includes(query)) continue
        el = promoteToClickable(raw)
      }
      if (seen.has(el)) continue
      seen.add(el)
      total++
      if (matches.length < max) {
        matches.push({ ...describe(el, inAny(popups, el) ? 'popup' : 'page'), visible: isVisible(el) || isUsableControl(el), clickable: isClickableCandidate(el) })
      }
    }
    return { matches, total }
  }

  // ------------------------------------------------------------------ Where would a real mouse land?

  function shortDescription(el: Element | null): string {
    if (!el) return 'nothing (outside the visible area)'
    const name = clip(accessibleName(el), 50)
    return `<${el.tagName.toLowerCase()}> ${buildSelector(el)}${name ? ` "${name}"` : ''}`
  }

  async function settleRect(el: Element): Promise<DOMRect> {
    let prev = el.getBoundingClientRect()
    for (let i = 0; i < 8; i++) {
      await sleep(40)
      const cur = el.getBoundingClientRect()
      if (Math.abs(cur.x - prev.x) < 1 && Math.abs(cur.y - prev.y) < 1 && Math.abs(cur.height - prev.height) < 1) return cur
      prev = cur
    }
    return prev
  }

  function findPoint(el: Element): { x: number; y: number } | { blockedBy: string; reason: string } {
    const rects = Array.from(el.getClientRects()).filter((r) => r.width > 0 && r.height > 0).slice(0, 3)
    if (!rects.length) return { blockedBy: '', reason: 'it has no size on screen' }
    const grid: Array<[number, number]> = [[0.5, 0.5], [0.5, 0.25], [0.5, 0.75], [0.25, 0.5], [0.75, 0.5], [0.1, 0.5], [0.9, 0.5], [0.1, 0.1], [0.9, 0.9]]
    let fallback: { x: number; y: number } | null = null
    let firstHit: Element | null = null
    let inViewport = false
    for (const r of rects) {
      for (const [fx, fy] of grid) {
        const x = r.left + r.width * fx
        const y = r.top + r.height * fy
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue
        inViewport = true
        const hit = hitTest(x, y)
        firstHit ??= hit
        if (!hit) continue
        if (deepContains(el, hit)) {
          // Avoid landing on a separate control nested in a clickable card.
          const nested = closestDeep(hit, (e) => e === el || isNativeInteractive(e))
          if (nested === el || !nested) return { x, y }
          fallback ??= { x, y }
          continue
        }
        // An icon with pointer-events:none inside a button: the click goes to the button, as for a user.
        const label = closestDeep(hit, (e) => e instanceof HTMLLabelElement) as HTMLLabelElement | null
        if (label?.control === el) return { x, y }
        if (deepContains(hit, el) && isClickableCandidate(hit)) fallback ??= { x, y }
      }
    }
    if (fallback) return fallback
    if (!inViewport) return { blockedBy: '', reason: 'it is outside the visible area and could not be scrolled into view' }
    if (getComputedStyle(el).pointerEvents === 'none') {
      return { blockedBy: '', reason: 'it ignores the mouse (CSS pointer-events: none)' }
    }
    return { blockedBy: shortDescription(firstHit), reason: 'another element covers it' }
  }

  // Counts real input reaching this frame. A browser prompt outside the page (such as Chrome's leaked
  // password warning) silently swallows input, which would otherwise look like a dead button.
  let inputSeen = 0
  for (const type of ['pointermove', 'mousemove', 'pointerdown', 'mousedown', 'keydown']) {
    window.addEventListener(type, (e) => { if (e.isTrusted) inputSeen++ }, { capture: true, passive: true })
  }

  async function prepareClick(params: Record<string, unknown>) {
    const el = elementByLocal(params)
    const label = accessibleName(el) || iconHint(el) || buildSelector(el)
    if (typeof params.expect_label === 'string' && params.expect_label !== accessibleName(el)) {
      throw new Error(`The element changed from "${params.expect_label}" to "${label}" before it could be used. Take a fresh snapshot.`)
    }
    const tag = el.tagName.toLowerCase()
    if (params.kind !== 'hover') {
      const control = el instanceof HTMLLabelElement && el.control ? el.control : el
      if (control.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') {
        throw new Error(`Not clicked: <${tag}> "${label}" is disabled, so a user cannot click it either.`)
      }
      if (el instanceof HTMLSelectElement) {
        const options = Array.from(el.options).slice(0, 40).map((o) => `"${clip(o.textContent, 50)}"`).join(', ')
        throw new Error(`<select> "${label}" opens a browser menu that cannot be clicked. Use select_option. Options: ${options}`)
      }
    }
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' })
    await settleRect(el)
    const point = findPoint(el)
    if (!('x' in point)) {
      const by = point.blockedBy ? ` (${point.blockedBy})` : ''
      throw new Error(`Not ${params.kind === 'hover' ? 'hovered' : 'clicked'}: <${tag}> "${label}" cannot be reached with a mouse because ${point.reason}${by}. A real user has the same problem.`)
    }
    flashHighlight(el, `${params.kind === 'hover' ? 'Hover' : 'Click'} "${label}"`)
    return { ...point, label, tag }
  }

  /** Position of the child frame that announces itself with `nonce`, relative to this frame's viewport. */
  function locateChildFrame(params: Record<string, unknown>) {
    return new Promise((done, fail) => {
      const finish = () => {
        clearTimeout(timer)
        window.removeEventListener('message', onMessage, true)
      }
      const timer = setTimeout(() => {
        finish()
        fail(new Error('frame did not answer'))
      }, 1500)
      const onMessage = (event: MessageEvent) => {
        if (event.data?.uiTestAgentFrame !== params.nonce) return
        event.stopImmediatePropagation()
        finish()
        const frame = queryAllDeep('iframe, frame').find((f) => (f as HTMLIFrameElement).contentWindow === event.source) as HTMLElement | undefined
        if (!frame) return fail(new Error('frame element not found'))
        const r = frame.getBoundingClientRect()
        const scale = frame.offsetWidth ? r.width / frame.offsetWidth : 1
        const cs = getComputedStyle(frame)
        done({
          x: r.left + (frame.clientLeft + parseFloat(cs.paddingLeft || '0')) * scale,
          y: r.top + (frame.clientTop + parseFloat(cs.paddingTop || '0')) * scale,
          scale,
          visible: isVisible(frame) && r.width > 5 && r.height > 5,
          name: clip(frame.getAttribute('title') || frame.getAttribute('name') || frame.id, 50),
        })
      }
      window.addEventListener('message', onMessage, true)
    })
  }

  // ------------------------------------------------------------------ Typing helpers

  /** Find what actually receives the text: the control behind a label, a wrapped input, or a code editor. */
  function editableFor(el: Element): { field: Element; editor: Element | null } {
    const editor = closestDeep(el, (e) => e.matches(EDITOR_SELECTOR)) ?? el.querySelector(EDITOR_SELECTOR)
    if (editor) return { field: editor, editor }
    if (el instanceof HTMLLabelElement && el.control) return { field: el.control, editor: null }
    const isField = (e: Element) => e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement || (e instanceof HTMLElement && e.isContentEditable)
    if (isField(el)) return { field: el, editor: null }
    const inner = allElements(el).concat(shadowOf(el) ? allElements(shadowOf(el)!) : []).filter((e) => isField(e) && isVisible(e))
    if (inner.length === 1) return { field: inner[0], editor: null }
    throw new Error(`Element <${el.tagName.toLowerCase()}> "${accessibleName(el)}" is not a text field.`)
  }

  function prepareType(params: Record<string, unknown>) {
    const { field, editor } = editableFor(elementByLocal(params))
    const label = accessibleName(field) || buildSelector(field)
    const text = String(params.text ?? '')
    if (field.matches(':disabled')) throw new Error(`Nothing typed: field "${label}" is disabled.`)
    if ((field as TextInput).readOnly) throw new Error(`Nothing typed: field "${label}" is read-only.`)
    const type = field instanceof HTMLInputElement ? field.type : ''
    if (type === 'file') throw new Error(`"${label}" is a file input. Use upload_file.`)
    if (['checkbox', 'radio', 'submit', 'button', 'reset', 'image'].includes(type)) throw new Error(`"${label}" is a ${type}, not a text field. Click it instead.`)
    const problem = typedValueProblem(type, text)
    if (problem) throw new Error(problem)
    return { local: localId(field), label, mode: VALUE_ONLY_TYPES.has(type) ? 'value' : 'keys', editor: Boolean(editor), type }
  }

  /** After the background clicked the field: make sure the keyboard is really pointed at it. */
  function focusField(params: Record<string, unknown>) {
    const el = elementByLocal(params) as HTMLElement
    const holds = () => {
      const active = activeDeep()
      return Boolean(active && active !== document.body && deepContains(el, active))
    }
    if (!holds()) el.focus()
    if (!holds()) {
      const input = allElements(el).find((e) => e instanceof HTMLTextAreaElement || (e as HTMLElement).isContentEditable) as HTMLElement | undefined
      input?.focus()
    }
    if (!holds()) throw new Error('The field did not accept keyboard focus.')
    const active = activeDeep()
    if (params.clear && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && !params.editor) {
      active.select()
      return { selected: true, empty: !active.value }
    }
    return { selected: false, empty: false }
  }

  function readField(params: Record<string, unknown>) {
    const el = elementByLocal(params)
    if (el.matches(EDITOR_SELECTOR)) {
      const lines = el.querySelectorAll('.CodeMirror-line, .cm-line, .view-line, .ace_line')
      return { value: Array.from(lines).map((l) => (l.textContent || '').replace(/[\u200b\u00a0]/g, (c) => (c === '\u00a0' ? ' ' : ''))).join('\n'), editor: true }
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      return { value: el.value, maxLength: el.maxLength, validation: el.form?.noValidate ? '' : el.validationMessage, editor: false }
    }
    return { value: (el as HTMLElement).innerText ?? '', editor: false }
  }

  async function setValue(params: Record<string, unknown>) {
    const el = elementByLocal(params) as HTMLInputElement
    const text = String(params.text ?? '')
    el.scrollIntoView({ behavior: 'instant', block: 'center' })
    flashHighlight(el, `Set "${accessibleName(el)}"`)
    el.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(el, text)
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(100)
    return { value: el.value }
  }

  async function selectOption(params: Record<string, unknown>) {
    let el = elementByLocal(params)
    if (el instanceof HTMLLabelElement && el.control) el = el.control
    if (!(el instanceof HTMLSelectElement)) {
      throw new Error(`<${el.tagName.toLowerCase()}> is a custom dropdown, not a native <select>. Click it to open it, then click the option.`)
    }
    if (el.matches(':disabled')) throw new Error(`Nothing selected: dropdown "${accessibleName(el)}" is disabled.`)
    const wanted = normalize(String(params.value ?? ''))
    const options = Array.from(el.options)
    const match =
      options.find((o) => normalize(o.value) === wanted) ??
      options.find((o) => normalize(o.textContent || '') === wanted) ??
      options.find((o) => normalize(o.textContent || '').includes(wanted))
    if (!match) {
      throw new Error(`Option "${params.value}" not found. Available: ${options.slice(0, 40).map((o) => `"${clip(o.textContent, 50)}"`).join(', ')}`)
    }
    const name = clip(match.textContent, 80)
    if (match.disabled) throw new Error(`Option "${name}" is disabled.`)
    el.scrollIntoView({ behavior: 'instant', block: 'center' })
    flashHighlight(el, `Select "${name}"`)
    const before = clip(el.selectedOptions[0]?.textContent, 80)
    el.focus()
    if (el.multiple) match.selected = true
    else el.value = match.value
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(200)
    const now = el.isConnected ? clip(el.selectedOptions[0]?.textContent, 80) : name
    return {
      label: name,
      message:
        el.multiple || now === name
          ? `Selected "${name}" (was "${before}").`
          : `Tried to select "${name}", but the dropdown went back to "${now}". The page rejected or undid the change.`,
      reverted: !el.multiple && now !== name,
    }
  }

  async function uploadFile(params: Record<string, unknown>) {
    let el = elementByLocal(params)
    if (el instanceof HTMLLabelElement && el.control) el = el.control
    if (!(el instanceof HTMLInputElement && el.type === 'file')) throw new Error('That element is not a file input. Use find_elements(selector="input[type=file]", include_hidden=true).')
    if (el.disabled) throw new Error('The file input is disabled.')
    const name = String(params.filename || 'test.txt')
    const size = Math.max(0, Math.min(Number(params.size_kb) || 0, 25_000)) * 1024
    const content = String(params.content ?? 'UI test file')
    const file = new File([size > content.length ? content.padEnd(size, ' ') : content], name, { type: String(params.mime_type || '') })
    const transfer = new DataTransfer()
    transfer.items.add(file)
    el.files = transfer.files
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(200)
    const accept = el.accept ? ` The input accepts "${el.accept}".` : ''
    return { label: name, message: `Attached generated file "${name}" (${file.size} bytes).${accept}` }
  }

  // ------------------------------------------------------------------ Scrolling

  function scrollParent(el: Element | null): Element | null {
    return el && closestDeep(el, (e) => e.scrollHeight > e.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(e).overflowY))
  }

  async function scrollPage(params: Record<string, unknown>) {
    const direction = String(params.direction || 'down')
    const target = params.local === undefined ? null : elementByLocal(params)
    if (target && !params.direction) {
      target.scrollIntoView({ behavior: 'instant', block: 'center' })
      await sleep(150)
      return { message: `Scrolled <${target.tagName.toLowerCase()}> "${accessibleName(target)}" into view.`, position: 0 }
    }
    const page = document.scrollingElement ?? document.documentElement
    let box: Element = page
    if (target) box = scrollParent(target) ?? page
    else if (page.scrollHeight <= page.clientHeight + 4) {
      // The page itself cannot scroll: use the panel in the middle of the screen, then the largest one.
      const panels = allElements().filter((e) => isVisible(e) && scrollParent(e) === e)
      panels.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)
      box = scrollParent(hitTest(innerWidth / 2, innerHeight / 2)) ?? panels[0] ?? page
    }
    const before = box.scrollTop
    const amount = Number(params.amount) || 600
    if (direction === 'top') box.scrollTop = 0
    else if (direction === 'bottom') box.scrollTop = box.scrollHeight
    else box.scrollBy({ top: direction === 'up' ? -amount : amount, behavior: 'instant' })
    await sleep(250)
    const where = box === page ? 'page' : `panel ${buildSelector(box)}`
    const max = Math.max(0, box.scrollHeight - box.clientHeight)
    const at = Math.round(box.scrollTop)
    const edge = at >= max - 2 ? ' (at the bottom)' : at <= 1 ? ' (at the top)' : ''
    return {
      position: at,
      message: at === Math.round(before) ? `The ${where} did not move; it is already at the ${at <= 1 && direction !== 'down' ? 'top' : 'end'} (${at}/${max}px).` : `Scrolled the ${where} ${direction} to ${at}/${max}px${edge}.`,
    }
  }

  // ------------------------------------------------------------------ Change tracking

  let baseline: { lines: Map<string, number>; popups: Set<Element>; url: string; fields: Map<Element, string> } | null = null

  /** Current value of every visible form field, so that side effects on other fields are noticed. */
  function fieldValues(): Map<Element, string> {
    const out = new Map<Element, string>()
    for (const el of queryAllDeep('input, textarea, select').slice(0, 400)) {
      if (el instanceof HTMLInputElement && ['password', 'hidden', 'submit', 'button', 'reset', 'image', 'file'].includes(el.type)) continue
      if (!isVisible(el)) continue
      const value =
        el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type) ? (el.checked ? 'checked' : 'unchecked')
        : el instanceof HTMLSelectElement ? clip(el.selectedOptions[0]?.textContent, 60)
        : (el as HTMLInputElement | HTMLTextAreaElement).value
      out.set(el, value)
    }
    return out
  }

  const countLines = (lines: string[]) => {
    const m = new Map<string, number>()
    for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1)
    return m
  }

  function markBaseline() {
    baseline = { lines: countLines(readableLines(30_000).lines), popups: new Set(openPopups()), url: location.href, fields: fieldValues() }
    return {}
  }

  /** Watch for a while and report everything that appeared, including messages that vanish again. */
  async function collectChanges(params: Record<string, unknown>) {
    const base = baseline
    if (!base) return { navigated: true, url: location.href, title: document.title }
    const wait = Math.max(0, Math.min(Number(params.wait_ms) || 0, 5000))
    const appeared = new Map<string, boolean>()
    const until = Date.now() + wait
    let current = new Map<string, number>()
    for (;;) {
      current = countLines(readableLines(30_000).lines)
      for (const [line, n] of current) if (n > (base.lines.get(line) ?? 0) && !line.startsWith('AI: ')) appeared.set(line, true)
      const left = until - Date.now()
      if (left <= 0) break
      await sleep(Math.min(120, left))
    }
    const popups = openPopups()
    const opened = popups.filter((p) => !base.popups.has(p)).map((p) => clip(headingOf(p) || visibleText(p, 80), 80))
    const closed = Array.from(base.popups).filter((p) => !popups.includes(p)).length
    const newText = Array.from(appeared.keys()).filter((l) => current.has(l))
    const vanished = Array.from(appeared.keys()).filter((l) => !current.has(l))
    const removed = Array.from(base.lines.keys()).filter((l) => !current.has(l)).length
    const fields = Array.from(fieldValues())
      .filter(([el, value]) => base.fields.has(el) && base.fields.get(el) !== value)
      .slice(0, 6)
      .map(([el, value]) => ({ local: localId(el), name: accessibleName(el) || buildSelector(el), from: clip(base.fields.get(el), 60), to: clip(value, 60) }))
    baseline = null
    return { fields, url: location.href, urlChanged: location.href !== base.url, newText: newText.slice(0, 25), moreNewText: Math.max(0, newText.length - 25), vanished: vanished.slice(0, 5), opened, closed, removed }
  }

  // ------------------------------------------------------------------ Waiting, inspecting, auditing

  async function waitFor(params: Record<string, unknown>) {
    const text = normalize(String(params.text || ''))
    const selector = String(params.selector || '').trim()
    const timeout = Math.max(200, Math.min(Number(params.timeout_ms) || 5000, 20000))
    const start = Date.now()
    if (!text && !selector) {
      await sleep(timeout)
      return { found: true, message: `Waited ${timeout}ms.` }
    }
    for (;;) {
      if (selector) {
        const el = findBySelector(selector)
        if (el && isVisible(el)) return { found: true, message: `Selector "${selector}" is visible (after ${Date.now() - start}ms).` }
      } else if (normalize(readableLines(60_000).lines.join(' ')).includes(text)) {
        return { found: true, message: `Text "${params.text}" is visible (after ${Date.now() - start}ms).` }
      }
      if (Date.now() - start > timeout) break
      await sleep(200)
    }
    return { found: false, message: `Timed out after ${timeout}ms waiting for ${selector ? `selector "${selector}"` : `text "${params.text}"`}.` }
  }

  function inspectElement(params: Record<string, unknown>) {
    const el = elementByLocal(params)
    flashHighlight(el, `Inspect "${accessibleName(el)}"`)
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    const inViewport = rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth
    const point = inViewport ? findPoint(el) : null
    const attrs: Record<string, string> = {}
    for (const attr of Array.from(el.attributes).slice(0, 20)) {
      attrs[attr.name] = attr.name === 'value' && (el as HTMLInputElement).type === 'password' ? '••••••' : attr.value.slice(0, 120)
    }
    const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement ? el : null
    return {
      selector: buildSelector(el),
      tag: el.tagName.toLowerCase(),
      accessibleName: accessibleName(el),
      visibleText: visibleText(el, 300),
      iconsInside: mediaLabels(el),
      visible: isVisible(el),
      inViewport,
      reachableByMouse: point ? 'x' in point : 'not in viewport; scroll to it first',
      ...(point && !('x' in point) ? { unreachableBecause: `${point.reason} ${point.blockedBy}`.trim() } : {}),
      textOverflowClipped: el.scrollWidth > el.clientWidth + 2 && style.overflowX !== 'visible',
      boundingBox: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
      styles: Object.fromEntries(
        (['display', 'visibility', 'opacity', 'cursor', 'color', 'backgroundColor', 'fontSize', 'fontWeight', 'zIndex', 'pointerEvents', 'overflow'] as const).map((k) => [k, style[k]]),
      ),
      ...(field ? { value: valueOf(field), validation: { valid: field.validity.valid, message: field.validationMessage, formSkipsBrowserValidation: Boolean(field.form?.noValidate) } } : {}),
      flags: flagsOf(el),
      attributes: attrs,
    }
  }

  function auditPage() {
    const issues: Array<{ severity: string; category: string; message: string; selector?: string }> = []
    if (document.documentElement.scrollWidth > innerWidth + 2) {
      issues.push({ severity: 'major', category: 'layout', message: `Page has horizontal overflow (scrollWidth=${document.documentElement.scrollWidth}px > viewport=${innerWidth}px).` })
    }
    for (const img of queryAllDeep('img') as HTMLImageElement[]) {
      if (!isVisible(img)) continue
      const src = clip(img.getAttribute('src'), 100)
      if (img.complete && img.naturalWidth === 0) issues.push({ severity: 'major', category: 'broken-image', message: `Broken image failed to load (src="${src}").`, selector: buildSelector(img) })
      if (!img.hasAttribute('alt')) issues.push({ severity: 'minor', category: 'accessibility', message: `Image is missing an alt attribute (src="${src}").`, selector: buildSelector(img) })
    }
    let overflow = 0
    for (const el of document.querySelectorAll('body *')) {
      if (overflow >= 8) break
      const r = el.getBoundingClientRect()
      if (r.right > innerWidth + 4 && r.width > 0 && isVisible(el)) {
        issues.push({ severity: 'minor', category: 'overflow', message: `Element extends ${Math.round(r.right - innerWidth)}px past the right edge of the viewport.`, selector: buildSelector(el) })
        overflow++
      }
    }
    let unlabeled = 0
    for (const el of queryAllDeep('button, a, input, select, textarea')) {
      if (!isVisible(el) || (el instanceof HTMLInputElement && el.type === 'hidden')) continue
      const name = accessibleName(el)
      if (!name && unlabeled++ < 10) {
        issues.push({ severity: 'minor', category: 'accessibility', message: `Interactive <${el.tagName.toLowerCase()}> has no accessible label or visible text.`, selector: buildSelector(el) })
      }
      if (el instanceof HTMLAnchorElement) {
        const href = (el.getAttribute('href') || '').trim()
        if (!href || href === '#') issues.push({ severity: 'minor', category: 'link', message: `Link "${name || '(unnamed)'}" has placeholder/empty href="${href}" (may still work through JavaScript; click it to check).`, selector: buildSelector(el) })
      }
    }
    const ids = new Map<string, number>()
    for (const el of document.querySelectorAll('[id]')) if (el.id) ids.set(el.id, (ids.get(el.id) || 0) + 1)
    for (const [id, count] of ids) if (count > 1) issues.push({ severity: 'minor', category: 'dom', message: `Duplicate element id="${id}" found ${count} times.` })
    return { issues: issues.slice(0, 40), total: issues.length }
  }

  function monitorLogs(clear: boolean): Promise<MonitorLogs> {
    return new Promise((done) => {
      const requestId = `req_${Date.now()}_${Math.random().toString(16).slice(2)}`
      const finish = (logs: MonitorLogs) => {
        clearTimeout(timer)
        window.removeEventListener('message', onMessage)
        done(logs)
      }
      const timer = setTimeout(() => finish({ console: [], network: [] }), 600)
      const onMessage = (event: MessageEvent) => {
        const d = event.data
        if (event.source === window && d?.source === 'ui-test-agent-monitor' && d.type === 'LOGS_RESULT' && d.requestId === requestId) finish(d.payload)
      }
      window.addEventListener('message', onMessage)
      window.postMessage({ source: 'ui-test-agent-content', type: 'GET_LOGS', requestId, clear }, '*')
    })
  }

  // ------------------------------------------------------------------ Dispatcher

  const ACTIONS: Record<string, (params: Record<string, unknown>) => unknown> = {
    ping: () => ({}),
    snapshot,
    find: findElements,
    resolve,
    target_info: (p) => targetInfo(elementByLocal(p), Boolean(p.via_enter)),
    focus_info: (p) => {
      const active = activeDeep()
      return active && active !== document.body && !(active instanceof HTMLIFrameElement) ? targetInfo(active, Boolean(p.via_enter)) : null
    },
    prepare_click: prepareClick,
    input_count: () => inputSeen,
    prepare_type: prepareType,
    focus_field: focusField,
    read_field: readField,
    set_value: setValue,
    select_option: selectOption,
    upload_file: uploadFile,
    scroll: scrollPage,
    baseline: markBaseline,
    changes: collectChanges,
    wait_for: waitFor,
    inspect: inspectElement,
    audit: auditPage,
    logs: (p) => monitorLogs(Boolean(p.clear)),
    locate_child_frame: locateChildFrame,
    announce_frame: (p) => {
      window.parent.postMessage({ uiTestAgentFrame: p.nonce }, '*')
      return {}
    },
  }

  chrome.runtime.onMessage.addListener((message: ActionMessage, _sender, sendResponse) => {
    if (message?.type !== 'UI_TEST_AGENT_ACTION') return false
    const handler = ACTIONS[message.action]
    Promise.resolve()
      .then(() => {
        if (!handler) throw new Error(`Unknown content script action: ${message.action}`)
        return handler(message.params ?? {})
      })
      .then((data) => sendResponse({ ok: true, data, token: pageToken }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  })
})()
