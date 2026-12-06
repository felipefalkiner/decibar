// Decibar — side panel: one strip per player, like the OBS mixer.
// Every frame of the active tab that has a video with audio opens a port and sends
// raw readings ~20x per second; ballistics and drawing happen here.
'use strict';

const D = Decibar;
const STALE_MS = 400; // a reading older than this counts as silence
const TEXT_MS = 100; // update the numbers 10x per second
const LOUD_MS = 3000; // live loudness: short-term window (3 s), as in the report
const CORR_MS = 1000; // phase correlation window
const MONO_WARN_LU = -6; // mono this much quieter than stereo: phase trouble
const SILENT_LUFS = -60; // below this, mono and correlation mean nothing

const stripsEl = document.getElementById('strips');
const emptyEl = document.getElementById('empty');
const noticeEl = document.getElementById('notice');

const streams = new Map(); // id -> stream
const ports = new Set();
let windowId = null;
let activeTabId = null;
let lastText = 0;

// ----------------------------------------------------------------- settings

const DEFAULTS = { side: 'right', size: 'm' };
const controls = {
  overlay: document.getElementById('overlay'),
  side: document.getElementById('side'),
  size: document.getElementById('size'),
};

function showSettings(s) {
  controls.side.value = s.side;
  controls.size.value = s.size;
}

// "Meter on videos" is per tab: the checkbox shows and switches the active tab.
function showTabOverlay() {
  if (activeTabId == null) return;
  const tabId = activeTabId;
  chrome.runtime
    .sendMessage({ type: 'decibar-tab-state', tabId })
    .then((res) => {
      if (res && tabId === activeTabId) controls.overlay.checked = !!res.overlay;
    })
    .catch(() => {});
}

chrome.storage.local.get(null).then((s) => showSettings({ ...DEFAULTS, ...s }));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') chrome.storage.local.get(null).then((s) => showSettings({ ...DEFAULTS, ...s }));
  if (area === 'session') showTabOverlay(); // e.g. the shortcut switched a tab
});
controls.overlay.addEventListener('change', () => {
  if (activeTabId == null) return;
  chrome.runtime
    .sendMessage({ type: 'decibar-set-overlay', tabId: activeTabId, on: controls.overlay.checked })
    .catch(() => {});
});
controls.side.addEventListener('change', () => chrome.storage.local.set({ side: controls.side.value }));
controls.size.addEventListener('change', () => chrome.storage.local.set({ size: controls.size.value }));

// ------------------------------------------------------------------- strips

function createStrip(s) {
  const el = document.createElement('div');
  el.className = 'strip';
  el.innerHTML =
    '<div class="name"><span></span></div>' +
    '<div class="tags"></div>' +
    '<canvas></canvas>' +
    '<div class="read"><div class="peak">-∞</div><div class="rms">RMS -∞</div></div>' +
    '<div class="loud">' +
    '<div class="lufs" title="Short-term loudness (3 s)">LUFS —</div>' +
    '<div class="mono" title="Loudness of the mono mixdown (L+R) minus the stereo loudness. ' +
    '0 for identical channels, about -3 for unrelated ones; much lower means the channels ' +
    'cancel out (inverted phase)">Mono —</div>' +
    '<div class="corr" title="Phase correlation between L and R (1 s): +1 identical, 0 unrelated, -1 inverted">' +
    '<span class="mid"></span><span class="mark"></span></div>' +
    '</div>';
  const canvas = el.querySelector('canvas');
  const strip = {
    el,
    name: el.querySelector('.name span'),
    tags: el.querySelector('.tags'),
    canvas,
    g: canvas.getContext('2d'),
    peak: el.querySelector('.peak'),
    rms: el.querySelector('.rms'),
    lufs: el.querySelector('.lufs'),
    mono: el.querySelector('.mono'),
    corr: el.querySelector('.corr'),
    mark: el.querySelector('.corr .mark'),
    w: 0,
    h: 0,
  };
  new ResizeObserver(() => {
    strip.w = canvas.clientWidth;
    strip.h = canvas.clientHeight;
    const dpr = devicePixelRatio || 1;
    canvas.width = Math.round(strip.w * dpr);
    canvas.height = Math.round(strip.h * dpr);
  }).observe(canvas);
  s.strip = strip;
  return strip;
}

