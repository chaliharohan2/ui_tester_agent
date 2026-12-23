/**
 * One debugger session per test run. It owns everything that must survive between tool calls: which tab
 * is being driven, tabs opened by the test, open JavaScript dialogs, the network log and element indices.
 */
export interface NetworkEntry {
  method: string
  url: string
  status: number | string
  error: string
  kind: string
  ts: number
}

export interface OpenDialog {
  type: string
  message: string
  defaultPrompt: string
}

interface PendingRequest {
  method: string
  url: string
  kind: string
  inspectBody: boolean
}

export class DialogOpenError extends Error {}
/** The user closed Chrome's "is debugging this browser" bar: treat it as an emergency stop. */
export class UserCancelledError extends Error {}

export class TabState {
  attached = false
  dialog: OpenDialog | null = null
  network: NetworkEntry[] = []
  pending = new Map<string, PendingRequest>()
  mouse = { x: 0, y: 0 }
  private dialogWaiters = new Set<() => void>()
  private refs = new Map<number, { frameId: number; token: string; local: number }>()
  private keys = new Map<string, number>()
  private nextIndex = 1

  constructor(readonly tabId: number, readonly openerId: number | null) {}

  indexFor(frameId: number, token: string, local: number): number {
    const key = `${frameId}|${token}|${local}`
    let index = this.keys.get(key)
    if (index === undefined) {
      index = this.nextIndex++
      this.keys.set(key, index)
      this.refs.set(index, { frameId, token, local })
    }
    return index
  }

  ref(index: number) {
    const ref = this.refs.get(index)
    if (!ref) throw new Error(`There is no element [${index}]. Call get_page_snapshot or find_elements first and use an index from its result.`)
    return ref
  }

  setDialog(dialog: OpenDialog | null) {
    this.dialog = dialog
    if (dialog) {
      this.dialogWaiters.forEach((wake) => wake())
      this.dialogWaiters.clear()
    }
  }

  /** Run something the page must answer, but give up as soon as a JavaScript dialog freezes the page. */
  async unlessDialog<T>(work: Promise<T>): Promise<T> {
    if (this.dialog) throw new DialogOpenError()
    let wake!: () => void
    const opened = new Promise<never>((_, reject) => {
      wake = () => reject(new DialogOpenError())
      this.dialogWaiters.add(wake)
    })
    try {
      return await Promise.race([work, opened])
    } finally {
      this.dialogWaiters.delete(wake)
      work.catch(() => {})
    }
  }

  log(entry: Omit<NetworkEntry, 'ts'>) {
    this.network.push({ ...entry, ts: Date.now() })
    if (this.network.length > 150) this.network.shift()
  }
}

export class Session {
  tabs = new Map<number, TabState>()
  current: number
  cancelled = false
  notice = ''
  newTabs: number[] = []

  constructor(readonly rootTabId: number) {
    this.tabs.set(rootTabId, new TabState(rootTabId, null))
    this.current = rootTabId
  }

  adopt(tabId: number, openerId: number) {
    if (this.tabs.has(tabId)) return
    this.tabs.set(tabId, new TabState(tabId, openerId))
    this.newTabs.push(tabId)
  }

  drop(tabId: number) {
    const closed = this.tabs.get(tabId)
    if (!closed) return
    this.tabs.delete(tabId)
    this.newTabs = this.newTabs.filter((t) => t !== tabId)
    if (this.current !== tabId) return
    const opener = closed.openerId
    if (opener !== null && this.tabs.has(opener)) {
      this.current = opener
      this.notice = 'The tab being tested was closed; now back on the tab that opened it.'
    }
  }

  tab(): TabState {
    const tab = this.tabs.get(this.current)
    if (!tab) throw new Error('The tab under test was closed. Testing cannot continue in another tab; ask the user to reopen it and start a new run.')
    return tab
  }
}

const sessions = new Map<number, Session>()

export function sessionFor(rootTabId: number): Session {
  let session = sessions.get(rootTabId)
  if (!session) {
    session = new Session(rootTabId)
    sessions.set(rootTabId, session)
  }
  return session
}

const ownerOf = (tabId: number) => Array.from(sessions.values()).find((s) => s.tabs.has(tabId))

export async function endSession(rootTabId: number): Promise<void> {
  const session = sessions.get(rootTabId)
  if (!session) return
  sessions.delete(rootTabId)
  for (const tab of session.tabs.values()) {
    if (tab.attached) await chrome.debugger.detach({ tabId: tab.tabId }).catch(() => {})
  }
}

export async function endAllSessions(): Promise<void> {
  await Promise.all(Array.from(sessions.keys()).map(endSession))
}

export function cdp<T = Record<string, unknown>>(tab: TabState, method: string, params: Record<string, unknown> = {}): Promise<T> {
  return chrome.debugger.sendCommand({ tabId: tab.tabId }, method, params) as Promise<T>
}

