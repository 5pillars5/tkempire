// Writes a synthetic collector session to <dir> through core.mjs with a fake socket and clock,
// using the same file layout as run.mjs. Used only by the cross-language test (test_end_to_end.py).
import fs from 'node:fs';
import path from 'node:path';
import { createCollector, HOUR } from './core.mjs';

const root = path.resolve(process.argv[2]);
const H0 = Number(process.argv[3]);
let now = H0 + 50 * 60_000, seq = 0;
const timers = new Map(), sockets = [];
class FakeWS { constructor() { this.sent = []; sockets.push(this); } send(x) { this.sent.push(x); } close() {} }
const add = (fn, ms, every) => { const id = ++seq; timers.set(id, { fn, at: now + ms, every }); return id; };
const ensure = p => fs.mkdirSync(path.dirname(p), { recursive: true });
const tf = (a, h) => path.join(root, 'trades', a, h + '.jsonl');
const c = createCollector({ coins: ['BTC'], deps: {
  WebSocket: FakeWS, now: () => now,
  setTimeout: (fn, ms) => add(fn, ms, 0), clearTimeout: id => timers.delete(id),
  setInterval: (fn, ms) => add(fn, ms, ms), clearInterval: id => timers.delete(id),
  appendTrade: (a, h, line) => { const f = tf(a, h); ensure(f); fs.appendFileSync(f, line + '\n'); },
  appendEvent: line => { const f = path.join(root, 'events.jsonl'); ensure(f); fs.appendFileSync(f, line + '\n'); },
  readHour: (a, h) => { try { return fs.readFileSync(tf(a, h), 'utf8'); } catch { return ''; } },
  writeAttestation: (a, h, o) => { const f = path.join(root, 'attestations', a, h + '.json'); ensure(f); fs.writeFileSync(f, JSON.stringify(o) + '\n', { flag: 'wx' }); },
} });
const advance = ms => { const end = now + ms; for (;;) { let n = null; for (const [id, t] of timers) if (t.at <= end && (!n || t.at < n[1].at)) n = [id, t]; if (!n) break; const [id, t] = n; now = t.at; if (t.every) t.at += t.every; else timers.delete(id); t.fn(); } now = end; };
const ws = () => sockets[sockets.length - 1];
const msg = o => ws().onmessage({ data: JSON.stringify(o) });
c.start(); ws().onopen(); msg({ channel: 'subscriptionResponse', data: { subscription: { type: 'trades', coin: 'BTC' } } });
let tid = 1;
// two full live hours with trades every 5 minutes; pongs keep the connection proven alive
while (now < H0 + 3 * HOUR + 5 * 60_000) {
  advance(15_000); msg({ channel: 'pong' });
  if (Math.floor(now / 1000) % 300 === 0) msg({ channel: 'trades', data: [{ coin: 'BTC', side: 'B', px: String(100 + (tid % 7)), sz: '0.5', hash: '0x', time: now - 30, tid: tid++, users: ['0xa', '0xb'] }] });
}
c.stop();
