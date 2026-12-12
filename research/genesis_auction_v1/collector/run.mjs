#!/usr/bin/env node
// Genesis Auction v1 research trade collector: file-system wrapper around core.mjs.
// RESEARCH ONLY. Public market data, read-only; no credentials, orders or engine access.
// Not installed or scheduled by this repository. Installing it anywhere is a separate approved step.
//
//   node research/genesis_auction_v1/collector/run.mjs --out /path/to/archive --coins BTC,ETH,SOL
//
// Layout (append-only):
//   <out>/trades/<COIN>/<YYYY-MM-DDTHH>.jsonl       one normalized trade per line
//   <out>/attestations/<COIN>/<YYYY-MM-DDTHH>.json  hourly coverage attestation (written once)
//   <out>/events.jsonl                              connect, live, down (with gap start), stop
import fs from 'node:fs';
import path from 'node:path';
import { createCollector } from './core.mjs';

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const out = arg('out'), coins = (arg('coins') || '').split(',').filter(Boolean);
if (!out || !coins.length) {
  console.error('usage: run.mjs --out <dir> --coins BTC,ETH');
  process.exit(2);
}
if (typeof WebSocket !== 'function') {
  console.error('Node 22+ with a global WebSocket is required');
  process.exit(2);
}
const root = path.resolve(out);
const ensure = p => fs.mkdirSync(path.dirname(p), { recursive: true });
const tradeFile = (a, h) => path.join(root, 'trades', a, h + '.jsonl');
const attFile = (a, h) => path.join(root, 'attestations', a, h + '.json');

const c = createCollector({
  coins,
  deps: {
    WebSocket, now: () => Date.now(),
    setTimeout, clearTimeout, setInterval, clearInterval,
    appendTrade(a, h, line) { const f = tradeFile(a, h); ensure(f); fs.appendFileSync(f, line + '\n'); },
    appendEvent(line) { const f = path.join(root, 'events.jsonl'); ensure(f); fs.appendFileSync(f, line + '\n'); },
    readHour(a, h) { try { return fs.readFileSync(tradeFile(a, h), 'utf8'); } catch { return ''; } },
    writeAttestation(a, h, obj) {
      const f = attFile(a, h); ensure(f);
      fs.writeFileSync(f, JSON.stringify(obj) + '\n', { flag: 'wx' }); // never overwrite an attestation
    },
  },
});
c.start();
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { c.stop(); process.exit(0); });
