// Fake chrome.* for report.html: a synthetic 20-minute recording of four
// streams, with the same names as demo.html. backstage gets one channel
// with inverted phase halfway through.
(() => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const n = 20 * 60 * 4; // 20 min of 250 ms samples
  function stream(label, base, opts = {}) {
    const loud = [];
    const peak = [];
    const mono = [];
    const corr = [];
    let v = base;
    for (let i = 0; i < n; i++) {
      if (opts.gap && i >= opts.gap[0] && i < opts.gap[1]) {
        loud.push(null); // page reloaded: no readings
        peak.push(null);
        mono.push(null);
        corr.push(null);
        continue;
      }
      if (opts.silence && i >= opts.silence[0] && i < opts.silence[1]) {
        loud.push(-100);
        peak.push(-100);
        mono.push(-100);
        corr.push(null);
        continue;
      }
      v += (base - v) * 0.02 + (rnd() - 0.5) * 2.2;
      const l = v + (rnd() < 0.15 ? -12 * rnd() : 0);
      loud.push(Math.round(l * 10) / 10);
      peak.push(Math.round(Math.min(0, l + 7 + rnd() * 5) * 10) / 10);
      // Correlation, and mono = stereo + 10·log10((1 + corr) / 2).
      const c0 = opts.inverted && i >= opts.inverted ? -0.9 : opts.phase ?? 0.6;
      const c = Math.max(-1, Math.min(1, c0 + (rnd() - 0.5) * 0.1));
      corr.push(Math.round(c * 100) / 100);
      mono.push(Math.round((l + 10 * Math.log10(Math.max(1e-4, (1 + c) / 2))) * 10) / 10);
    }
    return { label, first: 0, loud, peak, mono, corr };
  }
  const report = {
    version: 2,
    start: new Date('2026-12-05T21:40:07').getTime(),
    bucketMs: 250,
    buckets: n,
    partial: false,
    streams: [
      stream('main_stage', -17),
      stream('commentary', -13, { gap: [2400, 2700], phase: 0.95 }),
      stream('side_stage', -26, { silence: [3200, 3500], phase: 0.8 }),
      stream('backstage', -19, { inverted: 2800 }), // one channel flipped at 21:51
    ],
  };
  window.chrome = { storage: { local: { get: async () => ({ report }) } } };
})();
