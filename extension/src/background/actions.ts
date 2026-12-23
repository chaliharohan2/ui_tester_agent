/** Browser actions requested by the backend, executed against the session's current tab. */
import type { TargetInfo } from '../content/shared'
import { charStroke, parseKey, type KeyStroke } from './keys'
import { attach, cdp, cdpListeners, DialogOpenError, type NetworkEntry, Session, TabState } from './session'

type Params = Record<string, unknown>
interface Reply<T> {
  ok: boolean
  data?: T
  error?: string
  token?: string
}
interface FrameRef {
  frameId: number
  parentFrameId: number
  url: string
}
interface Point {
  x: number
  y: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function isRestrictedUrl(url?: string): boolean {
  return !url || /^(chrome|chrome-extension|edge|brave|devtools|about|view-source):/.test(url) && url !== 'about:blank'
    || /^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/.test(url)
}

// ------------------------------------------------------------------ Talking to frames

async function inject(tabId: number, frameId: number) {
  const target = { tabId, frameIds: [frameId] }
  await chrome.scripting.executeScript({ target, files: ['page_monitor.js'], world: 'MAIN' }).catch(() => {})
  await chrome.scripting.executeScript({ target, files: ['content.js'] })
}

async function askFrame<T>(tab: TabState, frameId: number, action: string, params: Params = {}): Promise<{ data: T; token: string }> {
  const message = { type: 'UI_TEST_AGENT_ACTION', action, params }
  const send = () => chrome.tabs.sendMessage(tab.tabId, message, { frameId }) as Promise<Reply<T> | undefined>
  const reply = await tab.unlessDialog(
    send().catch(async (err) => {
      if (!/Receiving end does not exist|Could not establish/i.test(errorText(err))) throw err
      await inject(tab.tabId, frameId)
      return send()
    }),
  )
  if (!reply) throw new Error('The page did not answer (it may be navigating). Try again.')
  if (!reply.ok) throw new Error(reply.error || `Action ${action} failed.`)
  return { data: reply.data as T, token: reply.token ?? '' }
}

/** Visible frames, main frame first. `unreadable` lists frames whose content cannot be inspected. */
async function listFrames(tab: TabState): Promise<{ frames: FrameRef[]; unreadable: string[] }> {
  const all = (await chrome.webNavigation.getAllFrames({ tabId: tab.tabId })) ?? []
  const main: FrameRef = { frameId: 0, parentFrameId: -1, url: all.find((f) => f.frameId === 0)?.url ?? '' }
  const frames = [main]
  const unreadable: string[] = []
  const children = all.filter((f) => f.frameId !== 0).slice(0, 25)
  await Promise.all(
    children.map(async (f) => {
      try {
        const offset = await tab.unlessDialog(Promise.race([frameOffset(tab, f, all), sleep(3000).then(() => null)]))
        if (offset) frames.push({ frameId: f.frameId, parentFrameId: f.parentFrameId, url: f.url })
      } catch (err) {
        if (err instanceof DialogOpenError) throw err
        if (!/^(about:blank|)$/.test(f.url)) unreadable.push(f.url)
      }
    }),
  )
  frames.sort((a, b) => a.frameId - b.frameId)
  return { frames, unreadable }
}

/** Offset of a frame's viewport inside the top-level viewport; null when the frame is not visible. */
async function frameOffset(tab: TabState, frame: FrameRef | { frameId: number; parentFrameId: number }, all?: FrameRef[] | chrome.webNavigation.GetAllFrameResultDetails[]): Promise<{ x: number; y: number; scale: number } | null> {
  let x = 0
  let y = 0
  let scale = 1
  let cur: { frameId: number; parentFrameId: number } | undefined = frame
  const list = all ?? (await chrome.webNavigation.getAllFrames({ tabId: tab.tabId })) ?? []
  while (cur && cur.frameId !== 0) {
    const nonce = `${Date.now()}_${Math.random().toString(36).slice(2)}`
    await askFrame(tab, cur.parentFrameId, 'ping')
    await askFrame(tab, cur.frameId, 'ping')
    const located = askFrame<{ x: number; y: number; scale: number; visible: boolean }>(tab, cur.parentFrameId, 'locate_child_frame', { nonce })
    located.catch(() => {})
    await askFrame(tab, cur.frameId, 'announce_frame', { nonce })
    const { data } = await located
    if (!data.visible) return null
    x = data.x + x * data.scale
    y = data.y + y * data.scale
    scale *= data.scale
    const parentId: number = cur.parentFrameId
    cur = list.find((f) => f.frameId === parentId)
  }
  return { x, y, scale }
}

async function toPagePoint(tab: TabState, frameId: number, p: Point): Promise<Point> {
  if (frameId === 0) return p
  const all = (await chrome.webNavigation.getAllFrames({ tabId: tab.tabId })) ?? []
  const frame = all.find((f) => f.frameId === frameId)
  const offset = frame && (await frameOffset(tab, frame, all))
  if (!offset) throw new Error('The embedded frame holding this element is not visible.')
  return { x: offset.x + p.x * offset.scale, y: offset.y + p.y * offset.scale }
}

// ------------------------------------------------------------------ Resolving targets

interface Located {
  index: number
  frameId: number
  token: string
  local: number
  ties: number
}

async function locate(tab: TabState, params: Params): Promise<Located> {
  if (typeof params.index === 'number') return { index: params.index, ties: 0, ...tab.ref(params.index) }
  const { frames } = await listFrames(tab)
  const query = { text: params.text, selector: params.selector }
  let invalid = ''
  const hits = await Promise.all(
    frames.map(async (f) => {
      try {
        const { data, token } = await askFrame<{ local: number; score: number; ties: number } | null>(tab, f.frameId, 'resolve', query)
        return data ? { ...data, frameId: f.frameId, token } : null
      } catch (err) {
        if (err instanceof DialogOpenError) throw err
        invalid ||= errorText(err)
        return null
      }
    }),
  )
  const best = hits.filter((h) => h !== null).sort((a, b) => b.score - a.score)[0]
  if (best) return { ...best, index: tab.indexFor(best.frameId, best.token, best.local) }
  if (invalid) throw new Error(invalid)
  throw new Error(
    params.text
      ? `Nothing visible on the page matches the text "${params.text}". Check the exact label with find_elements, scroll, or wait for it.`
      : `No element matches selector "${params.selector}". Use 'text' or find_elements(query="...").`,
  )
}

const asParams = (t: { token: string; local: number }) => ({ token: t.token, local: t.local })

// ------------------------------------------------------------------ Real input

async function mouse(tab: TabState, type: string, p: Point, extra: Params = {}) {
  tab.mouse = p
  await tab.unlessDialog(cdp(tab, 'Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra }))
}

const INPUT_BLOCKED =
  'the browser is not passing any mouse or keyboard input to the page. A browser message outside the page is probably open ' +
  '(for example Chrome\'s "Change your password" data breach warning). This is NOT a bug of the website: do not report it as one. ' +
  'Use ask_user to ask the user to close that browser message, then try again.'

async function inputCount(tab: TabState, frameIds: number[]): Promise<number | null> {
  try {
    const counts = await Promise.all(frameIds.map((f) => askFrame<number>(tab, f, 'input_count')))
    return counts.reduce((sum, c) => sum + c.data, 0)
  } catch (err) {
    if (err instanceof DialogOpenError) throw err
    return null
  }
}

/** Throws if no input arrived in these frames since `before`. A frame that went away proves input arrived. */
async function requireInput(tab: TabState, frameIds: number[], before: number | null, what: string) {
  if (before === null) return
  for (const wait of [0, 100, 300, 600]) {
    await sleep(wait)
    const now = await inputCount(tab, frameIds)
    if (now === null || now !== before) return
  }
  throw new Error(`${what}: ${INPUT_BLOCKED}`)
}

/**
 * Move the mouse onto an element and return where it is afterwards. Moving can itself shift the page
 * (a hover menu elsewhere collapses), and clicking the old spot would hit something else.
 */
async function moveOnto(tab: TabState, target: { frameId: number; token: string; local: number }, first: Point): Promise<Point> {
  let point = first
  const before = await inputCount(tab, [target.frameId])
  // Arrive from a neighbouring pixel: a move to where the mouse already is would raise no event.
  await mouse(tab, 'mouseMoved', { x: first.x + 1, y: first.y })
  await mouse(tab, 'mouseMoved', first)
  await sleep(40)
  await requireInput(tab, [target.frameId], before, 'Not done')
  for (let i = 0; i < 4; i++) {
    await mouse(tab, 'mouseMoved', point)
    await sleep(40)
    const again = await askFrame<Point>(tab, target.frameId, 'prepare_click', { ...asParams(target), kind: 'hover' }).catch((err) => {
      if (err instanceof DialogOpenError) throw err
      return null // Something the hover revealed now covers it; click there, as a user would.
    })
    if (!again) return point
    const now = await toPagePoint(tab, target.frameId, again.data)
    if (Math.abs(now.x - point.x) < 2 && Math.abs(now.y - point.y) < 2) return point
    point = now
  }
  return point
}

/** Click at a point the mouse is already over. */
async function pressAt(tab: TabState, p: Point, button: 'left' | 'right' = 'left', count = 1) {
  for (let n = 1; n <= count; n++) {
    await mouse(tab, 'mousePressed', p, { button, buttons: button === 'left' ? 1 : 2, clickCount: n })
    await mouse(tab, 'mouseReleased', p, { button, clickCount: n })
  }
}

async function pressStroke(tab: TabState, k: KeyStroke) {
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.modifiers }
  await tab.unlessDialog(
    cdp(tab, 'Input.dispatchKeyEvent', { ...base, type: k.text ? 'keyDown' : 'rawKeyDown', ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}), ...(k.commands.length ? { commands: k.commands } : {}) }),
  )
  await tab.unlessDialog(cdp(tab, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' }))
}

const selectAllKey = async () => ((await chrome.runtime.getPlatformInfo()).os === 'mac' ? 'Meta+a' : 'Control+a')

// ------------------------------------------------------------------ Reporting what an action did

interface Changes {
  /** Form fields whose value changed. */
  fields?: Array<{ local: number; name: string; from: string; to: string }>
  navigated?: boolean
  url?: string
  title?: string
  urlChanged?: boolean
  newText?: string[]
  moreNewText?: number
  vanished?: string[]
  opened?: string[]
  closed?: number
  removed?: number
}

function dialogNotice(tab: TabState): string {
  const d = tab.dialog!
  return (
    `A JavaScript ${d.type} dialog is open and blocks the page: "${d.message}". ` +
    `Nothing else works until you call handle_dialog (accept=true for OK, accept=false for Cancel).`
  )
}

async function waitWhileLoading(tab: TabState, timeoutMs = 15_000): Promise<chrome.tabs.Tab> {
  const until = Date.now() + timeoutMs
  let info = await chrome.tabs.get(tab.tabId)
  while (info.status === 'loading' && Date.now() < until && !tab.dialog) {
    await sleep(100)
    info = await chrome.tabs.get(tab.tabId)
  }
  return info
}

/** Run an input action and describe its visible effect, so the model does not have to guess. */
async function observed(session: Session, tab: TabState, frameId: number, waitMs: number, act: () => Promise<void>, ownField?: number): Promise<{ effect: string; url: string; urlChanged: boolean }> {
  const watched = Array.from(new Set([0, frameId]))
  const urlBefore = (await chrome.tabs.get(tab.tabId)).url ?? ''
  const netBefore = tab.network.length ? tab.network[tab.network.length - 1].ts : 0
  const seenNet = new Set(tab.network)
  session.newTabs = []
  await Promise.all(watched.map((f) => askFrame(tab, f, 'baseline').catch((e) => { if (e instanceof DialogOpenError) throw e })))
  const notes: string[] = []
  try {
    await act()
    const results = await Promise.all(
      watched.map((f) => askFrame<Changes>(tab, f, 'changes', { wait_ms: waitMs }).then((r) => r.data).catch((e) => { if (e instanceof DialogOpenError) throw e; return { navigated: true } as Changes })),
    )
    const info = await waitWhileLoading(tab)
    if (results[0].navigated) notes.push(`The page loaded: ${info.url} (title "${info.title}").`)
    else if (info.url !== urlBefore) notes.push(`URL is now ${info.url}.`)
    results.forEach((c, i) => {
      // The field being typed into or chosen from is reported by the action itself.
      const others = (c.fields ?? []).filter((f) => !(watched[i] === frameId && f.local === ownField))
      if (others.length) {
        const list = others.map((f) => `"${f.name}" changed from "${f.from}" to "${f.to}"`).join('; ')
        notes.push(ownField === undefined ? `Field ${list}.` : `SIDE EFFECT on other field(s): ${list}. Check whether that is intended.`)
      }
    })
    for (const c of results) {
      if (c.opened?.length) notes.push(`Opened popup/dialog: ${c.opened.map((t) => `"${t}"`).join(', ')}.`)
      if (c.closed) notes.push(`${c.closed} popup/dialog closed.`)
      if (c.vanished?.length) notes.push(`Message shown briefly, already gone: ${c.vanished.map((t) => `"${t.slice(0, 160)}"`).join(' | ')}.`)
      if (c.newText?.length) notes.push(`New text: ${c.newText.map((t) => t.slice(0, 160)).join(' | ')}${c.moreNewText ? ` … (+${c.moreNewText} more lines)` : ''}.`)
      else if (c.removed) notes.push(`${c.removed} line(s) of text disappeared.`)
    }
  } catch (err) {
    if (!(err instanceof DialogOpenError)) throw err
    notes.push(dialogNotice(tab))
  }
  const failures = tab.network.filter((n) => n.ts >= netBefore && !seenNet.has(n))
  if (failures.length) notes.push(`${failures.length} failed request(s): ${failures.slice(0, 3).map((n) => `${n.method} ${n.url.slice(0, 120)} -> ${n.status} ${n.error}`.trim()).join('; ')}.`)
  if (session.newTabs.length) {
    await sleep(400)
    for (const id of session.newTabs) {
      const t = await chrome.tabs.get(id).catch(() => null)
      if (t) notes.push(`Opened a new browser tab [tab ${id}]: ${t.pendingUrl || t.url || 'loading'}. Use switch_tab(tab_id=${id}) to test it.`)
    }
  }
  const url = (await chrome.tabs.get(tab.tabId).catch(() => null))?.url ?? ''
  return { effect: notes.join(' ') || 'Nothing visible changed on the page.', url, urlChanged: url !== urlBefore }
}

// ------------------------------------------------------------------ Actions

type Handler = (session: Session, tab: TabState, params: Params) => Promise<unknown>

async function clickElement(session: Session, tab: TabState, params: Params) {
  const at = await locate(tab, params)
  const { data } = await askFrame<Point & { label: string; tag: string }>(tab, at.frameId, 'prepare_click', { ...asParams(at), expect_label: params.expect_label })
  const point = await toPagePoint(tab, at.frameId, data)
  const button = params.button === 'right' ? 'right' : 'left'
  const count = Number(params.click_count) === 2 ? 2 : 1
  const wait = Math.max(0, Math.min(Number(params.wait_after_ms ?? 700), 5000))
  const result = await observed(session, tab, at.frameId, wait, async () => pressAt(tab, await moveOnto(tab, at, point), button, count))
  const verb = button === 'right' ? 'Right-clicked' : count === 2 ? 'Double-clicked' : 'Clicked'
  const ties = at.ties ? ` Note: ${at.ties} other element(s) match "${params.text}" equally well; this was [${at.index}], the first. Use an [index] to pick another.` : ''
  return { label: data.label, url: result.url, urlChanged: result.urlChanged, message: `${verb} [${at.index}] <${data.tag}> "${data.label}". ${result.effect}${ties}` }
}

async function typeText(session: Session, tab: TabState, params: Params) {
  const at = await locate(tab, { index: params.index, selector: params.selector })
  const text = String(params.text ?? '')
  const clear = params.clear !== false
  const { data: plan } = await askFrame<{ local: number; label: string; mode: string; editor: boolean; type: string }>(tab, at.frameId, 'prepare_type', { ...asParams(at), text })
  const field = { token: at.token, local: plan.local }
  const secret = plan.type === 'password'
  const shown = secret ? '••••••' : text

  const result = await observed(session, tab, at.frameId, params.press_enter ? 800 : 200, async () => {
    if (plan.mode === 'value') {
      await askFrame(tab, at.frameId, 'set_value', { ...field, text })
    } else {
      const { data: point } = await askFrame<Point>(tab, at.frameId, 'prepare_click', field)
      await pressAt(tab, await moveOnto(tab, { ...at, local: plan.local }, await toPagePoint(tab, at.frameId, point)))
      const { data: focus } = await askFrame<{ selected: boolean; empty: boolean }>(tab, at.frameId, 'focus_field', { ...field, clear, editor: plan.editor })
      if (clear) {
        if (!focus.selected) await pressStroke(tab, parseKey(await selectAllKey()))
        if (!focus.empty) await pressStroke(tab, parseKey('Backspace'))
      } else {
        await pressStroke(tab, parseKey('Control+End')).catch(() => {})
      }
      // Real key presses for normal fields; one insertion for editors and long text, where
      // auto-indent and auto-closing brackets would otherwise alter what was typed.
      if (plan.editor || text.length > 300) {
        if (text) await tab.unlessDialog(cdp(tab, 'Input.insertText', { text }))
      } else {
        for (const ch of text) {
          const stroke = charStroke(ch)
          if (stroke.vk) await pressStroke(tab, ch === '\n' ? { ...stroke, modifiers: 8 } : stroke)
          else await tab.unlessDialog(cdp(tab, 'Input.insertText', { text: ch }))
        }
      }
    }
    if (params.press_enter) await pressStroke(tab, parseKey('Enter'))
  }, plan.local)

  let check = ''
  if (!tab.dialog) {
    const read = await askFrame<{ value: string; maxLength?: number; validation?: string; editor: boolean }>(tab, at.frameId, 'read_field', field).catch(() => null)
    if (read) {
      const squeeze = (s: string) => s.replace(/\s+/g, '')
      const { value, maxLength = -1 } = read.data
      const matches = clear && !read.data.editor ? squeeze(value) === squeeze(text) : squeeze(value).includes(squeeze(text))
      const now = secret ? `${value.length} hidden characters` : `"${value.slice(0, 200)}"`
      if (matches) check = read.data.editor ? ` The editor now shows ${now}.` : ''
      else if (params.press_enter && !value) check = ' The field was cleared after Enter.'
      else if (maxLength > 0 && value.length === maxLength) check = ` WARNING: the field stopped at its limit of ${maxLength} characters and holds ${now}.`
      else check = ` WARNING: the field does NOT contain what was typed. It holds ${now}. Other fields may have changed; check with a snapshot.`
    }
  }
  const effect = result.effect === 'Nothing visible changed on the page.' ? '' : ` ${result.effect}`
  return { label: plan.label, message: `Typed "${shown}" into [${at.index}] "${plan.label}"${params.press_enter ? ' and pressed Enter' : ''}.${check}${effect}` }
}

async function dragElement(session: Session, tab: TabState, params: Params) {
  const from = await locate(tab, { index: params.from_index })
  const to = await locate(tab, { index: params.to_index })
  const start = (await askFrame<Point & { label: string }>(tab, from.frameId, 'prepare_click', { ...asParams(from), kind: 'hover' })).data
  const a = await toPagePoint(tab, from.frameId, start)
  let dragData: unknown = null
  const listener = (tabId: number, method: string, p: any) => {
    if (tabId === tab.tabId && method === 'Input.dragIntercepted') dragData = p.data
  }
  cdpListeners.add(listener)
  try {
    await cdp(tab, 'Input.setInterceptDrags', { enabled: true })
    let endLabel = ''
    const result = await observed(session, tab, from.frameId, 700, async () => {
      await moveOnto(tab, from, a)
      await mouse(tab, 'mousePressed', a, { button: 'left', buttons: 1, clickCount: 1 })
      await mouse(tab, 'mouseMoved', { x: a.x + 6, y: a.y + 6 }, { button: 'left', buttons: 1 })
      await sleep(80)
      const end = (await askFrame<Point & { label: string }>(tab, to.frameId, 'prepare_click', { ...asParams(to), kind: 'hover' })).data
      endLabel = end.label
      const b = await toPagePoint(tab, to.frameId, end)
      for (let i = 1; i <= 8; i++) {
        await mouse(tab, 'mouseMoved', { x: a.x + ((b.x - a.x) * i) / 8, y: a.y + ((b.y - a.y) * i) / 8 }, { button: 'left', buttons: 1 })
        await sleep(20)
      }
      await sleep(80)
      if (dragData) for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp(tab, 'Input.dispatchDragEvent', { type, x: b.x, y: b.y, data: dragData })
      await mouse(tab, 'mouseReleased', b, { button: 'left', clickCount: 1 })
    })
    return { message: `Dragged "${start.label}" onto "${endLabel}". ${result.effect}` }
  } finally {
    cdpListeners.delete(listener)
    await cdp(tab, 'Input.setInterceptDrags', { enabled: false }).catch(() => {})
  }
}

function dedupeNetwork(tab: TabState, monitor: Array<{ method: string; url: string; status: number | string; error: string; ts: number }>, pageUrl: string): NetworkEntry[] {
  const out = [...tab.network]
  const seen = new Set(out.map((n) => `${n.method} ${n.url}`))
  for (const m of monitor) {
    let url = m.url
    try {
      url = new URL(m.url, pageUrl).href
    } catch {
      // keep as is
    }
    if (!seen.has(`${m.method} ${url}`)) out.push({ ...m, url, kind: 'Fetch' })
  }
  return out.sort((a, b) => a.ts - b.ts)
}

async function snapshot(session: Session, tab: TabState, params: Params) {
  const { frames, unreadable } = await listFrames(tab)
  const parts = await Promise.all(
    frames.map((f) => askFrame<any>(tab, f.frameId, 'snapshot', params).then((r) => ({ f, ...r })).catch((err) => { if (err instanceof DialogOpenError || f.frameId === 0) throw err; unreadable.push(f.url); return null })),
  )
  const good = parts.filter((p) => p !== null)
  const main = good[0].data
  const max = Math.max(10, Math.min(Number(params.max_elements) || 200, 500))
  const all = good.flatMap((p) =>
    p.data.elements.map((e: any) => ({ ...e, frame: p.f.frameId ? p.f.url : '', zone: p.f.frameId && e.zone === 'page' ? 'page' : e.zone, frameId: p.f.frameId, token: p.token })),
  )
  // What the user can act on right now comes first, so a cut-off list never hides an open dialog.
  const rank: Record<string, number> = { popup: 0, view: 1, page: 2 }
  const ordered = all.map((e, i) => [e, i] as const).sort((a, b) => rank[a[0].zone] - rank[b[0].zone] || a[1] - b[1]).map(([e]) => e)
  const kept = ordered.slice(0, max).map(({ frameId, token, local, ...e }) => ({ ...e, index: tab.indexFor(frameId, token, local) }))
  const others = await Promise.all(
    Array.from(session.tabs.keys()).map(async (id) => {
      const t = await chrome.tabs.get(id).catch(() => null)
      return t ? { id, url: t.url || t.pendingUrl || '', title: t.title || '', current: id === session.current } : null
    }),
  )
  return {
    ...main,
    elements: kept,
    total: good.reduce((n, p) => n + p.data.total, 0),
    popups: good.flatMap((p) => p.data.popups),
    alerts: good.flatMap((p) => p.data.alerts),
    frames: good.slice(1).map((p) => ({ url: p.f.url, text: p.data.text.slice(0, 2500) })),
    unreadableFrames: unreadable,
    openTabs: others.filter((t) => t !== null),
    networkErrorCount: dedupeNetwork(tab, main.monitorNetwork, main.url).length,
  }
}

async function findElements(tab: TabState, params: Params) {
  const { frames } = await listFrames(tab)
  let invalid = ''
  const found = await Promise.all(
    frames.map(async (f) => {
      try {
        const { data, token } = await askFrame<{ matches: any[]; total: number }>(tab, f.frameId, 'find', params)
        return { total: data.total, matches: data.matches.map(({ local, ...m }) => ({ ...m, frame: f.frameId ? f.url : '', index: tab.indexFor(f.frameId, token, local) })) }
      } catch (err) {
        if (err instanceof DialogOpenError) throw err
        invalid ||= errorText(err)
        return { total: 0, matches: [] }
      }
    }),
  )
  if (invalid && !found.some((f) => f.total)) throw new Error(invalid)
  return { matches: found.flatMap((f) => f.matches).slice(0, Number(params.max_results) || 20), total: found.reduce((n, f) => n + f.total, 0) }
}

async function navigate(tab: TabState, start: () => Promise<unknown>) {
  const from = tab.network.length ? tab.network[tab.network.length - 1] : null
  await tab.unlessDialog(start())
  await sleep(150)
  const info = await waitWhileLoading(tab, 30_000)
  if (tab.dialog) return { url: info.url, title: info.title, note: dialogNotice(tab) }
  const recent = from ? tab.network.slice(tab.network.indexOf(from) + 1) : tab.network
  const failed = recent.find((n) => n.kind === 'Document')
  return {
    url: info.url || '',
    title: info.title || '',
    note: failed && typeof failed.status === 'number' ? `The server answered ${failed.status} for this address. Some apps still show a working page; check with a snapshot.` :
      failed ? `The page itself failed to load: ${failed.error || failed.status}.` : info.status === 'loading' ? 'The page is still loading after 30s.' : '',
  }
}

async function screenshot(tab: TabState) {
  const info = await chrome.tabs.get(tab.tabId)
  const viaDebugger = cdp<{ data: string }>(tab, 'Page.captureScreenshot', { format: 'jpeg', quality: 75 }).then((r) => `data:image/jpeg;base64,${r.data}`)
  let dataUrl = await tab.unlessDialog(Promise.race([viaDebugger, sleep(8000).then(() => '')])).catch((e) => { if (e instanceof DialogOpenError) throw e; return '' })
  // The window-level API photographs whatever tab is in front, so only use it when that is our tab.
  if (!dataUrl && info.active) dataUrl = await chrome.tabs.captureVisibleTab(info.windowId, { format: 'jpeg', quality: 75 })
  if (!dataUrl) throw new Error('Could not capture the tested tab. Bring it to the front and try again.')
  return { dataUrl, url: info.url || '', title: info.title || '' }
}

/** Element about to be acted on (or the focused one), for the backend's safety check. */
async function describeTarget(tab: TabState, params: Params): Promise<Partial<TargetInfo> & { index?: number; ties?: number; pageUrl: string }> {
  const pageUrl = (await chrome.tabs.get(tab.tabId)).url ?? ''
  if (params.focused) {
    const { frames } = await listFrames(tab)
    for (const f of [...frames].reverse()) {
      const { data, token } = await askFrame<TargetInfo | null>(tab, f.frameId, 'focus_info', { via_enter: true })
      if (data) return { ...data, index: tab.indexFor(f.frameId, token, data.local), pageUrl }
    }
    return { pageUrl }
  }
  const at = await locate(tab, params)
  // Refuse unreachable elements before the user is bothered with a permission question about them.
  if (params.for_click) await askFrame(tab, at.frameId, 'prepare_click', asParams(at))
  const { data } = await askFrame<TargetInfo>(tab, at.frameId, 'target_info', { ...asParams(at), via_enter: params.via_enter })
  return { ...data, index: at.index, ties: at.ties, pageUrl }
}

const HANDLERS: Record<string, Handler> = {
  get_page_snapshot: snapshot,
  find_elements: (_s, tab, p) => findElements(tab, p),
  describe_target: (_s, tab, p) => describeTarget(tab, p),
  click_element: clickElement,
  type_text: typeText,
  drag_element: dragElement,
  select_option: async (session, tab, p) => {
    const at = await locate(tab, p)
    let out: any
    const result = await observed(session, tab, at.frameId, 300, async () => {
      out = (await askFrame(tab, at.frameId, 'select_option', { ...asParams(at), value: p.value })).data
    }, at.local)
    return { ...out, message: `${out?.message ?? 'Selected.'} ${result.effect}` }
  },
  upload_file: async (session, tab, p) => {
    const at = await locate(tab, p)
    let out: any
    const result = await observed(session, tab, at.frameId, 700, async () => {
      out = (await askFrame(tab, at.frameId, 'upload_file', { ...p, ...asParams(at) })).data
    })
    return { ...out, message: `${out?.message ?? 'Attached.'} ${result.effect}` }
  },
  press_key: async (session, tab, p) => {
    const stroke = parseKey(String(p.key || ''))
    const times = Math.max(1, Math.min(Number(p.times) || 1, 50))
    const frameIds = (await listFrames(tab)).frames.map((f) => f.frameId)
    const before = await inputCount(tab, frameIds)
    const result = await observed(session, tab, 0, 400, async () => {
      for (let i = 0; i < times; i++) await pressStroke(tab, stroke)
    })
    if (!tab.dialog && !result.urlChanged) await requireInput(tab, frameIds, before, 'The key had no effect')
    const focus = tab.dialog ? null : await describeTarget(tab, { focused: true }).catch(() => null)
    const now = focus?.tag ? ` Focus is on [${focus.index}] <${focus.tag}> "${focus.label}".` : ''
    return { message: `Pressed ${p.key}${times > 1 ? ` ${times} times` : ''}. ${result.effect}${now}` }
  },
  hover_element: async (session, tab, p) => {
    const at = await locate(tab, p)
    const { data } = await askFrame<Point & { label: string; tag: string }>(tab, at.frameId, 'prepare_click', { ...asParams(at), kind: 'hover' })
    const point = await toPagePoint(tab, at.frameId, data)
    const result = await observed(session, tab, at.frameId, 500, async () => void (await moveOnto(tab, at, point)))
    return { label: data.label, message: `The mouse is over [${at.index}] <${data.tag}> "${data.label}" and stays there. ${result.effect}` }
  },
  scroll_page: async (_s, tab, p) => {
    const at = typeof p.index === 'number' ? tab.ref(p.index) : null
    return (await askFrame(tab, at?.frameId ?? 0, 'scroll', { ...p, ...(at ? asParams(at) : {}) })).data
  },
  wait_for: async (_s, tab, p) => {
    const { frames } = await listFrames(tab)
    const waits = frames.map((f) => askFrame<{ found: boolean; message: string }>(tab, f.frameId, 'wait_for', p).then((r) => r.data))
    waits.forEach((w) => w.catch(() => {}))
    const first = Promise.any(waits.map((w) => w.then((r) => (r.found ? r : Promise.reject(new Error(r.message))))))
    return first.catch(async () => {
      if (tab.dialog) throw new DialogOpenError()
      return waits[0]
    })
  },
  inspect_element: async (_s, tab, p) => {
    const at = await locate(tab, p)
    return (await askFrame(tab, at.frameId, 'inspect', asParams(at))).data
  },
  check_layout_and_a11y: async (_s, tab) => (await askFrame(tab, 0, 'audit')).data,
  get_console_and_network_errors: async (_s, tab, p) => {
    const { data } = await askFrame<any>(tab, 0, 'logs', { clear: p.clear })
    const network = dedupeNetwork(tab, data.network, (await chrome.tabs.get(tab.tabId)).url ?? '')
    if (p.clear) tab.network = []
    return { console: data.console, network }
  },
  take_screenshot: (_s, tab) => screenshot(tab),
  navigate: (_s, tab, p) => navigate(tab, () => chrome.tabs.update(tab.tabId, { url: String(p.url) })),
  browser_nav: async (_s, tab, p) => {
    const go = { back: () => chrome.tabs.goBack(tab.tabId), forward: () => chrome.tabs.goForward(tab.tabId), reload: () => chrome.tabs.reload(tab.tabId) }[String(p.action)]
    if (!go) throw new Error(`Unknown browser_nav action: ${p.action}`)
    return navigate(tab, go)
  },
  switch_tab: async (session, _tab, p) => {
    const id = Number(p.tab_id)
    if (!session.tabs.has(id)) {
      throw new Error(`Tab ${p.tab_id} is not part of this test. Available: ${Array.from(session.tabs.keys()).join(', ')}. Only the starting tab and tabs it opened can be used.`)
    }
    session.current = id
    await chrome.tabs.update(id, { active: true })
    const info = await waitWhileLoading(session.tab())
    if (isRestrictedUrl(info.url)) return { message: `Switched to tab ${id}, but ${info.url} is a restricted browser page.`, url: info.url }
    await attach(session, session.tab())
    return { message: `Now testing tab ${id}: ${info.url} ("${info.title}").`, url: info.url, title: info.title }
  },
}

/** Handled even while a JavaScript dialog freezes the page. */
const DIALOG_HANDLERS: Record<string, Handler> = {
  get_dialog: async (_s, tab) => ({ dialog: tab.dialog, pageUrl: (await chrome.tabs.get(tab.tabId)).url ?? '' }),
  handle_dialog: async (session, tab, p) => {
    const d = tab.dialog
    if (!d) throw new Error('No JavaScript dialog is open.')
    const seen = new Set(tab.network)
    session.newTabs = []
    await cdp(tab, 'Page.handleJavaScriptDialog', { accept: Boolean(p.accept), ...(d.type === 'prompt' && p.prompt_text !== undefined ? { promptText: String(p.prompt_text) } : {}) })
    tab.setDialog(null)
    await sleep(Math.min(Number(p.wait_after_ms ?? 600), 5000))
    const done = `${p.accept ? 'Accepted' : 'Dismissed'} the ${d.type} dialog "${d.message}".`
    if (tab.dialog) return { message: `${done} ${dialogNotice(tab)}` }
    // The click that opened the dialog marked a baseline; report against it.
    const c = await askFrame<Changes>(tab, 0, 'changes', { wait_ms: 200 }).then((r) => r.data).catch(() => null)
    const notes = [
      c?.opened?.length ? `Opened popup/dialog: "${c.opened.join('", "')}".` : '',
      c?.vanished?.length ? `Shown briefly: ${c.vanished.join(' | ')}.` : '', c?.newText?.length ? `New text: ${c.newText.join(' | ')}.` : '',
      ...tab.network.filter((n) => !seen.has(n)).slice(0, 3).map((n) => `Failed request: ${n.method} ${n.url} -> ${n.status} ${n.error}.`),
    ].filter(Boolean)
    return { message: `${done} ${notes.join(' ') || 'Nothing visible changed on the page.'}` }
  },
}

const NEEDS_CONTROL = new Set(['click_element', 'type_text', 'drag_element', 'select_option', 'upload_file', 'press_key', 'hover_element', 'handle_dialog', 'take_screenshot'])

export async function runAction(session: Session, action: string, params: Params): Promise<unknown> {
  const tab = session.tab()
  const info = await chrome.tabs.get(tab.tabId)
  const leaving = action === 'navigate' || action === 'switch_tab'
  if (isRestrictedUrl(info.url) && !leaving) {
    throw new Error(`Cannot test the restricted browser page ${info.url || '(unknown)'}. Open a regular http(s) website.`)
  }
  if (!isRestrictedUrl(info.url)) {
    try {
      await attach(session, tab)
    } catch (err) {
      if (session.cancelled || NEEDS_CONTROL.has(action)) throw err
    }
  }
  const dialogHandler = DIALOG_HANDLERS[action]
  if (dialogHandler) return dialogHandler(session, tab, params)
  const handler = HANDLERS[action]
  if (!handler) throw new Error(`Unknown browser action: ${action}`)
  if (tab.dialog && action !== 'switch_tab') throw new Error(dialogNotice(tab))
  try {
    const data = await handler(session, tab, params)
    if (session.notice && data && typeof data === 'object') {
      ;(data as any).notice = session.notice
      session.notice = ''
    }
    return data
  } catch (err) {
    if (err instanceof DialogOpenError) throw new Error(dialogNotice(tab))
    throw err
  }
}
