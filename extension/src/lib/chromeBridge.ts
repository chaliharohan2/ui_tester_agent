import type { ActiveTabInfo } from '../types'

const hasChromeRuntime = (): boolean =>
  typeof chrome !== 'undefined' && Boolean(chrome.runtime?.sendMessage)

export async function getActiveTabInfo(): Promise<ActiveTabInfo | null> {
  if (!hasChromeRuntime()) {
    return {
      url: window.location.href,
      title: document.title || 'Dev Preview',
      restricted: false,
    }
  }
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_TAB' })
    if (res?.ok && res.tab) return res.tab as ActiveTabInfo
    return null
  } catch {
    return null
  }
}

export async function executeBrowserAction(
  tabId: number | undefined,
  action: string,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; data?: unknown; error?: string; fatal?: boolean }> {
  if (!hasChromeRuntime()) {
    return {
      ok: false,
      error: 'Chrome extension runtime is not available outside the browser extension.',
    }
  }
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'EXECUTE_BROWSER_ACTION',
      tabId,
      action,
      params,
    })
    return res ?? { ok: false, error: 'No response from background service worker.' }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/** Give the tab back to the user: detaches the debugger, which also removes Chrome's debugging bar. */
export async function endBrowserRun(tabId: number | undefined): Promise<void> {
  if (!hasChromeRuntime() || tabId === undefined) return
  await chrome.runtime.sendMessage({ type: 'END_BROWSER_RUN', tabId }).catch(() => {})
}

/** Lets the background worker notice that the panel was closed mid-run. */
export function connectPanel(): void {
  if (typeof chrome !== 'undefined' && chrome.runtime?.connect) chrome.runtime.connect({ name: 'ui-test-agent-panel' })
}

export function subscribeTabChanges(onChange: () => void): () => void {
  if (typeof chrome === 'undefined' || !chrome.tabs) return () => {}
  const onActivated = () => onChange()
  const onUpdated = (_tabId: number, info: chrome.tabs.TabChangeInfo) => {
    if (info.status === 'complete' || info.url || info.title) onChange()
  }
  chrome.tabs.onActivated?.addListener(onActivated)
  chrome.tabs.onUpdated?.addListener(onUpdated)
  return () => {
    chrome.tabs.onActivated?.removeListener(onActivated)
    chrome.tabs.onUpdated?.removeListener(onUpdated)
  }
}
