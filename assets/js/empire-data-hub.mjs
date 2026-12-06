// Public read-only data coordination. No storage, private data or order methods.
export function createHub(fetcher, clock = Date.now) {
  let pending = null, cached = null;
  async function request(path) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetcher(path, {method: 'GET', cache: 'no-store',
        headers: {Accept: 'application/json'}, signal: controller.signal});
      const body = await response.json();
      return {ok: response.ok, status: response.status, headers: response.headers,
        receivedAt: clock(), body};
    } finally { clearTimeout(timeout); }
  }
  const copy = s => ({ok: s.ok, status: s.status, headers: s.headers,
    receivedAt: s.receivedAt, json: async () => structuredClone(s.body)});
  async function prices() {
    const now = clock();
    if (pending) return copy(await pending);
    if (cached && now >= cached.started && now - cached.started < 15000) return copy(cached.snapshot);
    cached = null;
    pending = request('/api/genesis/prices').then(snapshot => {
      const d = snapshot.body;
      const stamp = Date.parse(d?.retrieved_at);
      const server = Date.parse(snapshot.headers.get('Date') || '');
      if (snapshot.ok && d?.schema_version === 1 && d.status === 'ok' &&
          d.source === 'HYPERLIQUID_PERP_MID' && d.market === 'hyperliquid_mainnet_perpetuals' &&
          d.quote_type === 'indicative_mid_usd' && d.prices && typeof d.prices === 'object' &&
          !Array.isArray(d.prices) && Number.isFinite(stamp) && Number.isFinite(server) &&
          Math.abs(server - stamp) <= 30000) cached = {started: now, snapshot};
      return snapshot;
    }).finally(() => { pending = null; });
    return copy(await pending);
  }
  async function dashboard(view) {
    if (!['live','home','signals','results'].includes(view)) throw Error('invalid view');
    const s = await request('/api/genesis/dashboard?view=' + view);
    if (!s.ok || s.body?.schema_version !== 1 || s.body.status !== 'ok' ||
        s.body.view !== view || !s.body.parts || typeof s.body.parts !== 'object') throw Error('dashboard unavailable');
    return s.body.parts;
  }
  return {prices, dashboard};
}
let singleton;
export function hub() {
  if (!singleton) singleton = createHub((...args) => fetch(...args));
  return singleton;
}
// Exactly one in-flight tick; stop when hidden, run once immediately on resume.
export function visiblePoll(run, interval, doc = document, timers = globalThis) {
  let timer = null, busy = false, resume = false, stopped = false;
  async function tick() {
    if (stopped || doc.hidden || busy) return;
    busy = true;
    try { await run(); } catch { /* consumers own unavailable state */ }
    finally {
      busy = false;
      if (resume) { resume = false; if (!stopped && !doc.hidden) void tick(); }
    }
  }
  function change() {
    if (timer !== null) { timers.clearInterval(timer); timer = null; }
    if (stopped || doc.hidden) { resume = false; return; }
    if (busy) resume = true; else void tick();
    timer = timers.setInterval(tick, interval);
  }
  doc.addEventListener('visibilitychange', change);
  change();
  return () => { stopped = true; change(); doc.removeEventListener('visibilitychange', change); };
}
