// Offline tests for the research trade collector core: fake WebSocket, fake clock, in-memory files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCollector, normalizeTrade, hourKey, HOUR } from './core.mjs';

const H0 = Date.parse('2026-12-11T10:00:00Z');

function harness(coins = ['BTC', 'ETH'], t0 = H0 + 10 * 60_000) {
  let now = t0, seq = 0;
  const timers = new Map(), sockets = [], files = {}, events = [], atts = {};
  class FakeWS {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; sockets.push(this); }
    send(x) { this.sent.push(JSON.parse(x)); }
    close() { this.closed = true; }
  }
  const add = (fn, ms, every) => { const id = ++seq; timers.set(id, { fn, at: now + ms, every }); return id; };
  const deps = {
    WebSocket: FakeWS, now: () => now,
    setTimeout: (fn, ms) => add(fn, ms, 0), clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => add(fn, ms, ms), clearInterval: id => timers.delete(id),
    appendTrade: (a, h, line) => { (files[`${a}|${h}`] ??= []).push(line); },
    appendEvent: line => events.push(JSON.parse(line)),
    readHour: (a, h) => (files[`${a}|${h}`] || []).map(l => l + '\n').join(''),
    writeAttestation: (a, h, obj) => { assert.ok(!atts[`${a}|${h}`], 'attestations are written once'); atts[`${a}|${h}`] = obj; },
  };
  const c = createCollector({ coins, deps });
  const h = {
    c, sockets, files, events, atts,
    get now() { return now; },
    advance(ms) {   // run timers in time order
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        const [id, t] = next; now = t.at;
        if (t.every) t.at += t.every; else timers.delete(id);
        t.fn();
      }
      now = end;
    },
    ws: () => sockets[sockets.length - 1],
    open() { const w = h.ws(); w.onopen(); return w; },
    msg(obj, w = h.ws()) { w.onmessage({ data: JSON.stringify(obj) }); },
    ack(coin, w = h.ws()) { h.msg({ channel: 'subscriptionResponse', data: { method: 'subscribe', subscription: { type: 'trades', coin } } }, w); },
    live() { const w = h.open(); for (const c of coins) h.ack(c, w); return w; },
    pong(w = h.ws()) { h.msg({ channel: 'pong' }, w); },
  };
  return h;
}
const trade = (coin, time, tid, px = '100.5', sz = '0.25') =>
  ({ coin, side: 'B', px, sz, hash: '0xabc', time, tid, users: ['0xbuyer', '0xseller'] });

test('normalization keeps exact strings and drops wallet identifiers', () => {
  const t = normalizeTrade(trade('BTC', H0, 7), new Set(['BTC']), H0 + 30);
  assert.deepEqual(t, { venue: 'hyperliquid', asset: 'BTC', event_ms: H0, received_ms: H0 + 30, tid: 7, price: '100.5', size: '0.25' });
  assert.ok(!('users' in t) && !('hash' in t));
  for (const bad of [trade('DOGE', H0, 1), trade('BTC', 1.5, 1), trade('BTC', H0, -1), trade('BTC', H0, 1, '1e5'),
    trade('BTC', H0, 1, '100', '0'), trade('BTC', H0, 1, 100), null, 'x'])
    assert.equal(normalizeTrade(bad, new Set(['BTC']), H0), null, JSON.stringify(bad));
});

test('subscribes every coin and is live only after every subscription is acknowledged', () => {
  const h = harness();
  h.c.start();
  const w = h.open();
  assert.deepEqual(w.sent.map(m => m.subscription), [{ type: 'trades', coin: 'BTC' }, { type: 'trades', coin: 'ETH' }]);
  h.ack('BTC');
  assert.equal(h.c._state().liveSince, null, 'one of two acknowledged is not live');
  h.ack('ETH');
  assert.equal(h.c._state().liveSince, h.now);
});

test('trades are written per coin and hour with receipt time; other channels and junk are ignored', () => {
  const h = harness();
  h.c.start(); h.live();
  h.advance(5000);
  h.msg({ channel: 'trades', data: [trade('BTC', h.now - 40, 1), trade('ETH', h.now - 40, 2), trade('XRP', h.now, 3)] });
  h.msg({ channel: 'l2Book', data: {} });
  h.ws().onmessage({ data: '{' });
  const btc = h.files[`BTC|${hourKey(h.now)}`].map(JSON.parse);
  assert.equal(btc.length, 1);
  assert.equal(btc[0].received_ms, h.now);
  assert.equal(h.files[`ETH|${hourKey(h.now)}`].length, 1);
});

