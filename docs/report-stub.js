// Fake chrome.* for report.html: a synthetic 20-minute recording of four
// streams, with the same names as demo.html.
(() => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const n = 20 * 60 * 4; // 20 min of 250 ms samples
  function stream(label, base, opts = {}) {
    const loud = [];
    const peak = [];
    let v = base;
    for (let i = 0; i < n; i++) {
      if (opts.gap && i >= opts.gap[0] && i < opts.gap[1]) {
        loud.push(null); // page reloaded: no readings
        peak.push(null);
        continue;
      }
      if (opts.silence && i >= opts.silence[0] && i < opts.silence[1]) {
        loud.push(-100);
        peak.push(-100);
        continue;
      }
      const target = opts.ramp && i > opts.ramp[0] ? base + opts.ramp[1] : base;
      v += (target - v) * 0.02 + (rnd() - 0.5) * 2.2;
      const l = v + (rnd() < 0.15 ? -12 * rnd() : 0);
      loud.push(Math.round(l * 10) / 10);
      peak.push(Math.round(Math.min(0, l + 7 + rnd() * 5) * 10) / 10);
    }
    return { label, first: 0, loud, peak };
  }
  const report = {
    version: 1,
    start: new Date('2026-12-05T21:40:07').getTime(),
    bucketMs: 250,
    buckets: n,
    partial: false,
    streams: [
      stream('main_stage', -17),
      stream('commentary', -13, { gap: [2400, 2700] }),
      stream('side_stage', -26, { silence: [3200, 3500] }),
      stream('backstage', -21, { ramp: [2800, 6] }),
    ],
  };
  window.chrome = { storage: { local: { get: async () => ({ report }) } } };
})();