// Strip order: frame (iframe creation order), then the video.
function sortKey(s) {
  return [s.frameId, s.seq];
}

function placeStrips() {
  const list = [...streams.values()].sort((a, b) => {
    const [fa, sa] = sortKey(a);
    const [fb, sb] = sortKey(b);
    return fa - fb || sa - sb;
  });
  list.forEach((s, i) => {
    if (stripsEl.children[i] !== s.strip.el) stripsEl.insertBefore(s.strip.el, stripsEl.children[i] || null);
  });
  emptyEl.hidden = list.length > 0;
}

// Removes a stream, unless another port (a newer connection from the same
// frame) has taken it over.
function removeStream(id, port) {
  const s = streams.get(id);
  if (!s || s.port !== port) return;
  s.strip.el.remove();
  streams.delete(id);
}

let seq = 0;

function onLevels(port, msg) {
  if (!msg || msg.type !== 'levels') return;
  const now = performance.now();
  const seen = new Set();
  let added = false;
  for (const m of msg.streams) {
    seen.add(m.id);
    let s = streams.get(m.id);
    if (!s) {
      s = {
        id: m.id,
        frameId: port.sender.frameId || 0,
        seq: seq++,
        meters: [D.createChannel(), D.createChannel()],
        hist: [], // recent readings for loudness, mono and correlation
      };
      createStrip(s);
      streams.set(m.id, s);
      added = true;
    }
    s.label = m.label;
    s.muted = m.muted;
    s.paused = m.paused;
    s.suspended = msg.suspended;
    s.raw = [m.l, m.r];
    s.port = port;
    s.at = now;
    if (m.l && m.r) {
      s.hist.push({ t: now, kp: m.l.kpow + m.r.kpow, km: 2 * (m.kmono || 0), lr: m.lr || 0, pl: m.l.pow, pr: m.r.pow });
      while (s.hist.length && now - s.hist[0].t > LOUD_MS) s.hist.shift();
    }
    if (rec) accumulate(m);
  }
  for (const id of port.ids) if (!seen.has(id)) removeStream(id, port);
  const removed = [...port.ids].some((id) => !seen.has(id));
  port.ids = seen;
  if (added || removed) placeStrips();
}

// -------------------------------------------------------------------- ports

function dropPort(port) {
  ports.delete(port);
  for (const id of port.ids) removeStream(id, port);
  placeStrips();
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'decibar') return;
  const tabId = port.sender && port.sender.tab ? port.sender.tab.id : null;
  if (tabId == null || tabId !== activeTabId) {
    port.disconnect();
    return;
  }
  port.ids = new Set();
  port.at = performance.now();
  ports.add(port);
  port.onMessage.addListener((msg) => {
    port.at = performance.now();
    onLevels(port, msg);
  });
  port.onDisconnect.addListener(() => dropPort(port));
});

// A page that loaded with the panel already open asks whether it should send data.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'decibar-ping' && sender.tab && sender.tab.id === activeTabId) {
    sendResponse({ open: true });
  }
});

function setActiveTab(tabId) {
  activeTabId = tabId;
  for (const port of [...ports]) {
    if (port.sender.tab.id !== tabId) {
      port.disconnect(); // does not fire onDisconnect on this side
      dropPort(port);
    }
  }
  if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'decibar-hello' }).catch(() => {});
  showTabOverlay();
}

// Keep-alive: say hello to the active tab every few seconds, so a frame that
// lost its connection (or never got the first hello) starts sending again,
// and drop connections that went quiet, so no frozen strip stays behind.
const HELLO_MS = 2000;
const QUIET_MS = 3000;
setInterval(() => {
  if (activeTabId == null) return;
  chrome.tabs.sendMessage(activeTabId, { type: 'decibar-hello' }).catch(() => {});
  const now = performance.now();
  for (const port of [...ports]) {
    if (now - port.at > QUIET_MS) {
      port.disconnect(); // does not fire onDisconnect on this side
      dropPort(port);
    }
  }
}, HELLO_MS);

chrome.tabs.onActivated.addListener((info) => {
  if (info.windowId === windowId) setActiveTab(info.tabId);
});

(async () => {
  const win = await chrome.windows.getCurrent();
  windowId = win.id;
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  setActiveTab(tab ? tab.id : null);
})();

