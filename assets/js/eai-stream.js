/* EAI Live Deck: live prices and candles from Hyperliquid's public WebSocket.
 * Read-only market data: no keys, no orders. The page keeps its 4-second polling as an automatic
 * fallback whenever the stream is down or a coin goes quiet. */
(function (root) {
  'use strict';
  var URL_WS = 'wss://api.hyperliquid.xyz/ws';
  function num(v) { var n = typeof v === 'number' ? v : (typeof v === 'string' && /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(v) ? Number(v) : NaN); return isFinite(n) ? n : null; }
  // allMids message -> {coin: price}. Unknown shapes return null.
  function parseMids(msg) {
    if (!msg || msg.channel !== 'allMids' || !msg.data || typeof msg.data.mids !== 'object' || msg.data.mids === null) return null;
    var out = {}, m = msg.data.mids;
    for (var k in m) if (Object.prototype.hasOwnProperty.call(m, k) && k.length <= 40) { var n = num(m[k]); if (n !== null && n > 0) out[k] = n; }
    return out;
  }
  // candle message for exactly this coin/interval -> {t,o,h,l,c,v(USD)}; anything else -> null.
  function parseCandle(msg, coin, interval) {
    if (!msg || msg.channel !== 'candle' || !msg.data) return null;
    var d = msg.data; if (d.s !== coin || d.i !== interval) return null;
    var t = Number(d.t), o = num(d.o), h = num(d.h), l = num(d.l), c = num(d.c), v = num(d.v);
    if (!isFinite(t) || !(o > 0) || !(h > 0) || !(l > 0) || !(c > 0) || v === null || v < 0) return null;
    if (h < l || h < Math.max(o, c) || l > Math.min(o, c)) return null;
    return { t: t, o: o, h: h, l: l, c: c, v: v * c };
  }
  // Update the forming candle or append a new one. Returns 'update', 'new', 'old' or 'none'.
  function mergeCandle(candles, k, max) {
    if (!candles.length) return 'none';
    var last = candles[candles.length - 1];
    if (k.t === last.t) { last.h = Math.max(last.h, k.h); last.l = Math.min(last.l, k.l); last.c = k.c; last.v = k.v; return 'update'; }
    if (k.t > last.t) { candles.push(k); if (candles.length > (max || 300)) candles.shift(); return 'new'; }
    return 'old';
  }
  // Connection manager: subscribes to all mid prices (main dex + extra dexes) and one candle feed.
  function Stream(opts) {
    var WS = opts.WebSocket || root.WebSocket, ws = null, wanted = null, current = null, backoff = 1000, timer = null, ping = null, stopped = false;
    var dexes = opts.dexes || [];
    function send(o) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); } catch (e) {} }
    function subCandle(c, on) { if (c) send({ method: on ? 'subscribe' : 'unsubscribe', subscription: { type: 'candle', coin: c.coin, interval: c.interval } }); }
    function open() {
      if (stopped || !WS) return;
      try { ws = new WS(opts.url || URL_WS); } catch (e) { retry(); return; }
      ws.onopen = function () {
        backoff = 1000; send({ method: 'subscribe', subscription: { type: 'allMids' } });
        for (var i = 0; i < dexes.length; i++) send({ method: 'subscribe', subscription: { type: 'allMids', dex: dexes[i] } });
        current = wanted; subCandle(current, true);
        clearInterval(ping); ping = setInterval(function () { send({ method: 'ping' }); }, 30000);
        if (opts.onState) opts.onState('open');
      };
      ws.onmessage = function (ev) {
        var msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.channel === 'allMids') { var m = parseMids(msg); if (m && opts.onMids) opts.onMids(m); }
        else if (msg.channel === 'candle' && current) { var k = parseCandle(msg, current.coin, current.interval); if (k && opts.onCandle) opts.onCandle(k, current); }
      };
      ws.onclose = function () { clearInterval(ping); if (opts.onState) opts.onState('closed'); retry(); };
      ws.onerror = function () { try { ws.close(); } catch (e) {} };
    }
    function retry() { if (stopped) return; clearTimeout(timer); timer = setTimeout(open, backoff); backoff = Math.min(30000, backoff * 2); }
    return {
      start: function () { stopped = false; open(); return this; },
      setCandle: function (coin, interval) { var next = coin ? { coin: coin, interval: interval } : null; subCandle(current, false); wanted = next; current = next; subCandle(current, true); },
      stop: function () { stopped = true; clearTimeout(timer); clearInterval(ping); try { ws && ws.close(); } catch (e) {} }
    };
  }
  var api = { parseMids: parseMids, parseCandle: parseCandle, mergeCandle: mergeCandle, Stream: Stream, URL_WS: URL_WS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.EAIStream = api;
})(typeof window !== 'undefined' ? window : globalThis);
