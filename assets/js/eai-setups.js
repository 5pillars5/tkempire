/* EAI Live Deck chart setups: Buy/Sell markers at confirmed support/resistance.
 * Walk-forward only: each marker is decided from candles that had already closed at that
 * point (pivots need 3 closed bars on each side; the setup needs one more closed bar to
 * confirm). Adding later candles never changes an earlier marker.
 * Targets (1H/4H/1D): ATR-based stop and 1R/2R/3R take-profits fixed when the setup confirms.
 * Page-computed chart study: not a Genesis signal and not advice. */
(function (root) {
  'use strict';
  var W = 3;
  function isHigh(c, j) { for (var k = j - W; k <= j + W; k++) if (k !== j && c[k].h > c[j].h) return false; return true; }
  function isLow(c, j) { for (var k = j - W; k <= j + W; k++) if (k !== j && c[k].l < c[j].l) return false; return true; }
  function avgRange(c, a, b) { var s = 0, m = 0; for (var k = Math.max(0, a); k <= b; k++) { s += (c[k].h - c[k].l) / c[k].c; m++; } return m ? s / m : 0; }
  // candles: [{t,o,h,l,c}], oldest first. The last candle is treated as live and never used.
  function computeSetups(candles, opts) {
    var c = Array.isArray(candles) ? candles : [], n = c.length, out = [], cl = [];
    var minTouches = (opts && opts.minTouches) || 2, cooldown = (opts && opts.cooldown) || 5;
    // Smallest level tolerance. 0.15% suits crypto; low-volatility markets (FX) pass a smaller floor so
    // the tolerance follows their own candle ranges. The default keeps scanner/scorecard results unchanged.
    var minTol = (opts && opts.minTol) || 0.0015;
    var lastBuy = -1e9, lastSell = -1e9;
    for (var i = 2 * W + 2; i <= n - 3; i++) {
      var tol = Math.max(minTol, avgRange(c, i - 20, i - 1) * 0.35);
      var j = i - W - 1;
      if (j >= W) {
        if (isHigh(c, j)) add(c[j].h, tol);
        if (isLow(c, j)) add(c[j].l, tol);
      }
      var prev = c[i - 1], cur = c[i], nx = c[i + 1], best = null;
      for (var q = 0; q < cl.length; q++) {
        var L = cl[q], v = L.v, hit = null;
        if (L.n < minTouches) continue;
        if (prev.c > v && cur.l <= v * (1 + tol) && cur.l >= v * (1 - 3 * tol) && cur.c > v && nx.c > cur.c) hit = ['BUY', 'support bounce'];
        else if (prev.c <= v && cur.c > v * (1 + tol * 0.5) && nx.c > v) hit = ['BUY', 'breakout'];
        else if (prev.c < v && cur.h >= v * (1 - tol) && cur.h <= v * (1 + 3 * tol) && cur.c < v && nx.c < cur.c) hit = ['SELL', 'resistance rejection'];
        else if (prev.c >= v && cur.c < v * (1 - tol * 0.5) && nx.c < v) hit = ['SELL', 'breakdown'];
        if (hit && (!best || L.n > best.touches)) best = { side: hit[0], kind: hit[1], level: v, touches: L.n };
      }
      if (best) {
        if (best.side === 'BUY' && i + 1 - lastBuy < cooldown) best = null;
        else if (best && best.side === 'SELL' && i + 1 - lastSell < cooldown) best = null;
      }
      if (best) {
        if (best.side === 'BUY') lastBuy = i + 1; else lastSell = i + 1;
        out.push({ i: i + 1, t: nx.t, side: best.side, kind: best.kind, level: best.level, touches: best.touches, price: nx.c });
      }
    }
    return out;
    function add(p, tol) {
      for (var k = 0; k < cl.length; k++) if (Math.abs(cl[k].v - p) / p < tol * 1.4) { cl[k].v = (cl[k].v * cl[k].n + p) / (cl[k].n + 1); cl[k].n++; return; }
      cl.push({ v: p, n: 1 });
    }
  }
  // Average true range over the 14 closed candles ending at index k (inclusive).
  function atrAt(c, k) {
    var s = 0, m = 0;
    for (var j = Math.max(1, k - 13); j <= k; j++) { s += Math.max(c[j].h - c[j].l, Math.abs(c[j].h - c[j - 1].c), Math.abs(c[j].l - c[j - 1].c)); m++; }
    return m ? s / m : 0;
  }
  // Stop and take-profit levels, fixed at the moment the setup confirmed (walk-forward).
  // Stop sits half an ATR beyond the level; risk is clamped to 0.5–2 ATR; TP1–TP3 = 1R, 2R, 3R.
  function withTargets(setup, candles) {
    var atr = atrAt(candles, setup.i), B = setup.side === 'BUY', e = setup.price;
    if (!(atr > 0)) return setup;
    var raw = B ? e - (setup.level - 0.5 * atr) : (setup.level + 0.5 * atr) - e;
    var risk = Math.min(2 * atr, Math.max(0.5 * atr, raw)), d = B ? 1 : -1;
    var out = {}; for (var k in setup) out[k] = setup[k];
    out.atr = atr; out.risk = risk; out.entry = e; out.stop = e - d * risk;
    out.targets = [1, 2, 3].map(function (r) { return e + d * risk * r; });
    return out;
  }
  // Walks the candles after the setup: which targets were reached and whether the stop was hit.
  // Conservative: if a candle touches the stop and a target, the stop counts first.
  // includeLive lets the newest (still-forming) candle count as a live touch.
  function trackOutcome(setup, candles, includeLive) {
    var B = setup.side === 'BUY', hits = [], stopped = null, last = candles.length - (includeLive ? 1 : 2);
    if (!setup.targets) return { hits: hits, stopped: null, status: 'none' };
    for (var j = setup.i + 1; j <= last; j++) {
      var k = candles[j];
      if (B ? k.l <= setup.stop : k.h >= setup.stop) { stopped = { i: j, t: k.t }; break; }
      for (var q = hits.length; q < 3; q++) {
        if (B ? k.h >= setup.targets[q] : k.l <= setup.targets[q]) hits.push({ n: q + 1, i: j, t: k.t }); else break;
      }
      if (hits.length === 3) break;
    }
    var status = stopped ? (hits.length ? 'stopped after TP' + hits.length : 'stopped') : hits.length === 3 ? 'TP3 reached' : hits.length ? 'TP' + hits.length + ' reached' : 'open';
    return { hits: hits, stopped: stopped, status: status };
  }
  // ---- Trend grade (B+/S+) ----
  // A setup is graded "plus" when it agrees with the higher-timeframe trend: 1H uses the 4H trend,
  // 4H uses the 1D trend (that timeframe's last CLOSED candle vs its EMA50); 1D uses its own close vs
  // EMA200. This is the filter chosen in-sample by the step-3 research. Causal: only data available
  // when the setup confirmed is used.
  function ema(c, n) { var k = 2 / (n + 1), o = new Array(c.length), e = c.length ? c[0].c : 0; for (var i = 0; i < c.length; i++) { e = i ? e + (c[i].c - e) * k : c[i].c; o[i] = e; } return o; }
  function htfTrend(htf, htfEma, step, ms) {
    var lo = 0, hi = htf.length - 1, idx = -1;
    while (lo <= hi) { var mid = (lo + hi) >> 1; if (htf[mid].t + step <= ms) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    if (idx < 50) return 0; return htf[idx].c > htfEma[idx] ? 1 : -1;
  }
  // closed/step: the setup's own series; htf/htfStep: the higher timeframe (omit for 1D).
  function makeGrader(closed, step, htf, htfStep) {
    var own = htf ? null : ema(closed, 200), hE = htf ? ema(htf, 50) : null;
    return function (z) {
      var tr = htf ? htfTrend(htf, hE, htfStep, closed[z.i].t + step) : (z.i >= 200 ? (closed[z.i].c > own[z.i] ? 1 : -1) : 0);
      if (!tr) return 'standard';
      return (z.side === 'BUY' ? tr > 0 : tr < 0) ? 'plus' : 'standard';
    };
  }
  // FX weekend: the underlying market is closed from Friday 17:00 to Sunday 17:00 New York time.
  // Perps keep trading 24/7, but those candles mostly drift on a stale reference price.
  var NY = null;
  function fxClosed(ms) {
    try { NY = NY || new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23' }); } catch (e) { return false; }
    var parts = NY.formatToParts(new Date(ms)), wd = '', hr = 0;
    for (var i = 0; i < parts.length; i++) { if (parts[i].type === 'weekday') wd = parts[i].value; else if (parts[i].type === 'hour') hr = +parts[i].value; }
    return (wd === 'Fri' && hr >= 17) || wd === 'Sat' || (wd === 'Sun' && hr < 17);
  }
  // Trend gate (research 2026-12-18, regime-study.js): a SELL setup counts as "gated" when the
  // coin is in a downtrend on the setup's own timeframe: close < EMA200 and EMA50 < EMA200 at the
  // confirming candle. Uses only candles up to that point. null when there is too little history.
  function gated(setup, candles, e50, e200) {
    if (!setup || setup.side !== 'SELL') return false;
    var i = setup.i;
    if (!(i >= 200) || !candles[i]) return null;
    e50 = e50 || ema(candles, 50); e200 = e200 || ema(candles, 200);
    return candles[i].c < e200[i] && e50[i] < e200[i];
  }
  var api = { gated: gated, fxClosed: fxClosed, computeSetups: computeSetups, withTargets: withTargets, trackOutcome: trackOutcome, atrAt: atrAt, ema: ema, htfTrend: htfTrend, makeGrader: makeGrader };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.EAISetups = api;
})(typeof window !== 'undefined' ? window : globalThis);