// ---------------------------------------------------------------- recording
// One sample every 250 ms per stream: loudness (LUFS), peak (dBFS), loudness
// of the mono mixdown (LUFS) and phase correlation.
// The report is saved to storage every 15 s, so an interrupted recording
// (panel closed) can still be opened from "Last report".

const BUCKET_MS = 250;
const SAVE_MS = 15000;
const FLOOR_DB = -100; // digital silence
const recBtn = document.getElementById('rec');
const recText = document.getElementById('recText');
const lastBtn = document.getElementById('last');
const recHint = document.getElementById('recHint');
let rec = null;

const round1 = (x) => Math.round(Math.max(FLOOR_DB, x) * 10) / 10;

// Streams are identified by name: if the page reloads in the middle of the
// recording, the same stream stays on the same line of the chart.
function accumulate(m) {
  let a = rec.acc.get(m.label);
  if (!a) {
    a = { peak: 0, kpow: 0, kmono: 0, lr: 0, pl: 0, pr: 0, n: 0 };
    rec.acc.set(m.label, a);
  }
  if (!m.l || !m.r) return; // audio suspended: no reading
  a.peak = Math.max(a.peak, m.l.peak, m.r.peak);
  a.kpow += m.l.kpow + m.r.kpow;
  a.kmono += 2 * (m.kmono || 0); // mono mixdown on both speakers
  a.lr += m.lr || 0;
  a.pl += m.l.pow;
  a.pr += m.r.pow;
  a.n++;
}

function flushBuckets() {
  const target = Math.floor((Date.now() - rec.start) / BUCKET_MS);
  while (rec.n < target) {
    for (const label of rec.acc.keys()) {
      if (!rec.streams.has(label)) {
        rec.streams.set(label, { label, first: rec.n, loud: [], peak: [], mono: [], corr: [] });
      }
    }
    for (const s of rec.streams.values()) {
      const idx = rec.n - s.first;
      while (s.loud.length < idx) pushEmpty(s);
      const a = rec.acc.get(s.label);
      if (a && a.n) {
        s.loud.push(round1(D.lufs(a.kpow / a.n)));
        s.peak.push(round1(D.toDb(a.peak)));
        s.mono.push(round1(D.lufs(a.kmono / a.n)));
        const corr = D.correlation(a.lr, a.pl, a.pr);
        s.corr.push(corr === null ? null : Math.round(corr * 100) / 100);
      } else {
        pushEmpty(s);
      }
    }
    rec.acc.clear();
    rec.n++;
  }
}

function pushEmpty(s) {
  s.loud.push(null);
  s.peak.push(null);
  s.mono.push(null);
  s.corr.push(null);
}

function reportData(partial) {
  return {
    version: 2, // 2 adds mono and corr

    start: rec.start,
    bucketMs: BUCKET_MS,
    buckets: rec.n,
    partial,
    streams: [...rec.streams.values()].filter((s) => s.loud.some((v) => v !== null)),
  };
}

async function saveReport(partial) {
  flushBuckets();
  const data = reportData(partial);
  if (!data.streams.length) return false;
  await chrome.storage.local.set({ report: data });
  lastBtn.hidden = false;
  return true;
}

function elapsed() {
  const s = Math.floor((Date.now() - rec.start) / 1000);
  const hh = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
}

function updateRecUi() {
  recBtn.classList.toggle('on', !!rec);
  recText.textContent = rec ? `Stop and generate · ${elapsed()}` : 'Record report';
  recHint.hidden = !rec;
}

function startRec() {
  rec = { start: Date.now(), n: 0, streams: new Map(), acc: new Map() };
  rec.flushTimer = setInterval(() => {
    flushBuckets();
    updateRecUi();
  }, BUCKET_MS);
  rec.saveTimer = setInterval(() => saveReport(true), SAVE_MS);
  updateRecUi();
}

async function stopRec() {
  clearInterval(rec.flushTimer);
  clearInterval(rec.saveTimer);
  const saved = await saveReport(false);
  rec = null;
  updateRecUi();
  if (saved) chrome.tabs.create({ url: 'report.html' });
  else recText.textContent = 'Nothing recorded: no stream with audio';
}

recBtn.addEventListener('click', () => (rec ? stopRec() : startRec()));
lastBtn.addEventListener('click', () => chrome.tabs.create({ url: 'report.html' }));
chrome.storage.local.get('report').then(({ report }) => {
  lastBtn.hidden = !report;
});

