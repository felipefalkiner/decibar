// Fake chrome.* for panel.html inside demo.html. The players (player.html)
// connect to it through the parent page, as content scripts would.
(() => {
  const connectListeners = [];
  // panel.js drops ports until it knows the active tab (after tabs.query).
  let ready = false;
  const waiting = [];
  const settings = { side: 'right', size: 'm' };
  window.chrome = {
    runtime: {
      onConnect: { addListener: (f) => connectListeners.push(f) },
      onMessage: { addListener() {} },
      sendMessage: async (msg) => (msg.type === 'decibar-tab-state' ? { overlay: true } : undefined),
    },
    storage: {
      local: { get: async () => ({ ...settings }), set: async () => {} },
      onChanged: { addListener() {} },
    },
    tabs: {
      query: async () => {
        setTimeout(() => {
          ready = true;
          waiting.splice(0).forEach((port) => connectListeners.forEach((f) => f(port)));
        }, 0);
        return [{ id: 1 }];
      },
      onActivated: { addListener() {} },
      sendMessage: async () => {},
      create() {},
    },
    windows: { getCurrent: async () => ({ id: 1 }) },
  };
  window.__decibarConnect = (port) => {
    if (ready) connectListeners.forEach((f) => f(port));
    else waiting.push(port);
  };
})();
