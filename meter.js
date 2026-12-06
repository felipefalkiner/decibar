// Decibar — meter measurement and drawing, in the style of the OBS mixer.
// Shared between the content script (meter over the video) and the panel.
// eslint-disable-next-line no-var, no-unused-vars
var Decibar = (() => {
  'use strict';

  const MIN_DB = -60;
  const YELLOW_DB = -20; // same default ranges as OBS
  const RED_DB = -9;
  const DECAY_DB_S = 20; // peak decay, in dB per second
  const HOLD_MS = 1500; // how long the peak marker holds still
  const RMS_TAU_S = 0.3; // RMS smoothing

  const ZONES = [
    { lo: MIN_DB, hi: YELLOW_DB, fg: '#4cff4c', bg: '#267f26' },
    { lo: YELLOW_DB, hi: RED_DB, fg: '#ffff4c', bg: '#7f7f26' },
    { lo: RED_DB, hi: 0, fg: '#ff4c4c', bg: '#7f2626' },
  ];

  const toDb = (lin) => (lin > 1e-6 ? 20 * Math.log10(lin) : -Infinity);
  const powToDb = (pow) => (pow > 1e-12 ? 10 * Math.log10(pow) : -Infinity);

  // Reads an AnalyserNode: peak (linear) and mean power of the block.
  function analyse(analyser, buf) {
    analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const s = buf[i];
      const a = s < 0 ? -s : s;
      if (a > peak) peak = a;
      sum += s * s;
    }
    return { peak, pow: sum / buf.length };
  }

  // Mean of L·R over two aligned blocks. With the mean powers of L and R it
  // gives the phase correlation: +1 identical, 0 unrelated, -1 inverted.
  function cross(l, r) {
    let sum = 0;
    for (let i = 0; i < l.length; i++) sum += l[i] * r[i];
    return sum / l.length;
  }

  // Mean power of the mono mixdown (L+R)/2.
  function monoPow(l, r) {
    let sum = 0;
    for (let i = 0; i < l.length; i++) {
      const m = (l[i] + r[i]) / 2;
      sum += m * m;
    }
    return sum / l.length;
  }

  // Phase correlation from summed L·R and channel powers; null in silence.
  function correlation(lr, powL, powR) {
    const d = Math.sqrt(powL * powR);
    return d > 1e-10 ? Math.max(-1, Math.min(1, lr / d)) : null;
  }

  // On-screen state of a channel: slowly decaying peak, held peak and RMS.
  function createChannel() {
    return { peak: -Infinity, hold: -Infinity, holdAt: 0, pow: 0, t: 0 };
  }

  // Advances a channel's ballistics. raw = { peak, pow } from the last reading,
  // or null when there is no signal (video without audio, stale reading).
  function stepChannel(ch, raw, now) {
    const dt = ch.t ? Math.min((now - ch.t) / 1000, 0.5) : 0;
    ch.t = now;
    const rawDb = raw ? toDb(raw.peak) : -Infinity;
    ch.peak = Math.max(rawDb, ch.peak - DECAY_DB_S * dt);
    if (ch.peak < MIN_DB - 10) ch.peak = -Infinity;
    if (ch.peak >= ch.hold) {
      ch.hold = ch.peak;
      ch.holdAt = now;
    } else if (now - ch.holdAt > HOLD_MS) {
      ch.hold = ch.peak;
    }
    const k = dt > 0 ? 1 - Math.exp(-dt / RMS_TAU_S) : 1;
    ch.pow += ((raw ? raw.pow : 0) - ch.pow) * k;
  }

  const rmsDb = (ch) => powToDb(ch.pow);

  function dbToFrac(db) {
    if (!(db > MIN_DB)) return 0;
    if (db >= 0) return 1;
    return (db - MIN_DB) / -MIN_DB;
  }

  function zoneOf(db) {
    for (let i = ZONES.length - 1; i >= 0; i--) if (db >= ZONES[i].lo) return ZONES[i];
    return ZONES[0];
  }

  // One vertical column: dark background per range, bright color up to the peak,
  // black line at the RMS and colored line at the held peak (as in OBS).
  function drawBar(g, x, y, w, h, ch) {
    const yOf = (db) => y + h * (1 - dbToFrac(db));
    const peakY = yOf(ch.peak);
    for (const z of ZONES) {
      const top = yOf(z.hi);
      const bottom = yOf(z.lo);
      g.fillStyle = z.bg;
      g.fillRect(x, top, w, bottom - top);
      const fillTop = Math.max(top, peakY);
      if (fillTop < bottom) {
        g.fillStyle = z.fg;
        g.fillRect(x, fillTop, w, bottom - fillTop);
      }
    }
    const lineH = Math.max(1, Math.round(h / 150));
    const rms = rmsDb(ch);
    if (rms > MIN_DB) {
      g.fillStyle = '#000';
      g.fillRect(x, yOf(rms) - lineH / 2, w, lineH);
    }
    if (ch.hold > MIN_DB) {
      g.fillStyle = zoneOf(ch.hold).fg;
      g.fillRect(x, Math.max(y, yOf(ch.hold) - lineH), w, lineH * 2);
    }
  }

  // dB scale (0 to -60, in steps of 6), right-aligned at x.
  function drawScale(g, x, y, h, color) {
    g.fillStyle = color;
    g.font = '10px system-ui, sans-serif';
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    const step = h < 160 ? 12 : 6;
    for (let db = 0; db >= MIN_DB; db -= step) {
      const ty = y + h * (1 - dbToFrac(db));
      g.fillRect(x - 3, Math.round(ty), 3, 1);
      g.fillText(String(db), x - 5, Math.min(Math.max(ty, y + 5), y + h - 5));
    }
  }

  // Loudness (LUFS) from the K-weighted power of each channel.
  const lufs = (kpowSum) => (kpowSum > 1e-12 ? -0.691 + 10 * Math.log10(kpowSum) : -Infinity);

  function formatDb(db) {
    if (!(db > -100)) return '-∞';
    return db.toFixed(1);
  }

  return {
    MIN_DB,
    toDb,
    powToDb,
    analyse,
    cross,
    monoPow,
    correlation,
    createChannel,
    stepChannel,
    rmsDb,
    drawBar,
    drawScale,
    lufs,
    formatDb,
  };
})();
