// Volume profile for the EAI Live Deck chart: how much volume traded at each price over a set of candles.
// Each candle's volume is spread evenly across its own high-low range, so a long candle contributes to
// every price it traded through rather than only to its close. Up candles count as buying volume and
// down candles as selling volume (a common approximation; true aggressor side needs trade data).
// Pure functions, no DOM: usable in the browser (window.EAIVolumeProfile) and in Node tests.
(function (root) {
  'use strict';
  const finite = v => typeof v === 'number' && Number.isFinite(v);

  // candles: [{o,h,l,c,v}], lo/hi: price range to bin, bins: number of rows, valueArea: share (0..1)
  function compute(candles, lo, hi, bins, valueArea = 0.7) {
    if (!Array.isArray(candles) || !finite(lo) || !finite(hi) || !(hi > lo) || !(bins >= 1)) return null;
    bins = Math.floor(bins);
    const step = (hi - lo) / bins, rows = [];
    for (let i = 0; i < bins; i++) rows.push({ lo: lo + i * step, hi: lo + (i + 1) * step, up: 0, dn: 0, total: 0 });
    let total = 0;
    for (const c of candles) {
      if (!c || !finite(c.h) || !finite(c.l) || !finite(c.v) || !finite(c.o) || !finite(c.c) || c.v <= 0 || c.h < c.l) continue;
      const up = c.c >= c.o, a = Math.max(lo, c.l), b = Math.min(hi, c.h);
      if (b < a) continue;                                  // candle entirely outside the range
      const span = c.h - c.l;
      if (span === 0) {                                     // a flat candle puts all its volume in one row
        const i = Math.min(bins - 1, Math.max(0, Math.floor((c.c - lo) / step)));
        rows[i][up ? 'up' : 'dn'] += c.v; rows[i].total += c.v; total += c.v; continue;
      }
      const i0 = Math.min(bins - 1, Math.max(0, Math.floor((a - lo) / step)));
      const i1 = Math.min(bins - 1, Math.max(0, Math.floor((b - lo) / step)));
      for (let i = i0; i <= i1; i++) {
        const overlap = Math.min(b, rows[i].hi) - Math.max(a, rows[i].lo);
        if (overlap <= 0) continue;
        const v = c.v * overlap / span;                     // share of this candle's range inside the row
        rows[i][up ? 'up' : 'dn'] += v; rows[i].total += v; total += v;
      }
    }
    if (!(total > 0)) return { rows, total: 0, max: 0, poc: -1, vaLow: -1, vaHigh: -1 };
    let poc = 0, max = 0;
    rows.forEach((r, i) => { if (r.total > max) { max = r.total; poc = i; } });
    // value area: grow from the point of control toward the heavier neighbour until it holds the share
    let a = poc, b = poc, inside = rows[poc].total;
    const want = total * Math.min(1, Math.max(0, valueArea));
    while (inside < want && (a > 0 || b < bins - 1)) {
      const below = a > 0 ? rows[a - 1].total : -1, above = b < bins - 1 ? rows[b + 1].total : -1;
      if (above >= below) { b++; inside += rows[b].total; } else { a--; inside += rows[a].total; }
    }
    return { rows, total, max, poc, vaLow: a, vaHigh: b };
  }

  const api = { compute };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EAIVolumeProfile = api;
})(typeof window !== 'undefined' ? window : globalThis);
