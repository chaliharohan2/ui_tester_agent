/**
 * Chrome MV3 Background Service Worker.
 * - Opens the Side Panel when the user clicks the extension icon.
 * - Routes browser automation actions from the Side Panel to the target tab.
 * - Injects page_monitor.js (MAIN world) & content.js (ISOLATED world) on demand
 *   for tabs that were already open before the extension loaded.
 * - Executes tab-level actions: navigate, back/forward/reload, take_screenshot.
 */

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {
  // Older Chromium fallback handled by onClicked below
})

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.windowId !== undefined && chrome.sidePanel?.open) {
    await chrome.sidePanel.open({ windowId: tab.windowId })
  }
})

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (active && !active.url?.startsWith('chrome-extension://')) {
    return active
  }
  const all = await chrome.tabs.query({ lastFocusedWindow: true })
  const webTab = all.find((t) => t.url && !isRestrictedUrl(t.url))
  return webTab ?? active ?? null
}

function isRestrictedUrl(url?: string): boolean {
  if (!url) return true
  return (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('https://chrome.google.com/webstore') ||
    url.startsWith('https://chromewebstore.google.com')
  )
}

function waitForTabComplete(tabId: number, timeoutMs = 20000): Promise<chrome.tabs.Tab> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.get(tabId).then(resolve).catch(reject)
    }, timeoutMs)

    const onUpdated = (updatedId: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
      if (updatedId === tabId && info.status === 'complete') {
        clearTimeout(timer)
        chrome.tabs.onUpdated.removeListener(onUpdated)
        resolve(tab)
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated)
  })
}

async function ensureInjected(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['page_monitor.js'],
      world: 'MAIN',
    })
  } catch {
    // Ignore if already injected or frame restricted
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  })
}

async function sendToContentScript(
  tabId: number,
  action: string,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const tab = await chrome.tabs.get(tabId)
  if (isRestrictedUrl(tab.url)) {
    return {
      ok: false,
      error: `Cannot inspect restricted browser page (${tab.url || 'unknown'}). Open a regular http:// or https:// website tab.`,
    }
  }

  try {
    return await chrome.tabs.sendMessage(tabId, {
      type: 'UI_TEST_AGENT_ACTION',
      action,
      params,
    })
  } catch {
    // Content script wasn't loaded yet (e.g., tab opened before extension install/reload)
    await ensureInjected(tabId)
    return await chrome.tabs.sendMessage(tabId, {
      type: 'UI_TEST_AGENT_ACTION',
      action,
      params,
    })
  }
}

async function executeTabAction(
  tabId: number,
  action: string,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  if (action === 'navigate') {
    const url = String(params.url || '')
    const loadPromise = waitForTabComplete(tabId)
    await chrome.tabs.update(tabId, { url })
    const tab = await loadPromise
    await ensureInjected(tabId).catch(() => {})
    return { ok: true, data: { url: tab.url || url, title: tab.title || '' } }
  }

  if (action === 'browser_nav') {
    const navAction = String(params.action || '')
    const loadPromise = waitForTabComplete(tabId)
    if (navAction === 'back') await chrome.tabs.goBack(tabId)
    else if (navAction === 'forward') await chrome.tabs.goForward(tabId)
    else if (navAction === 'reload') await chrome.tabs.reload(tabId)
    else return { ok: false, error: `Unknown browser_nav action: ${navAction}` }
    const tab = await loadPromise
    await ensureInjected(tabId).catch(() => {})
    return { ok: true, data: { url: tab.url || '', title: tab.title || '' } }
  }

  if (action === 'take_screenshot') {
    const tab = await chrome.tabs.get(tabId)
    if (tab.windowId === undefined) {
      return { ok: false, error: 'Target tab has no windowId.' }
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: 'jpeg',
      quality: 75,
    })
    return {
      ok: true,
      data: { dataUrl, url: tab.url || '', title: tab.title || '' },
    }
  }

  return await sendToContentScript(tabId, action, params)
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false

  if (message.type === 'GET_ACTIVE_TAB') {
    getActiveTab()
      .then((tab) =>
        sendResponse({
          ok: true,
          tab: tab
            ? {
                id: tab.id,
                url: tab.url || '',
                title: tab.title || '',
                restricted: isRestrictedUrl(tab.url),
              }
            : null,
        }),
      )
      .catch((err) => sendResponse({ ok: false, error: String(err) }))
    return true
  }

  if (message.type === 'EXECUTE_BROWSER_ACTION') {
    const run = async () => {
      let tabId: number | undefined = message.tabId
      if (tabId !== undefined) {
        try {
          await chrome.tabs.get(tabId)
        } catch {
          tabId = undefined
        }
      }
      if (tabId === undefined) {
        const active = await getActiveTab()
        tabId = active?.id
      }
      if (tabId === undefined) {
        return { ok: false, error: 'No active browser tab found.' }
      }
      return await executeTabAction(tabId, message.action, message.params || {})
    }

    run()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }

  return false
})
