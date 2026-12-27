/*
 * TK Empire Web Studio: analytics kit for client sites.
 *
 * Add one line before </body> on a client site:
 *   <script src="/assets/js/studio-analytics.js" data-ga4="G-XXXXXXXXXX" data-vercel="on" defer></script>
 *
 * - data-ga4: the client's own Google Analytics 4 measurement ID. Without a valid ID, GA4 stays off.
 * - data-vercel="on": also load Vercel Web Analytics (only on sites hosted on Vercel with it enabled).
 * - Counts taps on tel: links as "call_tap" and contact form sends as "generate_lead".
 * - Does nothing when the visitor's browser sends Global Privacy Control.
 * Stores nothing itself; no cookies are set by this file.
 */
(function () {
  'use strict';
  var me = document.currentScript;
  if (!me) return;
  if (navigator.globalPrivacyControl === true) return;

  var id = String(me.getAttribute('data-ga4') || '').trim();
  var gaOn = /^G-[A-Z0-9]{4,16}$/.test(id);
  var vercelOn = me.getAttribute('data-vercel') === 'on';

  function add(src) {
    var s = document.createElement('script');
    s.async = true;
    s.src = src;
    document.head.appendChild(s);
  }

  if (vercelOn) {
    window.va = window.va || function () { (window.vaq = window.vaq || []).push(arguments); };
    add('/_vercel/insights/script.js');
  }

  if (gaOn) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('config', id);
    add('https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id));
  }

  function send(name, params) {
    if (gaOn) window.gtag('event', name, params || {});
    if (vercelOn && typeof window.va === 'function') window.va('event', { name: name });
  }

  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href^="tel:"]') : null;
    if (a) send('call_tap', { link_text: (a.textContent || '').trim().slice(0, 60) });
  }, true);

  document.addEventListener('submit', function (e) {
    var f = e.target;
    if (f && f.tagName === 'FORM') send('generate_lead', { form_id: f.id || 'form' });
  }, true);
})();
