/* TK Empire grid skin: living Tron background, glowing panels and numbers that flash when
   they change. Purely presentational: it never reads, rewrites or invents data. It only adds
   classes to what each page already renders, and draws a canvas behind the page. */
(function () {
  'use strict';
  if (window.__egLoaded) return; window.__egLoaded = true;
  var doc = document, root = doc.documentElement;
  var RM = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  root.classList.add('eg');

  /* ---------- background canvas ---------- */
  var cv = doc.createElement('canvas'); cv.id = 'eg-bg'; cv.setAttribute('aria-hidden', 'true');
  var cx = cv.getContext('2d'), W = 0, H = 0, DPR = 1, CELL = 44, cycles = [], ripples = [], sy = 0, t0 = performance.now();
  var COL = { cy: '24,230,255', gold: '242,200,121', up: '61,255,168', dn: '255,77,122' };
  function size() { DPR = Math.min(window.devicePixelRatio || 1, 2); W = innerWidth; H = innerHeight; cv.width = W * DPR; cv.height = H * DPR; cx.setTransform(DPR, 0, 0, DPR, 0, 0); }
  function cap() { return Math.max(8, Math.min(30, W / 45)); }
  function spawn(x, y, col, n) {
    for (var k = 0; k < (n || 1); k++) {
      if (cycles.length > cap()) cycles.shift();
      var gx = Math.round(x / CELL) * CELL, gy = Math.round(y / CELL) * CELL, d = [[1, 0], [-1, 0], [0, 1], [0, -1]][Math.random() * 4 | 0];
      cycles.push({ x: gx, y: gy, dx: d[0], dy: d[1], sp: 2 + Math.random() * 2.2, tr: [[gx, gy]], col: col || 'cy', life: 300 + Math.random() * 300 });
    }
  }
  window.empireGridPoke = function (x, y, col, n) { ripples.push({ x: x, y: y, r: 0, col: col || 'cy' }); spawn(x, y, col, n || 2); };
  var hz = function () { return H * 0.74; };
  function draw(now) {
    var t = now - t0, h = hz();
    cx.clearRect(0, 0, W, H);
    var g = cx.createRadialGradient(W / 2, h, 0, W / 2, h, Math.max(W, H));
    g.addColorStop(0, '#062029'); g.addColorStop(.45, '#040a12'); g.addColorStop(1, '#03060b');
    cx.fillStyle = g; cx.fillRect(0, 0, W, H);
    // flat grid
    cx.strokeStyle = 'rgba(24,230,255,.045)'; cx.lineWidth = 1; cx.beginPath();
    var o = -(sy * 0.25) % CELL;
    for (var x = 0; x < W; x += CELL) { cx.moveTo(x + .5, 0); cx.lineTo(x + .5, h); }
    for (var y = o; y < h; y += CELL) { cx.moveTo(0, y + .5); cx.lineTo(W, y + .5); }
    cx.stroke();
    // perspective floor
    cx.save(); cx.beginPath(); cx.rect(0, h, W, H - h); cx.clip();
    cx.strokeStyle = 'rgba(24,230,255,.32)'; cx.shadowColor = '#18e6ff'; cx.shadowBlur = 5;
    var off = (t * 0.0003 + sy * 0.0015) % 1;
    for (var i = 0; i < 16; i++) { var z = (i + 1 - off) / 16, yy = h + (H - h) * z * z; cx.globalAlpha = Math.min(1, z * 1.5); cx.beginPath(); cx.moveTo(0, yy); cx.lineTo(W, yy); cx.stroke(); }
    cx.globalAlpha = .5;
    for (var j = -20; j <= 20; j++) { cx.beginPath(); cx.moveTo(W / 2 + j * 12, h); cx.lineTo(W / 2 + j * W * 0.12, H); cx.stroke(); }
    cx.restore(); cx.globalAlpha = 1;
    cx.strokeStyle = 'rgba(242,200,121,.55)'; cx.shadowColor = '#f2c879'; cx.shadowBlur = 14; cx.beginPath(); cx.moveTo(0, h); cx.lineTo(W, h); cx.stroke(); cx.shadowBlur = 0;
    // light cycles
    cx.lineCap = 'round'; cx.lineJoin = 'round';
    for (var c, n = 0; n < cycles.length; n++) {
      c = cycles[n]; c.x += c.dx * c.sp; c.y += c.dy * c.sp; c.life--;
      if (Math.abs(c.x % CELL) < c.sp && Math.abs(c.y % CELL) < c.sp && Math.random() < .18) {
        c.x = Math.round(c.x / CELL) * CELL; c.y = Math.round(c.y / CELL) * CELL; c.tr.push([c.x, c.y]);
        if (c.dx) { c.dy = Math.random() < .5 ? 1 : -1; c.dx = 0; } else { c.dx = Math.random() < .5 ? 1 : -1; c.dy = 0; }
      }
      if (c.x < 0 || c.x > W) { c.dx *= -1; c.tr.push([c.x, c.y]); }
      if (c.y < 0 || c.y > h) { c.dy *= -1; c.tr.push([c.x, c.y]); }
      if (c.tr.length > 5) c.tr.shift();
      var a = Math.min(1, c.life / 80), rgb = COL[c.col];
      cx.strokeStyle = 'rgba(' + rgb + ',' + (.42 * a) + ')'; cx.lineWidth = 1.6; cx.shadowColor = 'rgb(' + rgb + ')'; cx.shadowBlur = 8;
      cx.beginPath(); cx.moveTo(c.tr[0][0], c.tr[0][1]); for (var p = 0; p < c.tr.length; p++) cx.lineTo(c.tr[p][0], c.tr[p][1]); cx.lineTo(c.x, c.y); cx.stroke();
      cx.fillStyle = 'rgba(255,255,255,' + (.7 * a) + ')'; cx.beginPath(); cx.arc(c.x, c.y, 2, 0, 7); cx.fill();
    }
    cx.shadowBlur = 0;
    cycles = cycles.filter(function (c) { return c.life > 0; });
    if (cycles.length < (W < 600 ? 3 : 6)) spawn(Math.random() * W, Math.random() * h, Math.random() < .25 ? 'gold' : 'cy');
    for (var r = 0; r < ripples.length; r++) { var q = ripples[r]; q.r += q.soft ? 2 : 4; var al = Math.max(0, 1 - q.r / (q.soft ? 60 : 200)); cx.strokeStyle = 'rgba(' + COL[q.col] + ',' + al * (q.soft ? .3 : .85) + ')'; cx.lineWidth = q.soft ? 1 : 2; cx.beginPath(); cx.arc(q.x, q.y, q.r, 0, 7); cx.stroke(); }
    ripples = ripples.filter(function (q) { return q.r < (q.soft ? 60 : 200); });
    if (!RM && !doc.hidden) requestAnimationFrame(draw);
  }
  doc.addEventListener('visibilitychange', function () { if (!doc.hidden && !RM) requestAnimationFrame(draw); });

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
        if (io) { var r = el.getBoundingClientRect(); if (!first || r.top > innerHeight) { el.classList.add('eg-hide'); io.observe(el); } }
      }
    }
    first = false;
  }

  /* ---------- numbers that change flash, and light up the grid ---------- */
  var last = new WeakMap(), NUM = /^[\s$€£+\-−▲▼]*[\d,.]+\s*[%kKmMbBx]?\s*$/, lastPoke = 0;
  function val(s) { var n = parseFloat(String(s).replace(/[^\d.\-−]/g, '').replace('−', '-')); return isFinite(n) ? n : null; }
  function changed(el) {
    if (!el || el.nodeType !== 1 || skip(el) || el.children.length > 1) return;
    var txt = el.textContent || ''; if (txt.length > 24) return;
    var prev = last.get(el); last.set(el, txt);
    if (prev === undefined || prev === txt) return;
    var a = val(prev), b = val(txt), cls = 'eg-ch';
    if (NUM.test(txt) && a !== null && b !== null) cls = b > a ? 'eg-up' : b < a ? 'eg-dn' : 'eg-ch';
    el.classList.remove('eg-up', 'eg-dn', 'eg-ch'); void el.offsetWidth; el.classList.add(cls);
    var card = el.closest('.eg-panel'); if (card) { card.classList.remove('eg-pulse'); void card.offsetWidth; card.classList.add('eg-pulse'); }
    var now = performance.now();
    if (cls !== 'eg-ch' && now - lastPoke > 350) { lastPoke = now; var r = el.getBoundingClientRect(); if (r.bottom > 0 && r.top < H) spawn(r.left + r.width / 2, Math.min(r.top, hz() - 10), cls === 'eg-up' ? 'up' : 'dn', 1); }
  }
  function prime() { var els = doc.querySelectorAll('body *'); for (var i = 0; i < els.length; i++) { var e = els[i]; if (e.children.length <= 1 && (e.textContent || '').length <= 24) last.set(e, e.textContent || ''); } }

  /* ---------- page wipe between internal pages ---------- */
  var wipe = doc.createElement('div'); wipe.id = 'eg-wipe'; wipe.setAttribute('aria-hidden', 'true');
  doc.addEventListener('click', function (e) {
    if (RM || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target.closest && e.target.closest('a[href]'); if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
    var u; try { u = new URL(a.href, location.href); } catch (x) { return; }
    if (u.origin !== location.origin || (u.pathname === location.pathname && u.hash)) return;
    e.preventDefault(); wipe.classList.add('go'); setTimeout(function () { location.href = u.href; }, 300);
  });
  window.addEventListener('pageshow', function () { wipe.classList.remove('go'); });

  function start() {
    doc.body.insertBefore(cv, doc.body.firstChild); doc.body.appendChild(wipe);
    size(); addEventListener('resize', size);
    addEventListener('scroll', function () { sy = scrollY; }, { passive: true });
    for (var i = 0; i < (W < 600 ? 3 : 7); i++) spawn(Math.random() * W, Math.random() * hz(), i % 3 ? 'cy' : 'gold');
    addEventListener('pointerdown', function (e) { if (e.target.closest && e.target.closest('a,button,input,select,textarea,label,canvas,summary')) return; window.empireGridPoke(e.clientX, e.clientY, 'gold', 3); });
    var lm = 0; addEventListener('pointermove', function (e) { var n = performance.now(); if (n - lm > 100) { lm = n; ripples.push({ x: e.clientX, y: e.clientY, r: 0, col: 'cy', soft: 1 }); } }, { passive: true });
    var h1 = doc.querySelector('main h1, h1'); if (h1) h1.classList.add('eg-boot');
    tag(); prime();
    var pend = 0;
    new MutationObserver(function (ms) {
      for (var i = 0; i < ms.length; i++) { var m = ms[i]; changed(m.type === 'characterData' ? m.target.parentElement : m.target); }
      if (!pend) pend = setTimeout(function () { pend = 0; tag(); }, 400);
    }).observe(doc.body, { subtree: true, childList: true, characterData: true });
    if (RM) draw(performance.now()); else requestAnimationFrame(draw);
  }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start); else start();
})();
