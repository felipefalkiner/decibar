// Decibar — report: loudness chart per stream over time and a
// summary table, drawn on a canvas that becomes the PNG.
'use strict';

const SCALE = 2; // PNG at 2x so it stays sharp when shared
const W = 1600;
const PAD = 56;
const SURFACE = '#191919';
const TEXT = '#efefef';
const TEXT2 = '#9c9c9c';
const GRID = '#2c2c2c';
const ALARM = '#ff6b6b'; // as the panel's warnings
const MONO_WARN_LU = -6; // same threshold as the panel
// Categorical palette (dark mode), in fixed order; validated on the #191919 background.
const COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const SHORT_TERM_BUCKETS = 12; // 3 s with 250 ms samples
const SILENCE_LUFS = -60;
const CLIP_DBFS = -1;

const FONT = 'system-ui, "Segoe UI", sans-serif';

const nf1 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const pct = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });

const powOf = (l) => Math.pow(10, (l + 0.691) / 10);
const lufsOf = (p) => (p > 1e-12 ? -0.691 + 10 * Math.log10(p) : -Infinity);

function clock(ms, withSeconds = true) {
  return new Date(ms).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
  });
}

function duration(ms) {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (h) return `${h} h ${String(m).padStart(2, '0')} min`;
  if (m) return `${m} min ${String(ss).padStart(2, '0')} s`;
  return `${ss} s`;
}

// --------------------------------------------------------------- analysis

// Short-term loudness (3 s window), aligned to the global index.
// key: 'loud' (stereo) or 'mono' (mono mixdown).
function shortTerm(s, n, key = 'loud') {
  const out = new Array(n).fill(null);
  let sum = 0;
  let count = 0;
  const vals = s[key] || [];
  for (let j = 0; j < vals.length; j++) {
    if (vals[j] !== null) {
      sum += powOf(vals[j]);
      count++;
    }
    const drop = j - SHORT_TERM_BUCKETS;
    if (drop >= 0 && vals[drop] !== null) {
      sum -= powOf(vals[drop]);
      count--;
    }
    // Needs at least 1 s of readings in the window.
    if (vals[j] !== null && count >= 4) out[s.first + j] = lufsOf(Math.max(sum, 0) / count);
  }
  return out;
}

const meanLufs = (arr) => lufsOf(arr.reduce((acc, v) => acc + powOf(v), 0) / arr.length);

// Gate of BS.1770 integrated loudness: blocks above -70 LUFS and above the
// mean of those minus 10 LU. Returns the threshold (or null with no audio).
function gateOf(vals) {
  const abs = vals.filter((v) => v !== null && v > -70);
  if (!abs.length) return null;
  return Math.max(-70, meanLufs(abs) - 10);
}

// Integrated loudness with the two BS.1770 gates (-70 LUFS and -10 LU).
function integrated(vals) {
  const gate = gateOf(vals);
  if (gate === null) return -Infinity;
  const gated = vals.filter((v) => v !== null && v > gate);
  return gated.length ? meanLufs(gated) : -Infinity;
}

function summarize(s, bucketMs) {
  const present = s.loud.filter((v) => v !== null).length;
  const peaks = s.peak.filter((v) => v !== null);
  const stereo = integrated(s.loud);
  // Out of phase: share of audible blocks with negative L/R correlation.
  let audible = 0;
  let inverted = 0;
  if (s.corr) {
    s.loud.forEach((v, i) => {
      const c = s.corr[i];
      if (v === null || v < SILENCE_LUFS || c === null || c === undefined) return;
      audible++;
      if (c < 0) inverted++;
    });
  }
  return {
    integrated: stereo,
    phase: s.corr && audible ? inverted / audible : null,
    maxPeak: peaks.length ? Math.max(...peaks) : -Infinity,
    clip: present ? peaks.filter((v) => v > CLIP_DBFS).length / present : 0,
    silence: present ? s.loud.filter((v) => v !== null && v < SILENCE_LUFS).length / present : 0,
    measured: present * bucketMs,
  };
}

// ---------------------------------------------------------------- drawing

function niceTimeStep(totalMs, maxTicks) {
  const steps = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400].map((s) => s * 1000);
  return steps.find((st) => totalMs / st <= maxTicks) || steps[steps.length - 1];
}

