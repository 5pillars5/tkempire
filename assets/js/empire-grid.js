/* TK Empire grid skin: living Tron background, glowing panels and numbers that flash when
   they change. Purely presentational: it never reads, rewrites or invents data. It only adds
   classes to what each page already renders, and draws a canvas behind the page. */
(function () {
  'use strict';
  if (window.__egLoaded) return; window.__egLoaded = true;
  var doc = document, root = doc.documentElement;
  var MQ = window.matchMedia ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  var RM = !!(MQ && MQ.matches);
  if (root.getAttribute('data-eg') !== 'bg') root.classList.add('eg');

  /* ---------- background canvas ----------
     Phone-friendly: the still parts (glow, flat grid, floor rays, horizon) are painted once
     into an offscreen layer; each frame only copies it and draws a few plain lines.
     No shadowBlur in the frame loop, 1x pixels on phones, 30 fps on phones. */
  var BG_ONLY = root.getAttribute('data-eg') === 'bg';
  var HZ = parseFloat(root.getAttribute('data-eg-horizon')) || 0.74;
  var HZM = parseFloat(root.getAttribute('data-eg-horizon-phone')) || HZ; // phones: a page can drop the horizon below its hero text
  var cv = doc.createElement('canvas'); cv.id = 'eg-bg'; cv.setAttribute('aria-hidden', 'true'); cv.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:-1;pointer-events:none;display:block';
  var cx = cv.getContext('2d', { alpha: false }), layer = doc.createElement('canvas'), lx = layer.getContext('2d');
  // flat: the same glow and grid with no floor or horizon, shown once the reader scrolls past the top,
  // so the gold horizon line never sits across text, cards or forms further down the page.
  var flat = doc.createElement('canvas'), fx = flat.getContext('2d');
  var W = 0, H = 0, DPR = 1, CELL = 44, cycles = [], ripples = [], sy = 0, t0 = performance.now();
  var COL = { cy: '24,230,255', gold: '242,200,121', up: '61,255,168', dn: '255,77,122' };
  var LOW = (innerWidth < 760) || (navigator.hardwareConcurrency || 8) <= 4 || (navigator.deviceMemory || 8) <= 4;
  var FRAME = LOW ? 1000 / 30 : 1000 / 60, lastF = 0, running = false;
  function hz() { return H * (W < 760 ? HZM : HZ); }
  // 0 at the top of the page, 1 once the reader has scrolled about two-thirds of a screen
  function floorFade() { return Math.max(0, Math.min(1, (sy - H * .15) / (H * .5))); }
  function paintFlat() {
    flat.width = W * DPR; flat.height = H * DPR; fx.setTransform(DPR, 0, 0, DPR, 0, 0);
    var g = fx.createRadialGradient(W / 2, H * .5, 0, W / 2, H * .5, Math.max(W, H));
    g.addColorStop(0, '#05131b'); g.addColorStop(.5, '#040a12'); g.addColorStop(1, '#03060b');
    fx.fillStyle = g; fx.fillRect(0, 0, W, H);
    fx.strokeStyle = 'rgba(24,230,255,.045)'; fx.lineWidth = 1; fx.beginPath();
    for (var x = 0; x < W; x += CELL) { fx.moveTo(x + .5, 0); fx.lineTo(x + .5, H); }
    for (var y = 0; y < H; y += CELL) { fx.moveTo(0, y + .5); fx.lineTo(W, y + .5); }
    fx.stroke();
  }
  function paintLayer() {
    layer.width = W * DPR; layer.height = H * DPR; lx.setTransform(DPR, 0, 0, DPR, 0, 0);
    var h = hz(), g = lx.createRadialGradient(W / 2, h, 0, W / 2, h, Math.max(W, H));
    g.addColorStop(0, '#062029'); g.addColorStop(.45, '#040a12'); g.addColorStop(1, '#03060b');
    lx.fillStyle = g; lx.fillRect(0, 0, W, H);
    lx.strokeStyle = 'rgba(24,230,255,.045)'; lx.lineWidth = 1; lx.beginPath();
    for (var x = 0; x < W; x += CELL) { lx.moveTo(x + .5, 0); lx.lineTo(x + .5, h); }
    for (var y = 0; y < h; y += CELL) { lx.moveTo(0, y + .5); lx.lineTo(W, y + .5); }
    lx.stroke();
    var hg = lx.createLinearGradient(0, h - 120, 0, h + 20);
    hg.addColorStop(0, 'rgba(24,230,255,0)'); hg.addColorStop(.85, 'rgba(24,230,255,.12)'); hg.addColorStop(1, 'rgba(242,200,121,.16)');
    lx.fillStyle = hg; lx.fillRect(0, h - 120, W, 140);
    lx.save(); lx.beginPath(); lx.rect(0, h, W, H - h); lx.clip();
    lx.strokeStyle = 'rgba(24,230,255,.3)'; lx.lineWidth = 1;
    for (var j = -20; j <= 20; j++) { lx.beginPath(); lx.moveTo(W / 2 + j * 12, h); lx.lineTo(W / 2 + j * W * 0.12, H); lx.stroke(); }
    lx.restore();
    lx.strokeStyle = 'rgba(242,200,121,.8)'; lx.lineWidth = 1.5; lx.shadowColor = '#f2c879'; lx.shadowBlur = 14;
    lx.beginPath(); lx.moveTo(0, h); lx.lineTo(W, h); lx.stroke(); lx.shadowBlur = 0;
  }
  function size() {
    DPR = Math.min(window.devicePixelRatio || 1, LOW ? 1 : 1.5); W = Math.max(1, innerWidth); H = Math.max(1, innerHeight);
    cv.width = W * DPR; cv.height = H * DPR; cx.setTransform(DPR, 0, 0, DPR, 0, 0); paintLayer(); paintFlat(); if (!running) frame(performance.now(), true);
  }
  function cap() { return LOW ? 6 : Math.max(8, Math.min(22, W / 60)); }
  function spawn(x, y, col, n) {
    if (RM) return;
    for (var k = 0; k < (n || 1); k++) {
      if (cycles.length >= cap()) cycles.shift();
      var gx = Math.round(x / CELL) * CELL, gy = Math.round(y / CELL) * CELL, d = [[1, 0], [-1, 0], [0, 1], [0, -1]][Math.random() * 4 | 0];
      cycles.push({ x: gx, y: gy, dx: d[0], dy: d[1], sp: (2 + Math.random() * 2.2) * (LOW ? 2 : 1), tr: [[gx, gy]], col: col || 'cy', life: (300 + Math.random() * 300) / (LOW ? 2 : 1) });
    }
  }
  window.empireGridPoke = function (x, y, col, n) { if (RM) return; ripples.push({ x: x, y: y, r: 0, col: col || 'cy' }); spawn(x, y, col, n || 2); };
  window.empireGridSpawn = spawn;
  window.empireGridStats = function () { return { cycles: cycles.length, ripples: ripples.length, running: running }; }; // read-only, for tests
  function line(pts, x, y, rgb, a) {
    cx.beginPath(); cx.moveTo(pts[0][0], pts[0][1]); for (var p = 1; p < pts.length; p++) cx.lineTo(pts[p][0], pts[p][1]); cx.lineTo(x, y);
    cx.strokeStyle = 'rgba(' + rgb + ',' + (.14 * a) + ')'; cx.lineWidth = 6; cx.stroke();      // soft glow
    cx.strokeStyle = 'rgba(' + rgb + ',' + (.75 * a) + ')'; cx.lineWidth = 1.6; cx.stroke();    // core
  }
  function frame(now, once) {
    if (!once) { running = false; if (RM || doc.hidden) return; running = true; requestAnimationFrame(frame); if (now - lastF < FRAME - 2) return; }
    lastF = now;
    var t = now - t0, h = hz(), step = LOW ? 2 : 1, ff = floorFade(), yMax = h + (H - h) * ff;
    if (ff < 1) {
      cx.drawImage(layer, 0, 0, W, H);
      // moving floor lines
      cx.save(); cx.beginPath(); cx.rect(0, h, W, H - h); cx.clip(); cx.lineWidth = 1;
      var off = (t * 0.0003 + sy * 0.0015) % 1;
      for (var i = 0; i < 16; i++) { var z = (i + 1 - off) / 16, yy = Math.round(h + (H - h) * z * z) + .5; cx.strokeStyle = 'rgba(24,230,255,' + Math.min(.45, z * .7) * (1 - ff) + ')'; cx.beginPath(); cx.moveTo(0, yy); cx.lineTo(W, yy); cx.stroke(); }
      cx.restore();
    }
    if (ff > 0) { cx.globalAlpha = ff; cx.drawImage(flat, 0, 0, W, H); cx.globalAlpha = 1; }
    // light cycles
    cx.lineCap = 'round'; cx.lineJoin = 'round';
    for (var n = 0; n < cycles.length; n++) {
      var c = cycles[n]; if (!once) { c.x += c.dx * c.sp; c.y += c.dy * c.sp; c.life -= 1; }
      if (Math.abs(c.x % CELL) < c.sp && Math.abs(c.y % CELL) < c.sp && Math.random() < .18 * step) {
        c.x = Math.round(c.x / CELL) * CELL; c.y = Math.round(c.y / CELL) * CELL; c.tr.push([c.x, c.y]);
        if (c.dx) { c.dy = Math.random() < .5 ? 1 : -1; c.dx = 0; } else { c.dx = Math.random() < .5 ? 1 : -1; c.dy = 0; }
      }
      if (c.x < 0 || c.x > W) { c.dx *= -1; c.tr.push([c.x, c.y]); }
      if (c.y < 0 || c.y > yMax) { c.dy *= -1; c.tr.push([c.x, c.y]); }
      if (c.tr.length > 5) c.tr.shift();
      var a = Math.min(1, c.life / 40);
      line(c.tr, c.x, c.y, COL[c.col], BG_ONLY ? a : a * .6);
      cx.fillStyle = 'rgba(255,255,255,' + a + ')'; cx.fillRect(c.x - 1.5, c.y - 1.5, 3, 3);
    }
    cycles = cycles.filter(function (c) { return c.life > 0; });
    if (!RM && cycles.length < (LOW ? 3 : 5)) spawn(Math.random() * W, Math.random() * h, Math.random() < .25 ? 'gold' : 'cy');
    for (var r = 0; r < ripples.length; r++) {
      var q = ripples[r]; if (!once) q.r += (q.soft ? 2 : 4) * step;
      var al = Math.max(0, 1 - q.r / (q.soft ? 60 : 200));
      cx.strokeStyle = 'rgba(' + COL[q.col] + ',' + al * (q.soft ? .3 : .85) + ')'; cx.lineWidth = q.soft ? 1 : 2; cx.beginPath(); cx.arc(q.x, q.y, q.r, 0, 6.283); cx.stroke();
    }
    ripples = ripples.filter(function (q) { return q.r < (q.soft ? 60 : 200); });
  }
  function onMotion(e) {
    RM = !!e.matches;
    if (RM) { cycles = []; ripples = []; frame(performance.now(), true); }
    else { for (var i = 0; i < (W < 600 ? 3 : 7); i++) spawn(Math.random() * W, Math.random() * hz(), i % 3 ? 'cy' : 'gold'); go(); }
  }
  if (MQ) { if (MQ.addEventListener) MQ.addEventListener('change', onMotion); else if (MQ.addListener) MQ.addListener(onMotion); }
  function go() { if (!running && !RM && !doc.hidden) { running = true; requestAnimationFrame(frame); } }
  doc.addEventListener('visibilitychange', go);

  /* ---------- tagging what each page already has ---------- */
  function rgba(s) { var m = /rgba?\(([^)]+)\)/.exec(s || ''); if (!m) return null; var v = m[1].split(',').map(parseFloat); return { r: v[0], g: v[1], b: v[2], a: v.length > 3 ? v[3] : 1 }; }
  function dark(c) { return c && c.a > .5 && (c.r + c.g + c.b) / 3 < 70; }
  var skip = function (el) { return el.closest('.empire-global-nav,.tk-foot,#eg-wipe,svg,canvas'); };
  var io = ('IntersectionObserver' in window) && !RM ? new IntersectionObserver(function (es) {
    es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('eg-show'); e.target.classList.remove('eg-hide'); io.unobserve(e.target); } });
  }, { rootMargin: '0px 0px -40px 0px' }) : null;
  var first = true;
  function tag() {
    var vw = innerWidth, els = doc.querySelectorAll('body *:not(.eg-seen)'), count = 0;
    for (var i = 0; i < els.length && count < 1500; i++) {
      var el = els[i]; el.classList.add('eg-seen'); count++;
      var tn = el.tagName; if (tn === 'SCRIPT' || tn === 'STYLE' || tn === 'CANVAS' || tn === 'svg' || tn === 'IMG' || skip(el)) continue;
      var cs = getComputedStyle(el), bg = rgba(cs.backgroundColor), w = el.offsetWidth, h = el.offsetHeight;
      var hasGrad = cs.backgroundImage && cs.backgroundImage.indexOf('gradient') > -1 && cs.backgroundImage.indexOf('url(') < 0;
      var rad = parseFloat(cs.borderTopLeftRadius) || 0, bw = parseFloat(cs.borderTopWidth) || 0;
      // full-width flat grounds go clear so the grid shows through
      if (w >= vw * .95 && rad < 4 && (dark(bg) || hasGrad) && cs.position !== 'fixed' && cs.position !== 'sticky' && tn !== 'HEADER' && tn !== 'NAV') { el.classList.add('eg-clear'); continue; }
      if (tn === 'A' || tn === 'BUTTON') {
        if (h >= 30 && h <= 90 && w < 480 && (bw > 0 || (bg && bg.a > .3))) el.classList.add('eg-btn');
        continue;
      }
      if (/^(DIV|SECTION|ARTICLE|ASIDE|LI|DETAILS|FIGURE)$/.test(tn) && rad >= 8 && w >= 110 && h >= 50 && w < vw * .99 && (dark(bg) || hasGrad) && (bw > 0 || cs.boxShadow !== 'none')) {
        if (el.parentElement && el.parentElement.closest('.eg-panel')) continue; // outermost card only
        el.classList.add('eg-panel');
        // Only cards still below the screen get the entrance. Cards re-rendered where the reader is looking
        // (live lists refresh in place) must appear instantly, or every refresh would flicker them.
        if (io) { var r = el.getBoundingClientRect(); if (r.top > innerHeight) { el.classList.add('eg-hide'); io.observe(el); } }
      }
    }
    first = false;
  }

  /* ---------- numbers that change flash, and light up the grid ---------- */
  var last = new WeakMap(), lastFlash = new WeakMap(), NUM = /^[\s$€£+\-−▲▼]*[\d,.]+\s*[%kKmMbBx]?\s*$/, lastPoke = 0;
  function val(s) { var n = parseFloat(String(s).replace(/[^\d.\-−]/g, '').replace('−', '-')); return isFinite(n) ? n : null; }
  function changed(el) {
    if (!el || el.nodeType !== 1 || skip(el) || el.children.length > 1) return;
    var txt = el.textContent || ''; if (txt.length > 24) return;
    var prev = last.get(el); last.set(el, txt);
    if (prev === undefined || prev === txt) return;
    var a = val(prev), b = val(txt), cls = 'eg-ch';
    if (NUM.test(txt) && a !== null && b !== null) cls = b > a ? 'eg-up' : b < a ? 'eg-dn' : 'eg-ch';
    var now = performance.now(); if (now - (lastFlash.get(el) || 0) < 800) return; lastFlash.set(el, now);
    var card = el.closest('.eg-panel');
    el.classList.remove('eg-up', 'eg-dn', 'eg-ch'); if (card) card.classList.remove('eg-pulse');
    requestAnimationFrame(function () { el.classList.add(cls); if (card) card.classList.add('eg-pulse'); });
    if (cls !== 'eg-ch' && now - lastPoke > 350) { lastPoke = now; var r = el.getBoundingClientRect(); if (r.bottom > 0 && r.top < H) spawn(r.left + r.width / 2, Math.min(r.top, hz() - 10), cls === 'eg-up' ? 'up' : 'dn', 1); }
  }
  function prime() { var els = doc.querySelectorAll('body *'); for (var i = 0; i < els.length; i++) { var e = els[i]; if (e.children.length <= 1 && (e.textContent || '').length <= 24) last.set(e, e.textContent || ''); } }

  /* ---------- page wipe between internal pages ---------- */
  var wipe = doc.createElement('div'); wipe.id = 'eg-wipe'; wipe.setAttribute('aria-hidden', 'true');
  doc.addEventListener('click', function (e) {
    if (BG_ONLY || RM || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target.closest && e.target.closest('a[href]'); if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
    var u; try { u = new URL(a.href, location.href); } catch (x) { return; }
    if (u.origin !== location.origin || (u.pathname === location.pathname && u.hash)) return;
    e.preventDefault(); wipe.classList.add('go'); setTimeout(function () { location.href = u.href; }, 300);
  });
  window.addEventListener('pageshow', function () { wipe.classList.remove('go'); });

  function start() {
    doc.body.insertBefore(cv, doc.body.firstChild); doc.body.appendChild(wipe);
    sy = scrollY; size(); addEventListener('resize', function () { if (innerWidth !== W || Math.abs(innerHeight - H) > 140) size(); });
    var still = 0; // redraw on scroll when no animation loop is running (reduced motion, or a single paint)
    addEventListener('scroll', function () { sy = scrollY; if (!running && !still) still = requestAnimationFrame(function () { still = 0; frame(performance.now(), true); }); }, { passive: true });
    for (var i = 0; i < (W < 600 ? 3 : 7); i++) spawn(Math.random() * W, Math.random() * hz(), i % 3 ? 'cy' : 'gold');
    addEventListener('pointerdown', function (e) { if (e.target.closest && e.target.closest('a,button,input,select,textarea,label,canvas,summary')) return; window.empireGridPoke(e.clientX, e.clientY, 'gold', 3); });
    var lm = 0; if (!LOW) addEventListener('pointermove', function (e) { var n = performance.now(); if (!RM && n - lm > 100) { lm = n; ripples.push({ x: e.clientX, y: e.clientY, r: 0, col: 'cy', soft: 1 }); } }, { passive: true });
    if (BG_ONLY) return;
    var h1 = doc.querySelector('main h1, h1'); if (h1) h1.classList.add('eg-boot');
    tag(); prime();
    var pend = 0;
    new MutationObserver(function (ms) {
      for (var i = 0; i < ms.length; i++) { var m = ms[i]; changed(m.type === 'characterData' ? m.target.parentElement : m.target); }
      if (!pend) pend = setTimeout(function () { pend = 0; tag(); }, 400);
    }).observe(doc.body, { subtree: true, childList: true, characterData: true });
    go();
  }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start); else start();
})();
