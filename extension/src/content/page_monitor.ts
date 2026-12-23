/**
 * Runs in the webpage's MAIN world (document_start) to capture console errors,
 * uncaught JS exceptions, unhandled promise rejections, and failed fetch/XHR requests.
 * Communicates with the isolated content script via window.postMessage.
 */

interface ConsoleEntry {
  level: 'error' | 'warn' | 'exception'
  message: string
  ts: number
}

interface NetworkEntry {
  method: string
  url: string
  status: number | string
  error: string
  ts: number
}

interface MonitorStore {
  installed: boolean
  console: ConsoleEntry[]
  network: NetworkEntry[]
}

declare global {
  interface Window {
    __UI_TEST_AGENT_MONITOR__?: MonitorStore
  }
}

(() => {
  if (window.__UI_TEST_AGENT_MONITOR__?.installed) return

  const MAX_ENTRIES = 100
  const store: MonitorStore = {
    installed: true,
    console: [],
    network: [],
  }
  window.__UI_TEST_AGENT_MONITOR__ = store

  const pushConsole = (level: ConsoleEntry['level'], args: unknown[]) => {
    const message = args
      .map((arg) => {
        if (arg instanceof Error) return arg.stack || arg.message
        if (typeof arg === 'string') return arg
        try {
          return JSON.stringify(arg)
        } catch {
          return String(arg)
        }
      })
      .join(' ')
      .slice(0, 1200)
    store.console.push({ level, message, ts: Date.now() })
    if (store.console.length > MAX_ENTRIES) store.console.shift()
  }

  const pushNetwork = (entry: Omit<NetworkEntry, 'ts'>) => {
    store.network.push({ ...entry, ts: Date.now() })
    if (store.network.length > MAX_ENTRIES) store.network.shift()
  }

  const origError = console.error.bind(console)
  console.error = (...args: unknown[]) => {
    pushConsole('error', args)
    origError(...args)
  }

  const origWarn = console.warn.bind(console)
  console.warn = (...args: unknown[]) => {
    pushConsole('warn', args)
    origWarn(...args)
  }

  window.addEventListener('error', (event) => {
    const loc = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : ''
    pushConsole('exception', [`${event.message || 'Uncaught error'}${loc}`])
  })

  window.addEventListener('unhandledrejection', (event) => {
    pushConsole('exception', ['Unhandled promise rejection:', event.reason])
  })

  // Wrap fetch
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      try {
        const res = await origFetch(input, init)
        if (res.status >= 400) {
          pushNetwork({ method, url, status: res.status, error: res.statusText || '' })
        }
        return res
      } catch (err) {
        pushNetwork({
          method,
          url,
          status: 'network_error',
          error: err instanceof Error ? err.message : String(err),
        })
        throw err
      }
    }
  }

  // Wrap XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open
  const origSend = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function (
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    ;(this as XMLHttpRequest & { __utaMeta?: { method: string; url: string } }).__utaMeta = {
      method: method.toUpperCase(),
      url: String(url),
    }
    return origOpen.call(this, method, url, async ?? true, username ?? null, password ?? null)
  }
  XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const xhr = this as XMLHttpRequest & { __utaMeta?: { method: string; url: string } }
    xhr.addEventListener('loadend', () => {
      const meta = xhr.__utaMeta || { method: 'GET', url: '' }
      if (xhr.status === 0 || xhr.status >= 400) {
        pushNetwork({
          method: meta.method,
          url: meta.url,
          status: xhr.status === 0 ? 'network_error' : xhr.status,
          error: xhr.statusText || '',
        })
      }
    })
    return origSend.call(this, body)
  }

  // Respond to queries from the isolated content script
  window.addEventListener('message', (event) => {
    if (event.source !== window) return
    const data = event.data
    if (!data || data.source !== 'ui-test-agent-content' || data.type !== 'GET_LOGS') return
    const payload = {
      console: [...store.console],
      network: [...store.network],
    }
    if (data.clear) {
      store.console.length = 0
      store.network.length = 0
    }
    window.postMessage(
      {
        source: 'ui-test-agent-monitor',
        type: 'LOGS_RESULT',
        requestId: data.requestId,
        payload,
      },
      '*',
    )
  })
})()
