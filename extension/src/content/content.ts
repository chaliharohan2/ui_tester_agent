/**
 * Content script injected into the active webpage tab.
 * Builds indexed DOM/Accessibility snapshots (including Angular/React/Vue cursor:pointer items),
 * supports element lookup by [index], visible text, or CSS selector, executes realistic UI
 * interactions with visual highlighting, and runs automated layout & accessibility checks.
 */

interface IndexedElementInfo {
  index: number
  tag: string
  role: string
  type: string
  name: string
  text: string
  placeholder: string
  value: string
  href: string
  flags: string[]
  testId: string
  selector: string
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
    __UI_TEST_AGENT_CONTENT_INSTALLED__?: boolean
  }
}

(() => {
  if (window.__UI_TEST_AGENT_CONTENT_INSTALLED__) return
  window.__UI_TEST_AGENT_CONTENT_INSTALLED__ = true

  // Maps snapshot / find_elements [index] -> live DOM Element
  const elementMap = new Map<number, Element>()
  let nextIndex = 1

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  const NON_CLICKABLE_CONTAINERS = new Set([
    'html',
    'body',
    'main',
    'nav',
    'ul',
    'ol',
    'header',
    'footer',
    'section',
    'aside',
    'form',
    'table',
    'thead',
    'tbody',
    'tfoot',
    'tr',
    'script',
    'style',
    'svg',
    'path',
  ])

  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'textbox',
    'checkbox',
    'radio',
    'switch',
    'combobox',
    'listbox',
    'option',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'tab',
    'treeitem',
    'slider',
    'searchbox',
  ])

  // ------------------------------------------------------------------ Highlight overlay

  let overlayBox: HTMLDivElement | null = null
  let overlayTimer: number | null = null

  function flashHighlight(el: Element, label: string) {
    try {
      const rect = el.getBoundingClientRect()
      if (!overlayBox) {
        overlayBox = document.createElement('div')
        overlayBox.setAttribute('data-ui-test-agent-overlay', 'true')
        overlayBox.style.cssText = [
          'position: fixed',
          'pointer-events: none',
          'z-index: 2147483647',
          'border: 2px solid #4f46e5',
          'background: rgba(79, 70, 229, 0.12)',
          'border-radius: 4px',
          'box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.25)',
          'transition: opacity 0.25s ease',
        ].join(';')
        const badge = document.createElement('div')
        badge.style.cssText = [
          'position: absolute',
          'top: -22px',
          'left: 0',
          'background: #4f46e5',
          'color: #ffffff',
          'font: 600 11px/1.2 system-ui, -apple-system, sans-serif',
          'padding: 3px 6px',
          'border-radius: 4px',
          'white-space: nowrap',
          'max-width: 240px',
          'overflow: hidden',
          'text-overflow: ellipsis',
        ].join(';')
        overlayBox.appendChild(badge)
        document.documentElement.appendChild(overlayBox)
      }
      const badge = overlayBox.firstElementChild as HTMLDivElement
      badge.textContent = `AI: ${label}`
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

  // ------------------------------------------------------------------ Helpers

  function isVisible(el: Element): boolean {
    if (el.closest('[data-ui-test-agent-overlay="true"]')) return false
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false
    }
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 && rect.height <= 0) return false
    return true
  }

  function cleanText(raw: string | null | undefined, max = 100): string {
    const s = (raw || '').replace(/\s+/g, ' ').trim()
    return s.length > max ? `${s.slice(0, max - 1)}…` : s
  }

  function buildSelector(el: Element): string {
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-test-id')
    if (testId) return `[data-testid="${CSS.escape(testId)}"]`
    if (el.id) return `#${CSS.escape(el.id)}`
    const tag = el.tagName.toLowerCase()
    const name = el.getAttribute('name')
    if (name) return `${tag}[name="${CSS.escape(name)}"]`
    const aria = el.getAttribute('aria-label')
    if (aria) return `${tag}[aria-label="${CSS.escape(aria)}"]`
    const cls = Array.from(el.classList).slice(0, 2).map((c) => `.${CSS.escape(c)}`).join('')
    return `${tag}${cls}`
  }

  function accessibleName(el: Element): string {
    const ariaLabel = el.getAttribute('aria-label')
    if (ariaLabel) return cleanText(ariaLabel)

    const labelledBy = el.getAttribute('aria-labelledby')
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || '')
        .join(' ')
      if (parts.trim()) return cleanText(parts)
    }

    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (el.id) {
        const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
        if (label?.textContent?.trim()) return cleanText(label.textContent)
      }
      const wrappingLabel = el.closest('label')
      if (wrappingLabel && !(el instanceof HTMLSelectElement) && wrappingLabel.textContent?.trim()) {
        return cleanText(wrappingLabel.textContent)
      }
      if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')) {
        if (el.value) return cleanText(el.value)
      }
      if ('placeholder' in el && el.placeholder) return cleanText(el.placeholder)
      if (el.name) return cleanText(el.name)
      if (el instanceof HTMLSelectElement) {
        const title = el.getAttribute('title')
        if (title) return cleanText(title)
        return cleanText(el.selectedOptions[0]?.textContent || el.value)
      }
      return ''
    }

    if (el instanceof HTMLImageElement && el.alt) return cleanText(el.alt)

    const title = el.getAttribute('title')
    const text = cleanText(el.textContent)
    if (text) return text
    if (title) return cleanText(title)

    return ''
  }

  function isNativeInteractive(el: Element): boolean {
    const tag = el.tagName.toLowerCase()
    if (['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)) {
      if (tag === 'input' && (el as HTMLInputElement).type === 'hidden') return false
      return true
    }
    const role = (el.getAttribute('role') || '').toLowerCase()
    if (INTERACTIVE_ROLES.has(role)) return true
    if (el.getAttribute('contenteditable') === 'true') return true
    if (
      el.hasAttribute('onclick') ||
      el.hasAttribute('routerlink') ||
      el.hasAttribute('ng-reflect-router-link') ||
      el.hasAttribute('data-bs-toggle') ||
      el.hasAttribute('data-toggle') ||
      el.hasAttribute('aria-haspopup')
    ) {
      return true
    }
    const tabIndex = el.getAttribute('tabindex')
    if (tabIndex !== null && tabIndex !== '-1') return true
    return false
  }

  function isPointerClickable(el: Element, alreadyIndexed: Set<Element>): boolean {
    const tag = el.tagName.toLowerCase()
    if (NON_CLICKABLE_CONTAINERS.has(tag)) return false

    const style = window.getComputedStyle(el)
    if (style.cursor !== 'pointer') return false

    // Skip huge page-level containers
    const rect = el.getBoundingClientRect()
    if (rect.width > window.innerWidth * 0.85 && rect.height > window.innerHeight * 0.7) {
      return false
    }

    // Avoid duplicating children that only inherit cursor:pointer from an already-indexed ancestor
    let parent = el.parentElement
    while (parent) {
      if (alreadyIndexed.has(parent)) return false
      parent = parent.parentElement
    }

    // Require meaningful label/text or compact icon button size
    const label = accessibleName(el)
    if (label && label.length <= 140) {
      // If this is a wrapper div/span containing multiple child blocks with their own pointer cursor,
      // skip the outer wrapper if it has lots of children and let the leaf items be indexed instead.
      const rawTextLen = (el.textContent || '').replace(/\s+/g, ' ').trim().length
      if (rawTextLen > 140) return false
      return true
    }
    if (rect.width >= 10 && rect.height >= 10 && rect.width <= 64 && rect.height <= 64) {
      return true
    }
    return false
  }

  function isClickableCandidate(el: Element): boolean {
    if (isNativeInteractive(el)) return true
    const tag = el.tagName.toLowerCase()
    if (NON_CLICKABLE_CONTAINERS.has(tag)) return false
    return window.getComputedStyle(el).cursor === 'pointer'
  }

  /**
   * Promote a matched leaf text node's element (e.g. <span>HRMS</span>) up to its
   * nearest interactive ancestor (<a/button/li/cursor:pointer>) if that ancestor has
   * essentially the same short label.
   */
  function promoteToClickable(el: Element): Element {
    const ownText = cleanText(el.textContent, 120).toLowerCase()
    let cur: Element | null = el
    let best: Element = el
    for (let depth = 0; depth < 4 && cur; depth++) {
      if (isClickableCandidate(cur)) {
        const curText = cleanText(cur.textContent, 200).toLowerCase()
        if (!ownText || curText.length <= ownText.length + 30) {
          best = cur
        }
      }
      cur = cur.parentElement
    }
    return best
  }

  function findElementByText(query: string, tagFilter?: string): Element | null {
    const target = query.trim().toLowerCase()
    if (!target) return null

    const candidates: Array<{ el: Element; score: number }> = []
    const selector = tagFilter ? tagFilter : '*'
    const nodes = document.querySelectorAll(selector)

    for (const el of nodes) {
      if (!isVisible(el)) continue
      const tag = el.tagName.toLowerCase()
      if (['html', 'body', 'script', 'style', 'noscript'].includes(tag)) continue

      const name = accessibleName(el).toLowerCase()
      const ownText = cleanText(el.textContent, 200).toLowerCase()
      const exactName = name === target
      const exactText = ownText === target
      const includesName = name.includes(target)
      const includesText = ownText.includes(target)

      if (!exactName && !exactText && !includesName && !includesText) continue

      const clickable = isClickableCandidate(el)
      const isLeafLike = el.children.length === 0 || (el.children.length <= 3 && ownText.length <= target.length + 25)

      let score = 0
      if (exactName || exactText) score += 100
      else if (includesName || includesText) score += 40
      if (clickable) score += 50
      if (isLeafLike) score += 25
      // Prefer tighter text matches (avoid picking whole sidebar container over "HRMS" item)
      score -= Math.min(60, Math.floor(Math.max(0, ownText.length - target.length) / 3))

      candidates.push({ el, score })
    }

    if (candidates.length === 0) return null
    candidates.sort((a, b) => b.score - a.score)
    return promoteToClickable(candidates[0].el)
  }

  /**
   * Supports standard CSS selectors PLUS gracefully handles Playwright/jQuery pseudo-selectors
   * like `a:has-text("HRMS")` or `span:contains("HRMS")` if an LLM emits them.
   */
  function querySelectorSmart(rawSelector: string): Element | null {
    const parts = rawSelector.split(',').map((s) => s.trim()).filter(Boolean)
    for (const part of parts) {
      const pseudoMatch = part.match(/^(.*?):(?:has-text|contains)\(\s*["']([^"']+)["']\s*\)$/i)
      if (pseudoMatch) {
        const baseTag = pseudoMatch[1].trim() || undefined
        const textQuery = pseudoMatch[2]
        const found = findElementByText(textQuery, baseTag)
        if (found) return found
        continue
      }
      try {
        const found = document.querySelector(part)
        if (found) return found
      } catch {
        // try next comma-separated alternative
      }
    }
    // If none matched and the whole string wasn't valid CSS, try direct querySelector to surface a clear error
    if (!/:(has-text|contains)\(/i.test(rawSelector)) {
      return document.querySelector(rawSelector)
    }
    return null
  }

  function resolveElement(params: Record<string, unknown>): Element {
    const index = typeof params.index === 'number' ? params.index : undefined
    const text = typeof params.text === 'string' ? params.text.trim() : ''
    const selector = typeof params.selector === 'string' ? params.selector.trim() : ''

    if (index !== undefined) {
      const found = elementMap.get(index)
      if (found && document.contains(found)) return found
      throw new Error(
        `Element [${index}] is no longer present in the DOM. Call get_page_snapshot or find_elements to refresh indices.`,
      )
    }
    if (text) {
      const found = findElementByText(text)
      if (found) return found
      throw new Error(`No visible element found matching text "${text}".`)
    }
    if (selector) {
      const found = querySelectorSmart(selector)
      if (found) return found
      throw new Error(
        `No element matched selector "${selector}". Tip: use click_element with 'text' or call find_elements(query="...").`,
      )
    }
    throw new Error('Provide index, text, or selector.')
  }

  function queryMonitorLogs(clear = false): Promise<MonitorLogs> {
    return new Promise((resolve) => {
      const requestId = `req_${Date.now()}_${Math.random().toString(16).slice(2)}`
      const timer = window.setTimeout(() => {
        window.removeEventListener('message', onMsg)
        resolve({ console: [], network: [] })
      }, 600)

      const onMsg = (event: MessageEvent) => {
        if (event.source !== window) return
        const d = event.data
        if (!d || d.source !== 'ui-test-agent-monitor' || d.type !== 'LOGS_RESULT' || d.requestId !== requestId) {
          return
        }
        window.clearTimeout(timer)
        window.removeEventListener('message', onMsg)
        resolve(d.payload as MonitorLogs)
      }

      window.addEventListener('message', onMsg)
      window.postMessage(
        { source: 'ui-test-agent-content', type: 'GET_LOGS', requestId, clear },
        '*',
      )
    })
  }

  function extractReadableText(maxChars = 6000): string {
    const lines: string[] = []
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement
        if (!parent) return NodeFilter.FILTER_REJECT
        const tag = parent.tagName.toLowerCase()
        if (['script', 'style', 'noscript', 'svg', 'template'].includes(tag)) return NodeFilter.FILTER_REJECT
        if (parent.closest('[data-ui-test-agent-overlay="true"]')) return NodeFilter.FILTER_REJECT
        if (!isVisible(parent)) return NodeFilter.FILTER_REJECT
        return node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
      },
    })
    let total = 0
    let current = walker.nextNode()
    while (current && total < maxChars) {
      const t = (current.textContent || '').replace(/\s+/g, ' ').trim()
      if (t) {
        const parentTag = current.parentElement?.tagName.toLowerCase() || ''
        const prefix = /^h[1-6]$/.test(parentTag) ? `# ${parentTag.toUpperCase()}: ` : ''
        const line = prefix + t
        lines.push(line)
        total += line.length + 1
      }
      current = walker.nextNode()
    }
    return lines.join('\n').slice(0, maxChars)
  }

  function describeElement(el: Element, idx: number): IndexedElementInfo {
    const tag = el.tagName.toLowerCase()
    const role = el.getAttribute('role') || ''
    const type = el instanceof HTMLInputElement || el instanceof HTMLButtonElement ? el.type || '' : ''
    const name = accessibleName(el)
    const text = el instanceof HTMLSelectElement ? '' : cleanText(el.textContent, 80)
    const placeholder =
      el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.placeholder || '' : ''

    let value = ''
    if (el instanceof HTMLInputElement) {
      value = el.type === 'password' ? (el.value ? '••••••' : '') : cleanText(el.value, 80)
    } else if (el instanceof HTMLTextAreaElement) {
      value = cleanText(el.value, 80)
    } else if (el instanceof HTMLSelectElement) {
      value = cleanText(el.selectedOptions[0]?.textContent || el.value, 80)
    }

    const href =
      el instanceof HTMLAnchorElement
        ? cleanText(el.getAttribute('href'), 100)
        : cleanText(el.getAttribute('routerlink') || el.getAttribute('ng-reflect-router-link'), 100)

    const flags: string[] = []
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled')
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
      flags.push(el.checked ? 'checked' : 'unchecked')
    }
    if (el.getAttribute('aria-checked') === 'true') flags.push('checked')
    if ((el as HTMLInputElement).required || el.getAttribute('aria-required') === 'true') flags.push('required')
    if (el.getAttribute('aria-invalid') === 'true') flags.push('invalid')
    if (el.getAttribute('aria-expanded') === 'true') flags.push('expanded')
    if (el.getAttribute('aria-selected') === 'true') flags.push('selected')
    if (el instanceof HTMLInputElement && el.validationMessage) {
      flags.push(`validation:"${cleanText(el.validationMessage, 50)}"`)
    }

    const testId = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || ''
    const selector = buildSelector(el)

    return {
      index: idx,
      tag,
      role,
      type,
      name,
      text: text !== name ? text : '',
      placeholder,
      value,
      href,
      flags,
      testId,
      selector,
    }
  }

  // ------------------------------------------------------------------ Actions

  async function getPageSnapshot(params: Record<string, unknown>) {
    const includeText = params.include_text !== false
    const maxElements = Math.max(10, Math.min(Number(params.max_elements) || 120, 250))

    elementMap.clear()
    nextIndex = 1
    const indexedSet = new Set<Element>()
    const elements: IndexedElementInfo[] = []
    const all = document.querySelectorAll('*')

    for (const el of all) {
      if (elements.length >= maxElements) break
      if (!isVisible(el)) continue
      const interactive = isNativeInteractive(el) || isPointerClickable(el, indexedSet)
      if (!interactive) continue

      const idx = nextIndex++
      elementMap.set(idx, el)
      indexedSet.add(el)
      elements.push(describeElement(el, idx))
    }

    // Collect visible alerts / dialogs / error banners
    const alerts: string[] = []
    const alertEls = document.querySelectorAll(
      '[role="alert"], [role="status"], [role="dialog"], dialog[open], .error, .alert, .toast, [aria-live]',
    )
    for (const a of alertEls) {
      if (!isVisible(a)) continue
      const t = cleanText(a.textContent, 160)
      if (t && !alerts.includes(t)) alerts.push(t)
      if (alerts.length >= 10) break
    }

    const active = document.activeElement
    const activeDesc =
      active && active !== document.body
        ? `<${active.tagName.toLowerCase()}> "${accessibleName(active) || buildSelector(active)}"`
        : ''

    const logs = await queryMonitorLogs(false)

    return {
      url: window.location.href,
      title: document.title,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 2,
      },
      activeElement: activeDesc,
      alerts,
      elements,
      text: includeText ? extractReadableText(6000) : '',
      consoleErrorCount: logs.console.filter((l) => l.level !== 'warn').length,
      networkErrorCount: logs.network.length,
    }
  }

  async function findElements(params: Record<string, unknown>) {
    const query = String(params.query || '').trim().toLowerCase()
    const selector = String(params.selector || '').trim()
    const includeHidden = Boolean(params.include_hidden)
    const maxResults = Math.max(1, Math.min(Number(params.max_results) || 20, 50))

    let pool: Element[] = []
    if (selector) {
      try {
        pool = Array.from(document.querySelectorAll(selector))
      } catch (err) {
        throw new Error(`Invalid CSS selector "${selector}": ${err instanceof Error ? err.message : String(err)}`)
      }
    } else {
      pool = Array.from(document.querySelectorAll('*'))
    }

    const matches: Array<IndexedElementInfo & { visible: boolean; clickable: boolean }> = []
    const seen = new Set<Element>()

    for (const rawEl of pool) {
      if (matches.length >= maxResults) break
      const tag = rawEl.tagName.toLowerCase()
      if (['html', 'body', 'script', 'style', 'noscript'].includes(tag)) continue
      const visible = isVisible(rawEl)
      if (!includeHidden && !visible) continue

      if (query) {
        const name = accessibleName(rawEl).toLowerCase()
        const txt = cleanText(rawEl.textContent, 160).toLowerCase()
        const href = (rawEl.getAttribute('href') || rawEl.getAttribute('routerlink') || '').toLowerCase()
        const id = (rawEl.id || '').toLowerCase()
        const matched = name.includes(query) || txt.includes(query) || href.includes(query) || id.includes(query)
        if (!matched) continue
        // Skip huge ancestors when searching by text (keep tighter elements)
        if (txt.length > query.length + 120 && !name.includes(query) && !href.includes(query)) continue
      }

      const el = query ? promoteToClickable(rawEl) : rawEl
      if (seen.has(el)) continue
      seen.add(el)

      const idx = nextIndex++
      elementMap.set(idx, el)
      const info = describeElement(el, idx)
      matches.push({ ...info, visible: isVisible(el), clickable: isClickableCandidate(el) })
    }

    return { matches }
  }

  /**
   * Mirrors a real browser mouse click: hit-tests the deepest element at the center of `el`
   * so that if `el` is an outer wrapper (e.g. a <td> or <li> with CSS `cursor: pointer`) whose
   * actual JS/Angular/React click handler lives on an inner child (e.g. <div class="calendar-day">),
   * the click fires on the inner element and bubbles naturally up through `el`.
   */
  function resolveHitTarget(el: Element): { target: Element; clientX: number; clientY: number } {
    const rect = el.getBoundingClientRect()
    const clientX = rect.left + rect.width / 2
    const clientY = rect.top + rect.height / 2
    const hit = document.elementFromPoint(clientX, clientY)
    if (hit && el.contains(hit)) {
      // If `el` is a non-native container (e.g. a card div) and its center happens to land on a
      // distinct nested native control (e.g. an inner <button>), keep `el` to avoid clicking the wrong control.
      if (hit !== el && !isNativeInteractive(el) && isNativeInteractive(hit)) {
        return { target: el, clientX, clientY }
      }
      return { target: hit, clientX, clientY }
    }
    return { target: el, clientX, clientY }
  }

  async function clickElement(params: Record<string, unknown>) {
    const el = resolveElement(params)
    const waitAfter = Math.max(0, Math.min(Number(params.wait_after_ms ?? 500), 5000))
    const beforeUrl = window.location.href
    const label = accessibleName(el) || buildSelector(el)

    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' })
    const { target, clientX, clientY } = resolveHitTarget(el)
    flashHighlight(el, `Click "${label}"`)

    const mouseInit: MouseEventInit = { bubbles: true, cancelable: true, view: window, clientX, clientY }

    target.dispatchEvent(new PointerEvent('pointerdown', { ...mouseInit, pointerId: 1, isPrimary: true }))
    target.dispatchEvent(new MouseEvent('mousedown', mouseInit))
    if (target instanceof HTMLElement) {
      target.focus()
    } else if (el instanceof HTMLElement) {
      el.focus()
    }
    target.dispatchEvent(new PointerEvent('pointerup', { ...mouseInit, pointerId: 1, isPrimary: true }))
    target.dispatchEvent(new MouseEvent('mouseup', mouseInit))
    if (target instanceof HTMLElement) {
      target.click()
    } else {
      target.dispatchEvent(new MouseEvent('click', mouseInit))
    }

    if (waitAfter > 0) await sleep(waitAfter)

    return {
      label,
      url: window.location.href,
      urlChanged: window.location.href !== beforeUrl,
      message: `Clicked <${el.tagName.toLowerCase()}> "${label}".`,
    }
  }

  function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (setter) {
      setter.call(el, value)
    } else {
      el.value = value
    }
  }

  async function typeText(params: Record<string, unknown>) {
    const el = resolveElement(params)
    const text = String(params.text ?? '')
    const clear = params.clear !== false
    const pressEnter = Boolean(params.press_enter)
    const label = accessibleName(el) || buildSelector(el)

    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' })
    flashHighlight(el, `Type into "${label}"`)

    if (el instanceof HTMLElement) el.focus()

    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const nextValue = clear ? text : el.value + text
      setNativeValue(el, nextValue)
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else if (el instanceof HTMLElement && el.isContentEditable) {
      el.textContent = clear ? text : (el.textContent || '') + text
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }))
    } else {
      throw new Error(`Element "${label}" (<${el.tagName.toLowerCase()}>) is not an editable text input.`)
    }

    if (pressEnter) {
      const keyInit: KeyboardEventInit = { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }
      el.dispatchEvent(new KeyboardEvent('keydown', keyInit))
      el.dispatchEvent(new KeyboardEvent('keypress', keyInit))
      el.dispatchEvent(new KeyboardEvent('keyup', keyInit))
      if (el instanceof HTMLInputElement && el.form) {
        el.form.requestSubmit()
      }
      await sleep(300)
    }

    const displayVal = el instanceof HTMLInputElement && el.type === 'password' ? '••••••' : text
    return {
      label,
      message: `Typed "${displayVal}" into <${el.tagName.toLowerCase()}> "${label}"${pressEnter ? ' and pressed Enter' : ''}.`,
    }
  }

  async function selectOption(params: Record<string, unknown>) {
    const el = resolveElement(params)
    if (!(el instanceof HTMLSelectElement)) {
      throw new Error(`Element <${el.tagName.toLowerCase()}> is not a <select> dropdown.`)
    }
    const target = String(params.value ?? '').trim()
    const options = Array.from(el.options)
    const match =
      options.find((o) => o.value === target) ||
      options.find((o) => (o.textContent || '').trim().toLowerCase() === target.toLowerCase()) ||
      options.find((o) => (o.textContent || '').toLowerCase().includes(target.toLowerCase()))

    if (!match) {
      const available = options.map((o) => `${o.textContent?.trim()} (${o.value})`).join(', ')
      throw new Error(`Option "${target}" not found. Available options: ${available}`)
    }

    el.scrollIntoView({ behavior: 'instant', block: 'center' })
    flashHighlight(el, `Select "${match.textContent?.trim()}"`)
    el.value = match.value
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return {
      value: match.value,
      label: match.textContent?.trim() || match.value,
      message: `Selected option "${match.textContent?.trim()}" (value="${match.value}").`,
    }
  }

  async function pressKey(params: Record<string, unknown>) {
    const key = String(params.key || '')
    const target = document.activeElement || document.body
    const init: KeyboardEventInit = { key, bubbles: true, cancelable: true }
    target.dispatchEvent(new KeyboardEvent('keydown', init))
    target.dispatchEvent(new KeyboardEvent('keypress', init))
    target.dispatchEvent(new KeyboardEvent('keyup', init))
    await sleep(150)
    return { message: `Pressed "${key}" on <${target.tagName.toLowerCase()}>.` }
  }

  async function hoverElement(params: Record<string, unknown>) {
    const el = resolveElement(params)
    const label = accessibleName(el) || buildSelector(el)
    el.scrollIntoView({ behavior: 'instant', block: 'center' })
    const { target, clientX, clientY } = resolveHitTarget(el)
    flashHighlight(el, `Hover "${label}"`)
    const init: MouseEventInit = {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
    }
    target.dispatchEvent(new PointerEvent('pointerenter', init))
    target.dispatchEvent(new PointerEvent('pointerover', init))
    target.dispatchEvent(new MouseEvent('mouseenter', init))
    target.dispatchEvent(new MouseEvent('mouseover', init))
    await sleep(250)
    return { label, message: `Hovered over <${el.tagName.toLowerCase()}> "${label}".` }
  }

  async function scrollPage(params: Record<string, unknown>) {
    if (typeof params.index === 'number') {
      const el = resolveElement(params)
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      await sleep(300)
      return {
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
        message: `Scrolled element [${params.index}] into view (scrollY=${Math.round(window.scrollY)}px).`,
      }
    }
    const direction = String(params.direction || 'down')
    const amount = Number(params.amount) || 600
    if (direction === 'top') window.scrollTo({ top: 0, behavior: 'instant' })
    else if (direction === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' })
    else if (direction === 'up') window.scrollBy({ top: -amount, behavior: 'instant' })
    else window.scrollBy({ top: amount, behavior: 'instant' })
    await sleep(200)
    return {
      scrollY: Math.round(window.scrollY),
      scrollHeight: document.documentElement.scrollHeight,
      message: `Scrolled ${direction}. Now at scrollY=${Math.round(window.scrollY)}/${document.documentElement.scrollHeight}px.`,
    }
  }

  async function waitFor(params: Record<string, unknown>) {
    const text = String(params.text || '').trim().toLowerCase()
    const selector = String(params.selector || '').trim()
    const timeoutMs = Math.max(200, Math.min(Number(params.timeout_ms) || 5000, 20000))

    if (!text && !selector) {
      await sleep(timeoutMs)
      return { found: true, message: `Waited ${timeoutMs}ms.` }
    }

    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (selector) {
        const el = querySelectorSmart(selector)
        if (el && isVisible(el)) {
          return { found: true, message: `Selector "${selector}" appeared after ${Date.now() - start}ms.` }
        }
      }
      if (text) {
        const bodyText = (document.body?.innerText || '').toLowerCase()
        if (bodyText.includes(text)) {
          return { found: true, message: `Text "${params.text}" appeared after ${Date.now() - start}ms.` }
        }
      }
      await sleep(200)
    }
    return {
      found: false,
      message: `Timed out after ${timeoutMs}ms waiting for ${selector ? `selector "${selector}"` : `text "${params.text}"`}.`,
    }
  }

  async function inspectElement(params: Record<string, unknown>) {
    const el = resolveElement(params)
    const label = accessibleName(el) || buildSelector(el)
    flashHighlight(el, `Inspect "${label}"`)

    const rect = el.getBoundingClientRect()
    const style = window.getComputedStyle(el)
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const topEl =
      cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight
        ? document.elementFromPoint(cx, cy)
        : null
    const occluded = Boolean(topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el))

    const attrs: Record<string, string> = {}
    for (const attr of Array.from(el.attributes).slice(0, 20)) {
      attrs[attr.name] = attr.value.slice(0, 120)
    }

    const validation =
      el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
        ? {
            valid: el.validity.valid,
            validationMessage: el.validationMessage,
            valueMissing: el.validity.valueMissing,
            typeMismatch: el.validity.typeMismatch,
          }
        : null

    return {
      selector: buildSelector(el),
      tag: el.tagName.toLowerCase(),
      accessibleName: label,
      text: cleanText(el.textContent, 300),
      visible: isVisible(el),
      inViewport:
        rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth,
      occludedByOtherElement: occluded,
      occludedBy: occluded && topEl ? buildSelector(topEl) : null,
      textOverflowClipped:
        el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 2 && style.overflowX !== 'visible',
      boundingBox: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      styles: {
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity,
        cursor: style.cursor,
        color: style.color,
        backgroundColor: style.backgroundColor,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        zIndex: style.zIndex,
        pointerEvents: style.pointerEvents,
        overflow: style.overflow,
      },
      validation,
      attributes: attrs,
    }
  }

  async function checkLayoutAndA11y() {
    const issues: Array<{ severity: string; category: string; message: string; selector?: string }> = []

    if (document.documentElement.scrollWidth > window.innerWidth + 2) {
      issues.push({
        severity: 'major',
        category: 'layout',
        message: `Page has horizontal overflow (scrollWidth=${document.documentElement.scrollWidth}px > viewport=${window.innerWidth}px).`,
      })
    }

    for (const img of document.querySelectorAll('img')) {
      if (!isVisible(img)) continue
      const sel = buildSelector(img)
      if (img.complete && img.naturalWidth === 0) {
        issues.push({
          severity: 'major',
          category: 'broken-image',
          message: `Broken image failed to load (src="${cleanText(img.getAttribute('src'), 100)}").`,
          selector: sel,
        })
      }
      if (!img.hasAttribute('alt')) {
        issues.push({
          severity: 'minor',
          category: 'accessibility',
          message: `Image is missing an alt attribute (src="${cleanText(img.getAttribute('src'), 80)}").`,
          selector: sel,
        })
      }
    }

    let overflowCount = 0
    for (const el of document.querySelectorAll('body *')) {
      if (overflowCount >= 8) break
      if (!isVisible(el)) continue
      const r = el.getBoundingClientRect()
      if (r.right > window.innerWidth + 4 && r.width > 0) {
        issues.push({
          severity: 'minor',
          category: 'overflow',
          message: `Element extends ${Math.round(r.right - window.innerWidth)}px past the right edge of the viewport.`,
          selector: buildSelector(el),
        })
        overflowCount++
      }
    }

    let unlabeledCount = 0
    for (const el of document.querySelectorAll('button, a, input, select, textarea')) {
      if (!isVisible(el)) continue
      if (el instanceof HTMLInputElement && el.type === 'hidden') continue
      const name = accessibleName(el)
      if (!name && unlabeledCount < 10) {
        issues.push({
          severity: 'minor',
          category: 'accessibility',
          message: `Interactive <${el.tagName.toLowerCase()}> has no accessible label or visible text.`,
          selector: buildSelector(el),
        })
        unlabeledCount++
      }
      if (el instanceof HTMLAnchorElement) {
        const href = (el.getAttribute('href') || '').trim()
        if (!href || href === '#' || href.toLowerCase().startsWith('javascript:')) {
          issues.push({
            severity: 'minor',
            category: 'link',
            message: `Link "${name || '(unnamed)'}" has placeholder/empty href="${href}".`,
            selector: buildSelector(el),
          })
        }
      }
    }

    const seenIds = new Map<string, number>()
    for (const el of document.querySelectorAll('[id]')) {
      if (!el.id) continue
      seenIds.set(el.id, (seenIds.get(el.id) || 0) + 1)
    }
    for (const [id, count] of seenIds) {
      if (count > 1) {
        issues.push({
          severity: 'minor',
          category: 'dom',
          message: `Duplicate element id="${id}" found ${count} times.`,
          selector: `#${CSS.escape(id)}`,
        })
      }
    }

    return { issues: issues.slice(0, 40) }
  }

  async function getConsoleAndNetworkErrors(params: Record<string, unknown>) {
    const clear = Boolean(params.clear)
    return await queryMonitorLogs(clear)
  }

  // ------------------------------------------------------------------ Dispatcher

  chrome.runtime.onMessage.addListener((message: ActionMessage, _sender, sendResponse) => {
    if (!message || message.type !== 'UI_TEST_AGENT_ACTION') return false

    const run = async () => {
      const { action, params = {} } = message
      switch (action) {
        case 'get_page_snapshot':
          return await getPageSnapshot(params)
        case 'find_elements':
          return await findElements(params)
        case 'click_element':
          return await clickElement(params)
        case 'type_text':
          return await typeText(params)
        case 'select_option':
          return await selectOption(params)
        case 'press_key':
          return await pressKey(params)
        case 'hover_element':
          return await hoverElement(params)
        case 'scroll_page':
          return await scrollPage(params)
        case 'wait_for':
          return await waitFor(params)
        case 'inspect_element':
          return await inspectElement(params)
        case 'check_layout_and_a11y':
          return await checkLayoutAndA11y()
        case 'get_console_and_network_errors':
          return await getConsoleAndNetworkErrors(params)
        default:
          throw new Error(`Unknown content script action: ${action}`)
      }
    }

    run()
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))

    return true
  })
})()
