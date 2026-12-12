// Genesis Auction v1 research trade collector: core logic, no I/O of its own.
// RESEARCH ONLY: public market data, read-only. No keys, no orders, no engine imports, no scheduler.
// Not installed anywhere by this repository. Running it is a separate, explicitly approved step.
//
// Records Hyperliquid public `trades` (coin, time, tid, px, sz) with the collector's receive time.
// Wallet identifiers (`users`) and the transaction hash are dropped. Prices and sizes stay exact strings.
// Liveness is proven by pong replies, not by trade traffic, so a quiet market is not a gap.
// Any period without a live, subscribed connection is a gap. Hourly attestations are written once an
// hour has closed plus a grace period; an hour is verified only if it had no gap at all.
import { createHash } from 'node:crypto';

export const VENUE = 'hyperliquid';
export const HOUR = 3_600_000;
export const DEFAULTS = Object.freeze({
  url: 'wss://api.hyperliquid.xyz/ws',
  pingMs: 15_000,          // client heartbeat
  silenceMs: 45_000,       // no message at all (pong included) for this long = connection dead
  graceMs: 120_000,        // wait this long after an hour ends before attesting it (late messages)
  backoffMs: [1_000, 2_000, 5_000, 10_000, 30_000],
});

const COIN = /^[A-Z0-9]{1,20}$/;
const DECIMAL = /^(?:0|[1-9]\d{0,14})(?:\.\d{1,12})?$/;

export function normalizeTrade(raw, coins, receivedMs) {
  if (!raw || typeof raw !== 'object') return null;
  const { coin, time, tid, px, sz } = raw;
  if (typeof coin !== 'string' || !coins.has(coin)) return null;
  if (!Number.isSafeInteger(time) || time <= 0 || !Number.isSafeInteger(tid) || tid < 0) return null;
  if (typeof px !== 'string' || typeof sz !== 'string' || !DECIMAL.test(px) || !DECIMAL.test(sz)) return null;
  if (Number(px) <= 0 || Number(sz) <= 0) return null;
  // users, hash and side are intentionally not kept
  return { venue: VENUE, asset: coin, event_ms: time, received_ms: receivedMs, tid, price: px, size: sz };
}

export const hourKey = ms => new Date(Math.floor(ms / HOUR) * HOUR).toISOString().slice(0, 13); // YYYY-MM-DDTHH

/**
 * deps: { WebSocket, now(), setTimeout, clearTimeout, setInterval, clearInterval,
 *         appendTrade(asset, hourKey, line), appendEvent(line), readHour(asset, hourKey) -> string,
 *         writeAttestation(asset, hourKey, obj) }
 */
