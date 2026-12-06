// TK Empire header ticker: live Hyperliquid perp mids (indicative, not executable).
// Fills every element with class "tk-ticker". Rolls between assets and flashes
// green/red when a price moves. Text only (textContent), no HTML injection.
(() => {
  'use strict';
  const ASSETS = ['BNB', 'SOL', 'APT'];
  const ROTATE_MS = 3600, REFRESH_MS = 15000, MAX_AGE_MS = 45000;
  const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  let prices = {}, prev = {}, fetchedAt = 0, index = 0, nodes = [];
  const fmt = n => '$' + new Intl.NumberFormat('en-US', {minimumFractionDigits: n < 1 ? 3 : 2, maximumFractionDigits: n < 1 ? 4 : 2}).format(n);
  const now = () => (typeof tkNow === 'function' ? tkNow() : Date.now());

  function mount() {
    nodes = [...document.querySelectorAll('.tk-ticker')];
    nodes.forEach(node => {
      if (node.dataset.ready) return;
      node.dataset.ready = '1';
      node.setAttribute('role', 'status');
      node.setAttribute('aria-live', 'off');
      node.title = 'Hyperliquid perpetual mid-price (indicative)';
      const dot = document.createElement('span'); dot.className = 'tk-ticker__dot';
      const win = document.createElement('span'); win.className = 'tk-ticker__window';
      const item = document.createElement('span'); item.className = 'tk-ticker__item';
      const sym = document.createElement('b'); const val = document.createElement('span');
      item.append(sym, val); win.append(item); node.append(dot, win);
    });
  }

  function paint(animate) {
    const live = fetchedAt && Date.now() - fetchedAt <= MAX_AGE_MS;
    const asset = ASSETS[index % ASSETS.length];
    const v = live ? prices[asset] : undefined;
    const has = typeof v === 'number' && Number.isFinite(v) && v > 0;
    const move = has && typeof prev[asset] === 'number' ? Math.sign(v - prev[asset]) : 0;
    nodes.forEach(node => {
      node.dataset.state = live ? 'live' : 'stale';
      const item = node.querySelector('.tk-ticker__item');
      const apply = () => {
        item.querySelector('b').textContent = asset;
        item.querySelector('span').textContent = has ? fmt(v) : '—';
        item.dataset.move = move > 0 ? 'up' : move < 0 ? 'down' : '';
      };
      if (animate && !calm) {
        item.classList.add('is-out');
        setTimeout(() => { apply(); item.classList.remove('is-out'); item.classList.add('is-in'); requestAnimationFrame(() => requestAnimationFrame(() => item.classList.remove('is-in'))); }, 220);
      } else apply();
    });
  }

  async function refresh() {
    let ok=false;
    try {
      const r = window.EmpireDataHub ? await window.EmpireDataHub.prices() : await fetch('/api/genesis/prices', {cache: 'no-store', headers: {Accept: 'application/json'}});
      if (!r.ok) throw new Error('unavailable');
      const d = await r.json(), t = Date.parse(d.retrieved_at);
      if (d.status !== 'ok' || d.source !== 'HYPERLIQUID_PERP_MID' || !Number.isFinite(t) || Math.abs(now() - t) > 30000 || !d.prices || typeof d.prices !== 'object') throw new Error('invalid');
      prev = prices; prices = d.prices; fetchedAt = r.receivedAt ?? Date.now(); ok=true;
    } catch (e) { /* keep last good value until it ages out */ }
    paint(false);return ok;
  }

  function start() {
    mount();
    if (!nodes.length) return;
    if(window.EmpireDataHub)window.EmpireDataHub.visiblePoll(refresh,REFRESH_MS);
    else{refresh();setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);}
    setInterval(() => { if (!document.hidden) { index++; paint(true); } }, ROTATE_MS);
  }
  window.TKTicker = {mount: () => { mount(); paint(false); }};
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true});
  else start();
})();
