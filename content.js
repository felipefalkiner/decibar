// Decibar — measures the audio level of every <video> on the page, draws a
// meter over the player and sends the readings to the side panel.
// Runs in every frame (all_frames), so it reaches players embedded in
// cross-origin iframes, such as player.twitch.tv. Audio is read with
// video.captureStream(), which does not depend on the player's mute or volume:
// muted streams can be measured.
(() => {
  'use strict';
  if (window.__decibarLoaded) return;
  window.__decibarLoaded = true;

  const D = Decibar;
  const DEFAULTS = { side: 'right', size: 'm' };
  const SIZES = {
    s: { bar: 4, gap: 1, pad: 2 },
    m: { bar: 6, gap: 2, pad: 3 },
    l: { bar: 10, gap: 2, pad: 4 },
  };
  const MIN_W = 120;
  const MIN_H = 68;
  const MEASURE_MS = 50; // readings per second: 20
  const IDLE_POLL_MS = 1000; // no <video> at all: check once per second
  const FFT_SIZE = 4096; // ~85 ms at 48 kHz: covers the interval between readings
  const START_DELAY_MS = 1000; // wait for the video to play before capturing
  const RETRY_MIN_MS = 1500; // silent-capture watchdog: first recapture
  const RETRY_MAX_MS = 10000; // ...and the maximum interval between recaptures

  let settings = { ...DEFAULTS };
  let dead = false;
  let panelOpen = false; // the side panel for this tab is open
  // Meter on videos, per tab: null until the background answers (asked only
  // once this frame has a <video>), then true/false.
  let overlayOn = null;
  let stateAsked = false;
  let port = null;
  let postedStreams = false;
  let actx = null;
  let tickTimer = 0;
  let rafId = 0;
  let nextId = 1;
  const frameKey = Math.random().toString(36).slice(2, 8);
  const videos = document.getElementsByTagName('video'); // live collection
  const entries = new Map(); // video -> entry
  const playingSince = new Map(); // video -> when it started playing (no entry yet)
  const bufL = new Float32Array(FFT_SIZE);
  const bufR = new Float32Array(FFT_SIZE);

  const alive = () => {
    try {
      return !!chrome.runtime.id;
    } catch {
      return false;
    }
  };

  // ---------------------------------------------------------------- audio

  function audioContext() {
    if (actx) return actx;
    // Nothing is connected to the destination, so nothing is played: we only measure.
    // (Do not use sinkId 'none': with it the MediaStreamSource may deliver only zeros.)
    actx = new AudioContext({ latencyHint: 'playback' });
    if (actx.state !== 'running') actx.resume().catch(() => {});
    return actx;
  }

  // Chrome may create the AudioContext suspended until there is a click in the frame.
  function resumeOnGesture() {
    if (actx && actx.state === 'suspended') actx.resume().catch(() => {});
  }
  window.addEventListener('pointerdown', resumeOnGesture, true);
  window.addEventListener('keydown', resumeOnGesture, true);

  const running = () => !!actx && actx.state === 'running';

  function stopVideoTracks(stream) {
    for (const t of stream.getVideoTracks()) t.stop(); // we only want the audio
  }

  // Two quirks of captureStream() in Chrome, verified in practice:
  // - a capture taken the instant the video starts playing may stay silent
  //   forever (hence the START_DELAY_MS wait and the zeros watchdog);
  // - only the most recent capture of a video receives audio: a new one silences
  //   the previous ones (so we never capture the same video twice needlessly).
  function capture(e) {
    if (e.stream) for (const t of e.stream.getTracks()) t.stop();
    if (e.source) e.source.disconnect();
    e.source = null;
    e.trackKey = '';
    e.hasAudio = false;
    try {
      e.stream = e.video.captureStream();
    } catch {
      e.stream = null; // cross-origin media without CORS: cannot be read
      return;
    }
    stopVideoTracks(e.stream);
    e.stream.addEventListener('addtrack', (ev) => {
      if (ev.track.kind === 'video') ev.track.stop();
    });
  }

  function createEntry(video) {
    const ctx = audioContext();
    const e = {
      video,
      id: `${frameKey}:${nextId++}`,
      stream: null,
      trackKey: '',
      source: null,
      hasAudio: false,
      raw: [null, null],
      lr: 0,
      kmono: 0,
      meters: [D.createChannel(), D.createChannel()],
      overlay: null,
      zeroSince: 0, // since when the capture has delivered only zeros
      retryMs: RETRY_MIN_MS,
    };
    capture(e);
    // Mono becomes L+R; stereo stays as is.
    e.mix = ctx.createGain();
    e.mix.channelCount = 2;
    e.mix.channelCountMode = 'explicit';
    e.mix.channelInterpretation = 'speakers';
    e.splitter = ctx.createChannelSplitter(2);
    e.analysers = [ctx.createAnalyser(), ctx.createAnalyser()];
    e.mix.connect(e.splitter);
    e.analysers.forEach((a, i) => {
      a.fftSize = FFT_SIZE;
      e.splitter.connect(a, i);
    });
    // ITU-R BS.1770 K-weighting (the basis of LUFS): +4 dB shelf at ~1.7 kHz
    // and high-pass at 38 Hz. In Web Audio the highpass Q is in dB: 0.5 = -6.02 dB.
    e.kShelf = ctx.createBiquadFilter();
    e.kShelf.type = 'highshelf';
    e.kShelf.frequency.value = 1681.97;
    e.kShelf.gain.value = 4;
    e.kHighpass = ctx.createBiquadFilter();
    e.kHighpass.type = 'highpass';
    e.kHighpass.frequency.value = 38.135;
    e.kHighpass.Q.value = -6.02;
    e.kSplitter = ctx.createChannelSplitter(2);
    e.kAnalysers = [ctx.createAnalyser(), ctx.createAnalyser()];
    e.mix.connect(e.kShelf);
    e.kShelf.connect(e.kHighpass);
    e.kHighpass.connect(e.kSplitter);
    e.kAnalysers.forEach((a, i) => {
      a.fftSize = FFT_SIZE;
      e.kSplitter.connect(a, i);
    });
    return e;
  }

  // The player swaps audio tracks when the source changes (ad, quality
  // change, another video): reconnect when the set of tracks changes.
  function refreshSource(e) {
    if (!e.stream) return;
    const tracks = e.stream.getAudioTracks().filter((t) => t.readyState === 'live');
    const key = tracks.map((t) => t.id).join(',');
    if (key === e.trackKey) return;
    e.trackKey = key;
    if (e.source) e.source.disconnect();
    e.source = null;
    e.hasAudio = tracks.length > 0;
    if (e.hasAudio) {
      e.source = actx.createMediaStreamSource(new MediaStream(tracks));
      e.source.connect(e.mix);
    }
  }

  function measure(e) {
    if (!e.source || !running()) {
      e.raw = [null, null];
      e.lr = 0;
      e.kmono = 0;
      return;
    }
    // Both channels are read in the same task, so the two blocks line up
    // sample by sample: that is what the L/R products below rely on.
    e.raw = [D.analyse(e.analysers[0], bufL), D.analyse(e.analysers[1], bufR)];
    e.lr = D.cross(bufL, bufR); // mean of L·R: phase correlation in the panel
    // K-weighted (loudness): power of each channel and of the mono mixdown.
    e.raw[0].kpow = D.analyse(e.kAnalysers[0], bufL).pow;
    e.raw[1].kpow = D.analyse(e.kAnalysers[1], bufR).pow;
    e.kmono = D.monoPow(bufL, bufR);
    watchdog(e);
  }

  // Video playing and capture delivering absolute zero: the capture died
  // (or the audio is digital silence). Recapture, with a growing interval.
  function watchdog(e) {
    const v = e.video;
    const playing = !v.paused && !v.ended && v.readyState >= 3;
    const zero = e.raw[0].peak === 0 && e.raw[1].peak === 0;
    if (!playing || !zero) {
      e.zeroSince = 0;
      if (!zero) e.retryMs = RETRY_MIN_MS;
      return;
    }
    const now = performance.now();
    if (!e.zeroSince) {
      e.zeroSince = now;
    } else if (now - e.zeroSince >= e.retryMs) {
      e.zeroSince = 0;
      e.retryMs = Math.min(e.retryMs * 2, RETRY_MAX_MS);
      capture(e);
      refreshSource(e);
    }
  }

  function destroyEntry(e) {
    if (e.source) e.source.disconnect();
    e.mix.disconnect();
    e.splitter.disconnect();
    e.kShelf.disconnect();
    e.kHighpass.disconnect();
    e.kSplitter.disconnect();
    if (e.stream) for (const t of e.stream.getTracks()) t.stop();
    if (e.overlay) e.overlay.host.remove();
  }

  function syncEntries() {
    const seen = new Set();
    for (const video of videos) {
      seen.add(video);
      let e = entries.get(video);
      if (!e) {
        // Only capture after the video has been playing for START_DELAY_MS.
        if (video.paused || video.readyState < 3) {
          playingSince.delete(video);
          continue;
        }
        const now = performance.now();
        if (!playingSince.has(video)) playingSince.set(video, now);
        if (now - playingSince.get(video) < START_DELAY_MS) continue;
        playingSince.delete(video);
        e = createEntry(video);
        entries.set(video, e);
      }
      refreshSource(e);
    }
    for (const video of playingSince.keys()) if (!seen.has(video)) playingSince.delete(video);
    for (const [video, e] of entries) {
      if (!seen.has(video)) {
        destroyEntry(e);
        entries.delete(video);
      }
    }
  }

  function teardown() {
    for (const e of entries.values()) destroyEntry(e);
    entries.clear();
    playingSince.clear();
    if (actx) actx.close().catch(() => {});
    actx = null;
  }

  // ---------------------------------------------------------------- panel

  function frameLabel() {
    const host = location.hostname;
    const q = new URLSearchParams(location.search);
    if (host === 'player.twitch.tv') {
      if (q.get('channel')) return q.get('channel');
      if (q.get('video')) return `VOD ${q.get('video')}`;
      return 'Twitch';
    }
    if (host === 'clips.twitch.tv') return q.get('clip') || 'Twitch clip';
    if (/(^|\.)twitch\.tv$/.test(host)) {
      return location.pathname.split('/').filter(Boolean)[0] || 'Twitch';
    }
    if (/(^|\.)youtube(-nocookie)?\.com$/.test(host)) {
      return document.title.replace(/ - YouTube$/, '') || 'YouTube';
    }
    return document.title || host || 'video';
  }

  function streamsWithAudio() {
    return [...entries.values()].filter((e) => e.hasAudio);
  }

  function connectPort() {
    if (port || !panelOpen) return;
    let p;
    try {
      p = chrome.runtime.connect({ name: 'decibar' });
    } catch {
      port = null;
      panelOpen = false;
      return;
    }
    port = p;
    postedStreams = false;
    p.onDisconnect.addListener(() => {
      void chrome.runtime.lastError; // panel closed or another tab active
      if (port !== p) return; // an old port we already replaced
      port = null;
      panelOpen = false;
      kick();
    });
  }

  function postLevels() {
    const list = streamsWithAudio();
    if (!list.length && !postedStreams) return; // nothing to show
    if (list.length) connectPort();
    if (!port) return;
    const base = frameLabel();
    const streams = list.map((e, i) => ({
      id: e.id,
      label: list.length > 1 ? `${base} #${i + 1}` : base,
      muted: e.video.muted || e.video.volume === 0,
      paused: e.video.paused,
      l: e.raw[0],
      r: e.raw[1],
      lr: e.lr, // mean L·R (raw signal)
      kmono: e.kmono, // K-weighted power of (L+R)/2
    }));
    try {
      port.postMessage({ type: 'levels', suspended: !running(), streams });
      postedStreams = streams.length > 0;
    } catch {
      // Dead port: close it on our side too and open a new one next tick.
      try {
        port.disconnect();
      } catch {
        // already gone
      }
      port = null;
    }
  }

  // -------------------------------------------------------------- overlay

  function setImportant(el, props) {
    for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, 'important');
  }

  function createOverlay() {
    const host = document.createElement('div');
    host.setAttribute('data-decibar', '');
    setImportant(host, {
      all: 'initial',
      position: 'fixed',
      display: 'block',
      left: '0px',
      top: '0px',
      width: '0px',
      height: '0px',
      margin: '0',
      padding: '0',
      border: '0',
      'pointer-events': 'none',
      'z-index': '2147483647',
      contain: 'strict',
    });
    const root = host.attachShadow({ mode: 'closed' });
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;width:100%;height:100%';
    root.append(canvas);
    return { host, canvas, g: canvas.getContext('2d'), key: '', hidden: false };
  }

  // Converts an object-position component ("50%", "12px") into an offset.
  function positionOffset(token, free) {
    if (!token) return free / 2;
    if (token.endsWith('%')) return (free * parseFloat(token)) / 100;
    if (token.endsWith('px')) return parseFloat(token);
    return free / 2;
  }

  // Rectangle (in the viewport) of the part of the video actually shown on screen,
  // excluding black bars (object-fit: contain) and cropping (cover).
  function visibleContentRect(video) {
    if (!video.videoWidth || !video.videoHeight) return null;
    if (
      video.checkVisibility &&
      !video.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    ) {
      return null;
    }
    const r = video.getBoundingClientRect();
    if (r.width < MIN_W || r.height < MIN_H) return null;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return null;

    const cs = getComputedStyle(video);
    const px = (v) => parseFloat(v) || 0;
    const left = px(cs.borderLeftWidth) + px(cs.paddingLeft);
    const right = px(cs.borderRightWidth) + px(cs.paddingRight);
    const top = px(cs.borderTopWidth) + px(cs.paddingTop);
    const bottom = px(cs.borderBottomWidth) + px(cs.paddingBottom);
    const bx = r.left + left;
    const by = r.top + top;
    const bw = r.width - left - right;
    const bh = r.height - top - bottom;
    if (bw <= 0 || bh <= 0) return null;

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    let cw = bw;
    let ch = bh;
    const fit = cs.objectFit;
    if (fit !== 'fill') {
      const contain = Math.min(bw / vw, bh / vh);
      const cover = Math.max(bw / vw, bh / vh);
      let scale = contain;
      if (fit === 'cover') scale = cover;
      else if (fit === 'none') scale = 1;
      else if (fit === 'scale-down') scale = Math.min(1, contain);
      cw = vw * scale;
      ch = vh * scale;
    }
    const [posX, posY] = (cs.objectPosition || '').split(/\s+/);
    const cx = bx + positionOffset(posX, bw - cw);
    const cy = by + positionOffset(posY, bh - ch);

    const x1 = Math.max(cx, bx);
    const y1 = Math.max(cy, by);
    const x2 = Math.min(cx + cw, bx + bw);
    const y2 = Math.min(cy + ch, by + bh);
    if (x2 - x1 < 1 || y2 - y1 < 1) return null;
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }

  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function hideOverlay(e) {
    const ov = e.overlay;
    if (!ov || ov.hidden) return;
    ov.host.style.setProperty('display', 'none', 'important');
    ov.hidden = true;
  }

  function drawOverlay(e, rect, now) {
    const sz = SIZES[settings.size] || SIZES.m;
    const margin = rect.h < 160 ? 4 : 8;
    const w = sz.pad * 2 + sz.bar * 2 + sz.gap;
    const h = Math.max(24, rect.h - margin * 2);
    const x = settings.side === 'left' ? rect.x + margin : rect.x + rect.w - margin - w;
    const y = rect.y + margin;
    const ov = e.overlay;
    if (ov.hidden) {
      ov.host.style.setProperty('display', 'block', 'important');
      ov.hidden = false;
    }
    const dpr = devicePixelRatio || 1;
    const key = `${x.toFixed(1)},${y.toFixed(1)},${w},${h.toFixed(1)},${dpr}`;
    if (key !== ov.key) {
      ov.key = key;
      setImportant(ov.host, {
        left: `${x}px`,
        top: `${y}px`,
        width: `${w}px`,
        height: `${h}px`,
      });
      ov.canvas.width = Math.round(w * dpr);
      ov.canvas.height = Math.round(h * dpr);
    }
    const g = ov.g;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = 'rgba(0, 0, 0, 0.5)';
    g.fillRect(0, 0, w, h);
    const barH = h - sz.pad * 2;
    D.drawBar(g, sz.pad, sz.pad, sz.bar, barH, e.meters[0]);
    D.drawBar(g, sz.pad + sz.bar + sz.gap, sz.pad, sz.bar, barH, e.meters[1]);
  }

  function frame() {
    rafId = 0;
    if (dead || overlayOn !== true) {
      for (const e of entries.values()) hideOverlay(e);
      return;
    }
    const now = performance.now();
    const fs = fullscreenElement();
    for (const e of entries.values()) {
      try {
        e.meters.forEach((m, i) => D.stepChannel(m, e.raw[i], now));
        // In fullscreen only the fullscreen element is rendered, so the
        // meter has to live inside it.
        let parent = document.documentElement;
        if (fs) parent = fs !== e.video && fs.contains(e.video) ? fs : null;
        const rect = parent && e.hasAudio ? visibleContentRect(e.video) : null;
        if (!rect) {
          hideOverlay(e);
          continue;
        }
        if (!e.overlay) e.overlay = createOverlay();
        if (e.overlay.host.parentNode !== parent) parent.appendChild(e.overlay.host);
        drawOverlay(e, rect, now);
      } catch (err) {
        report(err);
      }
    }
    if (entries.size) rafId = requestAnimationFrame(frame);
  }

  // ----------------------------------------------------------------- loop

  let lastError = '';

  function tick() {
    tickTimer = 0;
    if (!alive()) {
      shutdown();
      return;
    }
    if (!stateAsked && videos.length) askTabState();
    if (overlayOn === false && !panelOpen) {
      teardown(); // nobody watching: release the audio (a message restarts it)
      return;
    }
    try {
      syncEntries();
      for (const e of entries.values()) {
        try {
          measure(e);
        } catch (err) {
          report(err); // one bad player must not stop the others
          e.raw = [null, null];
        }
      }
      postLevels();
      if (overlayOn !== true) for (const e of entries.values()) hideOverlay(e);
      else if (entries.size && !rafId) rafId = requestAnimationFrame(frame);
    } catch (err) {
      report(err);
    } finally {
      // An exception must never stop the loop: the meter over the video would
      // keep drawing the last reading while the panel stopped getting data.
      if (!dead && !tickTimer) tickTimer = setTimeout(tick, videos.length ? MEASURE_MS : IDLE_POLL_MS);
    }
  }

  function report(err) {
    const text = String((err && err.stack) || err);
    if (text === lastError) return; // the same error 20 times per second is noise
    lastError = text;
    console.warn('[Decibar]', err);
  }

  function kick() {
    if (dead) return;
    if (tickTimer) clearTimeout(tickTimer);
    tickTimer = setTimeout(tick, 0);
  }

  function shutdown() {
    dead = true;
    if (tickTimer) clearTimeout(tickTimer);
    if (rafId) cancelAnimationFrame(rafId);
    teardown();
    window.removeEventListener('pointerdown', resumeOnGesture, true);
    window.removeEventListener('keydown', resumeOnGesture, true);
  }

  // ------------------------------------------------------------- settings

  function onSettings(next) {
    settings = { ...DEFAULTS, ...next };
    for (const e of entries.values()) if (e.overlay) e.overlay.key = '';
    kick();
  }

  chrome.storage.local.get(null).then(onSettings, () => onSettings({}));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || dead) return;
    const next = { ...settings };
    for (const [k, { newValue }] of Object.entries(changes)) next[k] = newValue;
    onSettings(next);
  });

  // Is the meter on videos on in this tab? (The background keeps it per tab.)
  function askTabState() {
    stateAsked = true;
    chrome.runtime
      .sendMessage({ type: 'decibar-tab-state' })
      .then((res) => {
        if (dead) return;
        overlayOn = res ? !!res.overlay : true;
        kick();
      })
      .catch(() => {
        overlayOn = true; // no answer: behave as before, meter on
        kick();
      });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || dead) return;
    // The panel announces when it opens, when this tab becomes active, and
    // every few seconds after that (so a lost connection comes back).
    if (msg.type === 'decibar-hello') {
      const wasOpen = panelOpen && port;
      panelOpen = true;
      if (!wasOpen) kick();
    }
    // Shortcut or panel checkbox switched the meter for this tab.
    if (msg.type === 'decibar-overlay') {
      overlayOn = !!msg.on;
      stateAsked = true;
      kick();
    }
  });

  // If the panel is already open when the page loads, it replies.
  chrome.runtime
    .sendMessage({ type: 'decibar-ping' })
    .then((res) => {
      if (res && res.open && !dead) {
        panelOpen = true;
        kick();
      }
    })
    .catch(() => {});
})();
