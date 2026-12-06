const DEFAULTS = { overlay: true, side: 'right', size: 'm' };

// Clicking the icon opens the side panel (the mixer).
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(null);
  await chrome.storage.local.set({ ...DEFAULTS, ...current });
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-overlay') return;
  const { overlay = DEFAULTS.overlay } = await chrome.storage.local.get('overlay');
  await chrome.storage.local.set({ overlay: !overlay });
});