export function createCollector({ coins, options = {}, deps }) {
  const cfg = { ...DEFAULTS, ...options };
  const set = new Set(coins);
  if (!set.size || [...set].some(c => !COIN.test(c))) throw new Error('invalid coin list');
  const d = deps;
  let ws = null, gen = 0, lastMsg = 0, attempt = 0, stopped = false;
  let liveSince = null;                // ms when the current connection became subscribed to every coin
  const gaps = [];                     // [start, end) intervals with no live subscription; open gap has end=null
  const attested = new Set();          // `${asset}|${hourKey}`
  let started = null;
  const timers = [];
  const event = (type, extra = {}) => d.appendEvent(JSON.stringify({ t: d.now(), type, gen, ...extra }));

  function openGap(at, reason) {
    const g = gaps[gaps.length - 1];
    if (!g || g.end !== null) gaps.push({ start: at, end: null, reason });
  }
  function closeGap(at) {
    const g = gaps[gaps.length - 1];
    if (g && g.end === null) g.end = at;
  }

  function connect() {
    if (stopped) return;
    const my = ++gen, acked = new Set();
    let sock;
    try { sock = new d.WebSocket(cfg.url); } catch (e) { event('connect_error', { error: String(e).slice(0, 120) }); return retry(); }
    ws = sock; lastMsg = d.now();
    event('connecting');
    sock.onopen = () => {
      if (my !== gen) return;
      event('open');
      for (const coin of set) sock.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }));
    };
    sock.onmessage = msg => {
      if (my !== gen) return;
      const received = d.now();
      lastMsg = received;
      let m; try { m = JSON.parse(msg.data); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.channel === 'subscriptionResponse') {
        const s = m.data && m.data.subscription;
        if (s && s.type === 'trades' && set.has(s.coin)) acked.add(s.coin);
        if (acked.size === set.size && liveSince === null) {
          liveSince = received; attempt = 0; closeGap(received); event('live', { coins: [...set] });
        }
        return;
      }
      if (m.channel !== 'trades' || !Array.isArray(m.data)) return;
      for (const raw of m.data) {
        const t = normalizeTrade(raw, set, received);
        if (t) d.appendTrade(t.asset, hourKey(t.event_ms), JSON.stringify(t));
      }
    };
    const down = reason => {
      if (my !== gen) return;
      gen++;                              // retire this connection; its late callbacks are ignored
      const at = liveSince === null ? d.now() : Math.min(d.now(), lastMsg);  // last proof of life
      liveSince = null;
      openGap(at, reason);
      event('down', { reason, gap_from: at });
      try { sock.close(); } catch {}
      retry();
    };
    sock.onclose = () => down('close');
    sock.onerror = () => down('error');
    sock._down = down;
  }

  function retry() {
    if (stopped) return;
    const wait = cfg.backoffMs[Math.min(attempt, cfg.backoffMs.length - 1)];
    attempt++;
    timers.push(d.setTimeout(connect, wait));
  }

  function heartbeat() {
    if (!ws || stopped) return;
    if (d.now() - lastMsg > cfg.silenceMs && ws._down) { ws._down('silence'); return; }
    try { ws.send(JSON.stringify({ method: 'ping' })); } catch {}
  }

  // Attest every closed hour (after grace) that this collector observed from its start.
  function attest() {
    const now = d.now();
    const lastClosedEnd = Math.floor((now - cfg.graceMs) / HOUR) * HOUR;
    for (let h = Math.ceil(started / HOUR) * HOUR; h + HOUR <= lastClosedEnd; h += HOUR) {
      for (const asset of set) {
        const key = `${asset}|${hourKey(h)}`;
        if (attested.has(key)) continue;
        const end = h + HOUR;
        const overlapping = gaps.filter(g => g.start < end && (g.end === null || g.end > h))
          .map(g => [Math.max(g.start, h), g.end === null ? end : Math.min(g.end, end)]);
        const body = d.readHour(asset, hourKey(h)) || '';
        const att = {
          venue: VENUE, asset, start_ms: h, end_ms: end, known_ms: now,
          verified: overlapping.length === 0,
          gaps: overlapping,
          trade_lines: body ? body.split('\n').filter(Boolean).length : 0,
          sha256: createHash('sha256').update(body).digest('hex'),
          evidence_id: `${VENUE}:${asset}:${hourKey(h)}:${createHash('sha256').update(body).digest('hex').slice(0, 16)}`,
          collector: 'genesis-auction-v1-research',
        };
        d.writeAttestation(asset, hourKey(h), att);
        attested.add(key);
      }
    }
  }

  return {
    start() {
      started = d.now();
      openGap(started, 'startup');         // nothing is covered until the first full subscription
      event('start', { coins: [...set] });
      connect();
      timers.push(d.setInterval(heartbeat, cfg.pingMs));
      timers.push(d.setInterval(attest, 60_000));
    },
    stop() {
      stopped = true; openGap(d.now(), 'stopped'); event('stop');
      for (const t of timers) { d.clearTimeout(t); d.clearInterval(t); }
      if (ws) { gen++; try { ws.close(); } catch {} }
      attest();
    },
    _state: () => ({ gen, liveSince, gaps: gaps.map(g => ({ ...g })), attested: [...attested] }),
    _attest: attest,
  };
}
