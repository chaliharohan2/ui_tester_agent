/**
 * Chrome MV3 background service worker: opens the side panel, and routes browser actions from it to the
 * locked test tab. Input goes through the Chrome debugger, see session.ts and actions.ts.
 */
import { isRestrictedUrl, runAction } from './actions'
import { endAllSessions, endSession, installSessionListeners, sessionFor, UserCancelledError } from './session'

installSessionListeners()

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {
  // Older Chromium fallback handled by onClicked below
})

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.windowId !== undefined && chrome.sidePanel?.open) await chrome.sidePanel.open({ windowId: tab.windowId })
})

// Release the debugger when the panel closes, even if a run was in progress.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'ui-test-agent-panel') port.onDisconnect.addListener(() => void endAllSessions())
})

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (active && !active.url?.startsWith('chrome-extension://')) return active
  const all = await chrome.tabs.query({ lastFocusedWindow: true })
  return all.find((t) => !isRestrictedUrl(t.url)) ?? active ?? null
}

async function execute(message: { tabId?: number; action: string; params?: Record<string, unknown> }) {
  if (typeof message.tabId !== 'number') {
    return { ok: false, error: 'No website tab was selected when this run started. Open the site to test and send the message again.' }
  }
  const session = sessionFor(message.tabId)
  try {
    return { ok: true, data: await runAction(session, message.action, message.params ?? {}) }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    if (err instanceof UserCancelledError || session.cancelled) return { ok: false, error: 'The user stopped browser control by closing the debugging bar.', fatal: true }
    return { ok: false, error: /No tab with id/.test(error) ? 'The tab under test was closed.' : error, fatal: /No tab with id|tab under test was closed/.test(error) }
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const reply = (work: Promise<unknown>) => {
    work.then(sendResponse).catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }
  switch (message?.type) {
    case 'GET_ACTIVE_TAB':
      return reply(
        getActiveTab().then((tab) => ({
          ok: true,
          tab: tab ? { id: tab.id, url: tab.url || '', title: tab.title || '', restricted: isRestrictedUrl(tab.url) } : null,
        })),
      )
    case 'EXECUTE_BROWSER_ACTION':
      return reply(execute(message))
    case 'END_BROWSER_RUN':
      return reply(endSession(message.tabId).then(() => ({ ok: true })))
    default:
      return false
  }
})
