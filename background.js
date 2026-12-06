const DEFAULTS = { side: 'right', size: 'm' };
// Tabs where the meter on videos is switched off: { [tabId]: true }.
// Kept in session storage, so it survives service worker restarts and is
// cleared when the browser closes. Tabs not listed have the meter on.
const OFF_KEY = 'overlayOffTabs';

// Clicking the icon opens the side panel (the mixer).
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(null);
  await chrome.storage.local.set({ ...DEFAULTS, ...current });
  // Up to 0.2 the meter on/off was one global setting; it is per tab now.
  await chrome.storage.local.remove('overlay');
});

async function offTabs() {
  const { [OFF_KEY]: tabs = {} } = await chrome.storage.session.get(OFF_KEY);
  return tabs;
}

async function isOn(tabId) {
  return !(await offTabs())[tabId];
}

function showBadge(tabId, on) {
  chrome.action.setBadgeText({ tabId, text: on ? '' : 'OFF' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#555' }).catch(() => {});
}

async function setOn(tabId, on) {
  const tabs = await offTabs();
  if (on) delete tabs[tabId];
  else tabs[tabId] = true;
  await chrome.storage.session.set({ [OFF_KEY]: tabs });
  showBadge(tabId, on);
  // Every frame of the tab gets it (players live in iframes).
  chrome.tabs.sendMessage(tabId, { type: 'decibar-overlay', on }).catch(() => {});
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-overlay') return;
  let tabId = tab && tab.id;
  if (tabId == null) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tabId = active && active.id;
  }
  if (tabId == null) return;
  await setOn(tabId, !(await isOn(tabId)));
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return undefined;
  // Content scripts ask for their own tab; the panel names the tab.
  if (msg.type === 'decibar-tab-state') {
    const tabId = msg.tabId ?? (sender.tab && sender.tab.id);
    if (tabId == null) return undefined;
    isOn(tabId).then((on) => sendResponse({ overlay: on }));
    return true;
  }
  if (msg.type === 'decibar-set-overlay' && msg.tabId != null) {
    setOn(msg.tabId, !!msg.on).then(() => sendResponse({ ok: true }));
    return true;
  }
  return undefined;
});

// The badge can be lost when the tab navigates: put it back.
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status === 'loading' && !(await isOn(tabId))) showBadge(tabId, false);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const tabs = await offTabs();
  if (!tabs[tabId]) return;
  delete tabs[tabId];
  await chrome.storage.session.set({ [OFF_KEY]: tabs });
});
