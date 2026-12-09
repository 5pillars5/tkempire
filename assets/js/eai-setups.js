/* EAI Live Deck chart setups: Buy/Sell markers at confirmed support/resistance.
 * Walk-forward only: each marker is decided from candles that had already closed at that
 * point (pivots need 3 closed bars on each side; the setup needs one more closed bar to
 * confirm). Adding later candles never changes an earlier marker.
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
    var lastBuy = -1e9, lastSell = -1e9;
    for (var i = 2 * W + 2; i <= n - 3; i++) {
      var tol = Math.max(0.0015, avgRange(c, i - 20, i - 1) * 0.35);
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
  var api = { computeSetups: computeSetups };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.EAISetups = api;
})(typeof window !== 'undefined' ? window : globalThis);