export async function attach(session: Session, tab: TabState): Promise<void> {
  if (session.cancelled) throw new UserCancelledError('The user stopped browser control by closing the debugging bar.')
  if (tab.attached) return
  try {
    await chrome.debugger.attach({ tabId: tab.tabId }, '1.3')
  } catch (err) {
    // After a service worker restart Chrome may still have us attached; that connection is usable.
    const reachable = await cdp(tab, 'Runtime.evaluate', { expression: '1' }).then(() => true, () => false)
    if (!reachable) throw new Error(`Could not take control of the tab: ${err instanceof Error ? err.message : err}`)
  }
  tab.attached = true
  await cdp(tab, 'Page.enable')
  await cdp(tab, 'Network.enable', { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000 })
  // Keeps focus-dependent widgets working while the user's cursor is in the side panel.
  await cdp(tab, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
  // A native file chooser would block the run; files are attached with upload_file instead.
  await cdp(tab, 'Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {})
}

/** Many backends answer 200 with an error in the body. Returns a short description if this looks like one. */
export function errorInBody(body: string): string {
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return ''
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ''
  const d = data as Record<string, unknown>
  const status = typeof d.status === 'string' ? d.status.toLowerCase() : d.status
  const failed =
    d.success === false || d.ok === false || d.flag === false ||
    ['error', 'fail', 'failed', 'failure'].includes(String(status)) ||
    (typeof status === 'number' && status >= 400 && status < 600) ||
    (typeof d.error === 'string' && d.error !== '') || (d.error !== null && typeof d.error === 'object' && Object.keys(d.error).length > 0) || d.error === true
  if (!failed) return ''
  const detail = [d.message, d.msg, d.error, d.detail].find((v) => typeof v === 'string' && v)
  return String(detail ?? body).slice(0, 200)
}

function onNetworkEvent(tab: TabState, method: string, p: any) {
  if (method === 'Network.requestWillBeSent') {
    if (/^(data|blob|chrome-extension):/.test(p.request.url)) return
    tab.pending.set(p.requestId, { method: p.request.method, url: p.request.url, kind: String(p.type ?? 'Other'), inspectBody: false })
    if (tab.pending.size > 500) tab.pending.delete(tab.pending.keys().next().value!)
    return
  }
  const req = tab.pending.get(p.requestId)
  if (!req) return
  if (method === 'Network.responseReceived') {
    const { status, statusText, mimeType } = p.response
    if (status >= 400) tab.log({ method: req.method, url: req.url, kind: req.kind, status, error: statusText || '' })
    else req.inspectBody = ['XHR', 'Fetch'].includes(req.kind) && /json/.test(mimeType || '')
  } else if (method === 'Network.loadingFailed') {
    tab.pending.delete(p.requestId)
    if (!p.canceled) tab.log({ method: req.method, url: req.url, kind: req.kind, status: 'network_error', error: p.blockedReason || p.errorText || '' })
  } else if (method === 'Network.loadingFinished') {
    tab.pending.delete(p.requestId)
    if (!req.inspectBody || p.encodedDataLength > 200_000) return
    cdp<{ body: string; base64Encoded: boolean }>(tab, 'Network.getResponseBody', { requestId: p.requestId })
      .then(({ body, base64Encoded }) => {
        const problem = base64Encoded ? '' : errorInBody(body)
        if (problem) tab.log({ method: req.method, url: req.url, kind: req.kind, status: '200 but body reports an error', error: problem })
      })
      .catch(() => {})
  }
}

/** Subscribers that need raw protocol events (drag interception). */
export const cdpListeners = new Set<(tabId: number, method: string, params: any) => void>()

export function installSessionListeners() {
  chrome.debugger.onEvent.addListener((source, method, params: any) => {
    if (source.tabId === undefined) return
    const tab = ownerOf(source.tabId)?.tabs.get(source.tabId)
    if (!tab) return
    if (method === 'Page.javascriptDialogOpening') {
      tab.setDialog({ type: params.type, message: String(params.message || '').slice(0, 500), defaultPrompt: params.defaultPrompt || '' })
    } else if (method === 'Page.javascriptDialogClosed') {
      tab.setDialog(null)
    } else if (method.startsWith('Network.')) {
      onNetworkEvent(tab, method, params)
    }
    cdpListeners.forEach((fn) => fn(source.tabId!, method, params))
  })
  chrome.debugger.onDetach.addListener((source, reason) => {
    const session = source.tabId === undefined ? undefined : ownerOf(source.tabId)
    const tab = session?.tabs.get(source.tabId!)
    if (!session || !tab) return
    tab.attached = false
    tab.setDialog(null)
    if (reason === 'canceled_by_user') session.cancelled = true
  })
  const adopt = (tabId?: number, openerId?: number) => {
    if (tabId !== undefined && openerId !== undefined) ownerOf(openerId)?.adopt(tabId, openerId)
  }
  chrome.tabs.onCreated.addListener((tab) => adopt(tab.id, tab.openerTabId))
  chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => adopt(d.tabId, d.sourceTabId))
  chrome.tabs.onRemoved.addListener((tabId) => {
    const session = ownerOf(tabId)
    session?.drop(tabId)
  })
}