// ------------------------------------------------------------------ drawing

const SCALE_W = 26;
const BAR_W = 12;
const BAR_GAP = 3;

function drawStrip(s, now) {
  const st = s.strip;
  const fresh = s.at && now - s.at < STALE_MS;
  s.meters.forEach((m, i) => D.stepChannel(m, fresh ? s.raw[i] : null, now));
  if (!st.w || !st.h) return;
  const dpr = devicePixelRatio || 1;
  const g = st.g;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, st.w, st.h);
  const top = 8;
  const h = st.h - 16;
  const total = SCALE_W + BAR_W * 2 + BAR_GAP;
  const x0 = Math.max(0, Math.floor((st.w - total) / 2));
  D.drawScale(g, x0 + SCALE_W - 2, top, h, '#9a9ca8');
  D.drawBar(g, x0 + SCALE_W, top, BAR_W, h, s.meters[0]);
  D.drawBar(g, x0 + SCALE_W + BAR_W + BAR_GAP, top, BAR_W, h, s.meters[1]);
}

function updateText(s) {
  const st = s.strip;
  const hold = Math.max(s.meters[0].hold, s.meters[1].hold);
  const rms = Math.max(D.rmsDb(s.meters[0]), D.rmsDb(s.meters[1]));
  st.peak.textContent = D.formatDb(hold);
  st.peak.classList.toggle('hot', hold > -1);
  st.rms.textContent = `RMS ${D.formatDb(rms)}`;
  if (st.name.textContent !== s.label) {
    st.name.textContent = s.label;
    st.name.title = s.label;
  }
  const tags = [];
  if (s.suspended) tags.push('<span class="warn">click the player</span>');
  else if (s.paused) tags.push('paused');
  else if (s.muted) tags.push('🔇 muted');
  const html = tags.join(' · ');
  if (st.tags.innerHTML !== html) st.tags.innerHTML = html;
  st.el.classList.toggle('paused', !!s.paused);
  updateLoudness(s);
}

// Live loudness (3 s), mono vs stereo and phase correlation (1 s).
// Readings older than STALE_MS do not count: no data shows as "—".
function updateLoudness(s) {
  const st = s.strip;
  const now = performance.now();
  const fresh = s.at && now - s.at < STALE_MS;
  let kp = 0;
  let km = 0;
  let n = 0;
  let lr = 0;
  let pl = 0;
  let pr = 0;
  if (fresh) {
    for (const h of s.hist) {
      kp += h.kp;
      km += h.km;
      n++;
      if (now - h.t <= CORR_MS) {
        lr += h.lr;
        pl += h.pl;
        pr += h.pr;
      }
    }
  }
  const lufs = n ? D.lufs(kp / n) : -Infinity;
  const audible = lufs > SILENT_LUFS;
  st.lufs.textContent = `LUFS ${audible ? lufs.toFixed(1) : '—'}`;
  // Mono minus stereo: 0 for identical channels, -∞ when they cancel fully.
  const mono = audible ? (km > 0 ? 10 * Math.log10(km / kp) : -Infinity) : null;
  let monoText = '—';
  if (mono !== null) monoText = mono > -100 ? `${mono > -0.05 ? '0.0' : mono.toFixed(1)} LU` : '-∞';
  st.mono.textContent = `Mono ${monoText}`;
  st.mono.classList.toggle('warn', mono !== null && mono <= MONO_WARN_LU);
  const corr = audible ? D.correlation(lr, pl, pr) : null;
  st.corr.classList.toggle('off', corr === null);
  st.corr.classList.toggle('bad', corr !== null && corr < 0);
  if (corr !== null) st.mark.style.left = `${((corr + 1) / 2) * 100}%`;
  st.corr.dataset.v = corr === null ? '' : corr.toFixed(2);
}

function render() {
  const now = performance.now();
  const text = now - lastText >= TEXT_MS;
  if (text) lastText = now;
  let suspended = false;
  for (const s of streams.values()) {
    drawStrip(s, now);
    if (text) updateText(s);
    if (s.suspended) suspended = true;
  }
  noticeEl.hidden = !suspended;
  requestAnimationFrame(render);
}

placeStrips();
requestAnimationFrame(render);