test('heartbeat pings, and silence (no pong) drops the connection and opens a gap at the last message', () => {
  const h = harness();
  h.c.start(); h.live();
  const liveAt = h.now;
  h.advance(15_000);
  assert.ok(h.ws().sent.some(m => m.method === 'ping'));
  h.pong();
  const lastProof = h.now;
  h.advance(60_000);       // pings go out, nothing comes back
  const st = h.c._state();
  assert.equal(st.liveSince, null);
  const g = st.gaps.at(-1);
  assert.equal(g.start, lastProof, 'gap starts at the last proof of life');
  assert.equal(g.end, null);
  assert.ok(h.sockets[0].closed);
  assert.ok(liveAt < lastProof);
});

test('a quiet market with pongs is not a gap', () => {
  const h = harness();
  h.c.start(); h.live();
  for (let i = 0; i < 20; i++) { h.advance(15_000); h.pong(); }
  assert.equal(h.c._state().gaps.filter(g => g.reason !== 'startup').length, 0);
});

test('reconnect closes the gap at the new live time; messages from the old socket are ignored', () => {
  const h = harness();
  h.c.start(); h.live();
  const old = h.ws();
  h.advance(2000); h.pong();
  const lastProof = h.now;
  old.onclose();
  h.advance(1000);                      // first backoff
  assert.equal(h.sockets.length, 2);
  h.live();
  const g = h.c._state().gaps.at(-1);
  assert.deepEqual([g.start, g.end], [lastProof, h.now]);
  h.msg({ channel: 'trades', data: [trade('BTC', h.now, 99)] }, old);
  assert.equal((h.files[`BTC|${hourKey(h.now)}`] || []).length, 0, 'retired socket cannot write');
  old.onerror();                        // late callback from the retired socket
  assert.equal(h.sockets.length, 2, 'no extra reconnect');
});

test('hourly attestations: verified only for gap-free closed hours, after the grace period, written once', () => {
  const h = harness(['BTC'], H0 + 50 * 60_000);
  h.c.start(); h.live();
  const keepAlive = ms => { for (let t = 0; t < ms; t += 15_000) { h.advance(15_000); h.pong(); } };
  keepAlive(10 * 60_000);                               // into hour H0+1h
  h.msg({ channel: 'trades', data: [trade('BTC', H0 + HOUR + 1000, 1), trade('BTC', H0 + HOUR + 2000, 2)] });
  keepAlive(HOUR);                                      // hour H0+1h fully live
  // drop in the middle of hour H0+2h
  h.ws().onclose(); h.advance(1000); h.live();
  keepAlive(HOUR + 3 * 60_000);                         // beyond H0+3h + grace
  const a0 = h.atts[`BTC|${hourKey(H0)}`];
  const a1 = h.atts[`BTC|${hourKey(H0 + HOUR)}`];
  const a2 = h.atts[`BTC|${hourKey(H0 + 2 * HOUR)}`];
  assert.equal(a0, undefined, 'the partial hour the collector started in is never attested');
  assert.equal(a1.verified, true);
  assert.deepEqual(a1.gaps, []);
  assert.equal(a1.trade_lines, 2);
  assert.match(a1.sha256, /^[0-9a-f]{64}$/);
  assert.ok(a1.known_ms >= a1.end_ms + 120_000, 'attested only after the grace period');
  assert.equal(a2.verified, false);
  assert.equal(a2.gaps.length, 1);
  const before = Object.keys(h.atts).length;
  h.c._attest(); h.c._attest();
  assert.equal(Object.keys(h.atts).length, before, 'no re-attestation');
});

test('stop opens a final gap and never attests an unfinished hour', () => {
  const h = harness(['BTC']);
  h.c.start(); h.live();
  h.advance(30_000);
  h.c.stop();
  assert.equal(Object.keys(h.atts).length, 0);
  assert.equal(h.events.at(-1).type, 'stop');
});