function text(g, str, x, y, { size = 14, weight = 400, color = TEXT, align = 'left', base = 'alphabetic' } = {}) {
  g.font = `${weight} ${size}px ${FONT}`;
  g.fillStyle = color;
  g.textAlign = align;
  g.textBaseline = base;
  g.fillText(str, x, y);
}

function fmtMono(v) {
  if (v === null) return '—';
  if (v < -40) return '< -40 LU'; // the channels cancel almost completely
  return Math.abs(v) < 0.05 ? '0.0 LU' : `${nf1.format(v)} LU`;
}

function fmtLufs(v) {
  return v > -100 ? `${nf1.format(v)} LUFS` : '—';
}

function render(report) {
  const n = report.buckets;
  const bms = report.bucketMs;
  const end = report.start + n * bms;
  const streams = report.streams.map((s, i) => ({
    ...s,
    color: COLORS[i % COLORS.length],
    st: shortTerm(s, n),
    sum: summarize(s, bms),
  }));
  // Worst mono drop: the lowest (mono − stereo) short-term loudness over the
  // recording, where there is audio. An average would hide a problem that
  // lasts only part of the time. Reports before version 2 have no mono.
  for (const s of streams) {
    s.sum.mono = null;
    s.monoSt = null;
    if (!s.mono) continue;
    const mono = shortTerm(s, n, 'mono');
    let worst = Infinity;
    for (let i = 0; i < n; i++) {
      const st = s.st[i];
      if (st === null || mono[i] === null || st < SILENCE_LUFS) continue;
      worst = Math.min(worst, mono[i] - st);
    }
    if (worst === Infinity) continue;
    s.sum.mono = worst;
    // The mono curve (dashed) only where it diverges: otherwise it would
    // just shadow the stereo line.
    if (worst <= MONO_WARN_LU) s.monoSt = mono;
  }
  const anyMono = streams.some((s) => s.monoSt);
  const direct = streams.length <= 4; // direct labels only with up to 4 lines

  // Y-axis range from normal audio (excluding silences), in steps of 5 LU.
  // Anything below is pinned to the floor, labeled "≤ floor".
  const all = streams
    .flatMap((s) => s.st.filter((v) => v !== null && v > SILENCE_LUFS))
    .sort((a, b) => a - b);
  const lowData = all.length ? all[Math.floor(all.length * 0.02)] : -40;
  const highData = all.length ? all[all.length - 1] : -10;
  const yLo = Math.max(SILENCE_LUFS, Math.min(-20, Math.floor((lowData - 3) / 5) * 5));
  const yHi = Math.min(0, Math.ceil((highData + 2) / 5) * 5);
  const yStep = yHi - yLo > 40 ? 10 : 5;
  const clipped = streams.some((s) => s.st.some((v) => v !== null && v < yLo));

  // Layout.
  const titleY = PAD + 28;
  const subY = titleY + 30;
  const legendY = subY + 40;
  const chartTop = legendY + 34;
  const chartH = 460;
  const x0 = PAD + 64;
  const x1 = W - PAD - (direct ? 200 : 16);
  const plotW = x1 - x0;
  const chartBottom = chartTop + chartH;
  const tableTop = chartBottom + 72;
  const rowH = 36;
  const noteY = tableTop + rowH * (streams.length + 1) + 40;
  const H = noteY + 58 + PAD / 2;

  const canvas = document.getElementById('chart');
  canvas.width = W * SCALE;
  canvas.height = H * SCALE;
  const g = canvas.getContext('2d');
  g.setTransform(SCALE, 0, 0, SCALE, 0, 0);
  g.fillStyle = SURFACE;
  g.fillRect(0, 0, W, H);

  // Title.
  const day = new Date(report.start).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  text(g, 'Stream loudness over time', PAD, titleY, { size: 28, weight: 600 });
  const partial = report.partial ? ' · recording interrupted' : '';
  text(
    g,
    `${day} · ${clock(report.start)} → ${clock(end)} · ${duration(end - report.start)}${partial}`,
    PAD,
    subY,
    { size: 16, color: TEXT2 },
  );

  // Legend (always present with 2+ streams or a mono curve).
  if (streams.length > 1 || anyMono) {
    let lx = PAD;
    for (const s of streams) {
      g.strokeStyle = s.color;
      g.lineWidth = 2;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(lx, legendY - 5);
      g.lineTo(lx + 20, legendY - 5);
      g.stroke();
      text(g, s.label, lx + 28, legendY, { size: 14 });
      g.font = `400 14px ${FONT}`;
      lx += 28 + g.measureText(s.label).width + 28;
    }
    if (anyMono) {
      g.strokeStyle = TEXT2;
      g.lineWidth = 2;
      g.setLineDash([6, 5]);
      g.beginPath();
      g.moveTo(lx, legendY - 5);
      g.lineTo(lx + 24, legendY - 5);
      g.stroke();
      g.setLineDash([]);
      text(g, `mono mixdown (streams where it drops ${-MONO_WARN_LU} LU or more)`, lx + 32, legendY, { size: 14, color: TEXT2 });
    }
  }

  // Grid and Y axis.
  const yOf = (v) => chartTop + ((yHi - Math.max(yLo, Math.min(yHi, v))) / (yHi - yLo)) * chartH;
  for (let v = yHi; v >= yLo; v -= yStep) {
    g.fillStyle = GRID;
    g.fillRect(x0, Math.round(yOf(v)), plotW, 1);
    const label = v === yLo && clipped ? `≤ ${v}` : String(v);
    text(g, label, x0 - 10, yOf(v), { size: 13, color: TEXT2, align: 'right', base: 'middle' });
  }
  text(g, 'LUFS', x0 - 10, chartTop - 14, { size: 12, color: TEXT2, align: 'right' });

  // X axis: clock times.
  const xOfMs = (ms) => x0 + ((ms - report.start) / (end - report.start)) * plotW;
  const step = niceTimeStep(end - report.start, 10);
  const tz = new Date(report.start).getTimezoneOffset() * 60000;
  let tick = Math.ceil((report.start - tz) / step) * step + tz;
  for (; tick <= end; tick += step) {
    const x = xOfMs(tick);
    g.fillStyle = GRID;
    g.fillRect(Math.round(x), chartBottom, 1, 6);
    text(g, clock(tick, step < 60000), x, chartBottom + 24, { size: 13, color: TEXT2, align: 'center' });
  }
  g.fillStyle = '#444';
  g.fillRect(x0, chartBottom, plotW, 1);

  // Lines: power-averaged per pixel column when there are more samples
  // than pixels; gaps (stream absent) break the line.
  const xOfIdx = (i) => x0 + ((i + 0.5) / n) * plotW;
  const drawCurve = (vals, color, dashed) => {
    const pts = [];
    if (n <= plotW * 2) {
      for (let i = 0; i < n; i++) pts.push(vals[i] === null ? null : [xOfIdx(i), yOf(vals[i])]);
    } else {
      for (let c = 0; c < plotW; c++) {
        const a = Math.floor((c * n) / plotW);
        const b = Math.max(a + 1, Math.floor(((c + 1) * n) / plotW));
        let sum = 0;
        let cnt = 0;
        for (let i = a; i < b; i++) {
          if (vals[i] !== null) {
            sum += powOf(vals[i]);
            cnt++;
          }
        }
        pts.push(cnt ? [x0 + c + 0.5, yOf(lufsOf(sum / cnt))] : null);
      }
    }
    g.strokeStyle = color;
    g.lineWidth = dashed ? 1.5 : 2;
    g.setLineDash(dashed ? [6, 5] : []);
    g.lineJoin = 'round';
    g.lineCap = 'round';
    g.beginPath();
    let pen = false;
    for (const p of pts) {
      if (!p) {
        pen = false;
        continue;
      }
      if (pen) g.lineTo(p[0], p[1]);
      else g.moveTo(p[0], p[1]);
      pen = true;
    }
    g.stroke();
    g.setLineDash([]);
  };
  for (const s of streams) if (s.monoSt) drawCurve(s.monoSt, s.color, true);
  for (const s of streams) {
    drawCurve(s.st, s.color, false);
    let last = -1;
    for (let i = n - 1; i >= 0; i--) {
      if (s.st[i] !== null) {
        last = i;
        break;
      }
    }
    s.end = last >= 0 ? { x: xOfIdx(last), y: yOf(s.st[last]) } : null;
  }

  // End point with a ring in the background color, and non-colliding direct labels.
  for (const s of streams) {
    if (!s.end) continue;
    g.fillStyle = SURFACE;
    g.beginPath();
    g.arc(s.end.x, s.end.y, 6, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = s.color;
    g.beginPath();
    g.arc(s.end.x, s.end.y, 4, 0, Math.PI * 2);
    g.fill();
  }
  if (direct) {
    const labels = streams.filter((s) => s.end).sort((a, b) => a.end.y - b.end.y);
    const minGap = 20;
    labels.forEach((s, i) => {
      s.ly = Math.max(s.end.y, i ? labels[i - 1].ly + minGap : chartTop + 6);
    });
    for (let i = labels.length - 1; i >= 0; i--) {
      const maxY = i === labels.length - 1 ? chartBottom - 6 : labels[i + 1].ly - minGap;
      labels[i].ly = Math.min(labels[i].ly, maxY);
    }
    for (const s of labels) {
      const lx = x1 + 16;
      if (Math.abs(s.ly - s.end.y) > 2 || s.end.x < x1 - 2) {
        g.strokeStyle = '#555';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(s.end.x + 7, s.end.y);
        g.lineTo(lx - 4, s.ly);
        g.stroke();
      }
      g.font = `600 14px ${FONT}`;
      const name = s.label.length > 18 ? `${s.label.slice(0, 17)}…` : s.label;
      text(g, name, lx, s.ly, { size: 14, weight: 600, base: 'middle' });
    }
  }

  // Summary table.
  const loudest = Math.max(...streams.map((s) => s.sum.integrated));
  const cols = [
    { title: 'Stream', x: PAD, align: 'left' },
    { title: 'Integrated loudness', x: PAD + 340, align: 'right' },
    { title: 'Difference from loudest', x: PAD + 530, align: 'right' },
    { title: 'Worst mono drop', x: PAD + 670, align: 'right' },
    { title: 'Out of phase', x: PAD + 800, align: 'right' },
    { title: 'Max peak', x: PAD + 930, align: 'right' },
    { title: `Above ${CLIP_DBFS} dBFS`, x: PAD + 1080, align: 'right' },
    { title: 'Silence', x: PAD + 1200, align: 'right' },
    { title: 'Time measured', x: W - PAD, align: 'right' },
  ];
  for (const c of cols) text(g, c.title, c.x, tableTop, { size: 13, color: TEXT2, align: c.align });
  g.fillStyle = '#333';
  g.fillRect(PAD, tableTop + 12, W - PAD * 2, 1);
  streams.forEach((s, i) => {
    const y = tableTop + rowH * (i + 1);
    const d = s.sum;
    g.fillStyle = s.color;
    g.beginPath();
    g.arc(PAD + 6, y - 5, 5, 0, Math.PI * 2);
    g.fill();
    const diff = d.integrated > -100 && loudest > -100 ? d.integrated - loudest : null;
    const cells = [
      s.label,
      fmtLufs(d.integrated),
      diff === null ? '—' : Math.abs(diff) < 0.05 ? 'loudest' : `${nf1.format(diff)} LU`,
      fmtMono(d.mono),
      d.phase === null ? '—' : pct.format(d.phase),
      d.maxPeak > -100 ? `${nf1.format(d.maxPeak)} dBFS` : '—',
      pct.format(d.clip),
      pct.format(d.silence),
      duration(d.measured),
    ];
    // Mono far below stereo, or channels out of phase for a while: red.
    const alarm = [false, false, false, d.mono !== null && d.mono <= MONO_WARN_LU, d.phase !== null && d.phase >= 0.05];
    cells.forEach((v, k) => {
      const c = cols[k];
      const color = alarm[k] ? ALARM : TEXT;
      text(g, v, k === 0 ? c.x + 20 : c.x, y, { size: 15, weight: k <= 1 || alarm[k] ? 600 : 400, align: c.align, color });
    });
    g.fillStyle = '#262626';
    g.fillRect(PAD, y + 12, W - PAD * 2, 1);
  });

  text(
    g,
    'Loudness in approximate LUFS (BS.1770 K-weighting, 250 ms blocks, gates at -70 LUFS and -10 LU). ' +
      'Curve: short-term loudness (3 s).',
    PAD,
    noteY,
    { size: 12, color: TEXT2 },
  );
  text(
    g,
    'Worst mono drop: lowest short-term loudness of the L+R mixdown minus the stereo one (0 for identical channels, ' +
      'about -3 for unrelated ones; far lower means they cancel out, as on a phone speaker). ' +
      'Out of phase: time with negative L/R correlation.',
    PAD,
    noteY + 18,
    { size: 12, color: TEXT2 },
  );
  text(
    g,
    'Measured on each stream\'s audio, regardless of the player\'s volume and mute. Generated by Decibar.',
    PAD,
    noteY + 36,
    { size: 12, color: TEXT2 },
  );

  return { streams, n, x0, x1, plotW, chartTop, chartBottom, yOf, H, start: report.start, bms };
}

// ------------------------------------------------------------- interaction

function setupHover(geo) {
  const hover = document.getElementById('hover');
  const tip = document.getElementById('tip');
  const wrap = document.getElementById('wrap');
  hover.width = W * SCALE;
  hover.height = geo.H * SCALE;
  const g = hover.getContext('2d');

  function clear() {
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, hover.width, hover.height);
    tip.hidden = true;
  }

  hover.addEventListener('mouseleave', clear);
  hover.addEventListener('mousemove', (ev) => {
    const k = W / hover.clientWidth;
    const x = ev.offsetX * k;
    const y = ev.offsetY * k;
    if (x < geo.x0 || x > geo.x1 || y < geo.chartTop || y > geo.chartBottom) {
      clear();
      return;
    }
    const i = Math.min(geo.n - 1, Math.max(0, Math.floor(((x - geo.x0) / geo.plotW) * geo.n)));
    const cx = geo.x0 + ((i + 0.5) / geo.n) * geo.plotW;
    clear();
    g.setTransform(SCALE, 0, 0, SCALE, 0, 0);
    g.fillStyle = '#666';
    g.fillRect(cx, geo.chartTop, 1, geo.chartBottom - geo.chartTop);
    const rows = [];
    for (const s of geo.streams) {
      const v = s.st[i];
      if (v === null) continue;
      g.fillStyle = SURFACE;
      g.beginPath();
      g.arc(cx, geo.yOf(v), 6, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = s.color;
      g.beginPath();
      g.arc(cx, geo.yOf(v), 4, 0, Math.PI * 2);
      g.fill();
      rows.push({ s, v });
    }
    rows.sort((a, b) => b.v - a.v);
    tip.innerHTML = '';
    const t = document.createElement('div');
    t.className = 't';
    t.textContent = clock(geo.start + i * geo.bms);
    tip.append(t);
    if (!rows.length) {
      const r = document.createElement('div');
      r.textContent = 'no reading';
      tip.append(r);
    }
    for (const { s, v } of rows) {
      const r = document.createElement('div');
      r.className = 'row';
      const sw = document.createElement('span');
      sw.className = 'sw';
      sw.style.background = s.color;
      const name = document.createElement('span');
      name.textContent = s.label;
      const val = document.createElement('span');
      val.className = 'v';
      val.textContent = fmtLufs(v);
      r.append(sw, name, val);
      tip.append(r);
    }
    tip.hidden = false;
    const px = cx / k;
    const left = px + 16 + tip.offsetWidth > wrap.clientWidth ? px - 16 - tip.offsetWidth : px + 16;
    tip.style.left = `${left}px`;
    tip.style.top = `${geo.chartTop / k}px`;
  });
}

// --------------------------------------------------------------------- file

function fileName(report) {
  const d = new Date(report.start);
  const p = (x) => String(x).padStart(2, '0');
  return `decibar-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.png`;
}

function setupButtons(report) {
  const canvas = document.getElementById('chart');
  const status = document.getElementById('status');
  document.getElementById('download').addEventListener('click', () => {
    canvas.toBlob((blob) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fileName(report);
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }, 'image/png');
  });
  document.getElementById('copy').addEventListener('click', () => {
    canvas.toBlob(async (blob) => {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        status.textContent = 'Image copied.';
      } catch {
        status.textContent = 'Could not copy; use Download PNG.';
      }
      setTimeout(() => (status.textContent = ''), 3000);
    }, 'image/png');
  });
}

async function main() {
  const { report } = await chrome.storage.local.get('report');
  if (!report || !report.streams || !report.streams.length) {
    document.getElementById('none').hidden = false;
    document.querySelector('.bar').hidden = true;
    document.getElementById('wrap').hidden = true;
    return;
  }
  const geo = render(report);
  setupHover(geo);
  setupButtons(report);
}

main();
