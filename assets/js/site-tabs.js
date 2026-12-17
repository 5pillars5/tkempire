(() => {
  'use strict';
  // One site map drives the shared header and the "More" menu on every page,
  // matching the header of the homepage app (/experience/).
  const tabs = [
    ['Overview','/app.html','genesis'],
    ['Genesis Signals','/genesis-signals.html','genesis'],
    ['Paper Results','/results.html','genesis'],
    ['EAI Live Deck','/eai-live.html','genesis'],
    ['Command Center','/dashboard.html','genesis'],
    ['Testnet Portfolio','/testnet.html','genesis'],
    ['Portfolio Lab','/portfolio.html','genesis'],
    ['Wallet Signals','/smart-money-signals.html','smart'],
    ['Wallet Positions','/smart-money.html','smart'],
    ['Flow Map','/smart-money-flow.html','smart'],
    ['Wallet Watch','/wallet-watch.html','smart'],
    ['Market Outcomes','/smart-money-market.html','smart'],
    ['Empire Radar','/radar.html','learn'],
    ['Capital Intelligence','/capital-flow.html','learn'],
    ['Research','/research.html','learn'],
    ['Kalshi Predictions','/kalshi-predictions.html','learn'],
    ['Learn Trading','/learn.html','learn'],
    ['Recovery Lab','/recovery.html','learn'],
    ['About TK Empire','/about.html','connect'],
    ['Community','/community.html','connect'],
    ['Private Beta','/join.html','connect']
  ];
  const groups = [
    ['Genesis','genesis'],
    ['Smart Money','smart'],
    ['Research & Learn','learn'],
    ['About','connect']
  ];
  // Primary destinations: the same four as the homepage app.
  const APP = '/experience/index.html';
  const primary = [
    ['Home', '/', '<path d="M3 10.5 12 3l9 7.5V21h-6v-7H9v7H3z"/>'],
    ['Signals', APP + '#signals', '<path d="M3 12h4l3-7 4 14 3-7h4"/>'],
    ['Results', APP + '#results', '<path d="M4 20V11m5 9V5m6 15v-7m5 7V3M2 22h20"/>'],
    ['Markets', APP + '#markets', '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c5 5 5 13 0 18-5-5-5-13 0-18"/>']
  ];

  const file = p => (p || '').split('/').filter(Boolean).pop() || 'index.html';
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const svg = paths => '<svg viewBox="0 0 24 24" aria-hidden="true">' + paths + '</svg>';
  window.TKSiteMap = {tabs, groups};

  function build() {
    const current = file(location.pathname);
    let nav = document.querySelector('body > nav.empire-global-nav, body > nav');
    if (!nav) { nav = document.createElement('nav'); document.body.prepend(nav); }
    nav.className = 'empire-global-nav';
    nav.setAttribute('aria-label','Main navigation');
    // Command-center scripts update these existing status nodes by ID; keep them alive but out of sight.
    const statusNodes = [...nav.querySelectorAll('#genesis-nav-status, #modePill, #lastUpdated')];
    nav.replaceChildren();
    const skipLink = document.body.querySelector(':scope > .skip');
    if (skipLink) skipLink.after(nav);
    else document.body.prepend(nav);

    const inner = el('div','empire-global-nav__inner');
    const brand = el('a','empire-global-nav__brand');
    brand.href = '/';
    brand.setAttribute('aria-label','TK Empire home');
    brand.innerHTML = '<img src="/assets/img/tk-empire-crest-192.jpg" alt=""><span>TK EMPIRE</span>';

    const toggle = el('button','empire-global-nav__toggle','More');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded','false');
    toggle.setAttribute('aria-controls','empire-nav-links');
    toggle.setAttribute('aria-label','Explore menu: all TK Empire pages');

    // "More": every page, grouped. Names only — no explanations.
    const links = el('div','empire-global-nav__links');
    links.id = 'empire-nav-links';
    groups.forEach(([heading,kind]) => {
      const group = el('div','empire-global-nav__group');
      group.append(el('div','empire-global-nav__group-title',heading));
      tabs.filter(tab => tab[2] === kind).forEach(([label,href]) => {
        const link = el('a','empire-global-nav__link',label);
        link.href = href;
        if (file(href) === current) { link.classList.add('is-active'); link.setAttribute('aria-current','page'); }
        if (href === '/eai-live.html') link.classList.add('is-sparkle');
        if (href === '/radar.html') link.classList.add('is-sparkle');
        group.appendChild(link);
      });
      links.appendChild(group);
    });
    const closeMenu = () => {
      toggle.setAttribute('aria-expanded','false');
      links.classList.remove('is-open');
    };
    toggle.addEventListener('click', () => {
      const expanded = toggle.getAttribute('aria-expanded') === 'true';
      if (expanded) closeMenu();
      else {
        toggle.setAttribute('aria-expanded','true');
        links.classList.add('is-open');
      }
    });
    document.addEventListener('click', event => {
      if (!nav.contains(event.target)) closeMenu();
    });
    nav.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        const wasOpen = toggle.getAttribute('aria-expanded') === 'true';
        closeMenu();
        if (wasOpen) toggle.focus();
      }
    });
    links.addEventListener('click', event => {
      if (event.target.closest('a')) closeMenu();
    });

    // Primary links (same as the homepage app). On phones they become a bottom tab bar.
    const quick = el('div','empire-global-nav__quick');
    primary.forEach(([label,href,icon]) => {
      const a = el('a','empire-global-nav__quick-link');
      a.href = href;
      a.innerHTML = svg(icon);
      a.append(el('span','',label));
      quick.appendChild(a);
    });
    // Detailed Genesis signals page stays one tap away from every page.
    const genesisShortcut = el('a','empire-global-nav__shortcut','Genesis Signals');
    genesisShortcut.href = '/genesis-signals.html';
    genesisShortcut.setAttribute('aria-label','Open Genesis Signals — paper positions');
    if (current === 'genesis-signals.html') genesisShortcut.setAttribute('aria-current','page');
    // Live price ticker in the corner.
    const ticker = el('span','tk-ticker');
    inner.append(brand,genesisShortcut,toggle,links);
    brand.after(quick);
    quick.after(ticker);
    nav.appendChild(inner);
    if (statusNodes.length) {
      const status = el('div','empire-global-nav__status');
      statusNodes.forEach(node => status.appendChild(node));
      nav.appendChild(status);
    }
    document.querySelectorAll('#empire-site-tabs, .empire-section-rail, .tk-rail').forEach(x => x.remove());
    addFooter();
    for (const src of ['/assets/js/genesis-live.js?v=3','/assets/js/ticker.js?v=2']) {
      const name = src.split('?')[0];
      if (document.querySelector('script[src*="' + name + '"]')) continue;
      const s = document.createElement('script');
      s.src = src; s.defer = true;
      document.head.appendChild(s);
    }
  }

  // One quiet line at the end of every page replaces the warning boxes scattered through it.
  function addFooter() {
    if (document.querySelector('.tk-foot')) return;
    const foot = el('footer','tk-foot');
    const inner = el('div','tk-foot__inner');
    inner.append(el('span','tk-foot__brand','TK Empire'),
      el('span','tk-foot__legal','Paper research and public market data. Not financial advice. Past results do not guarantee future returns. No live orders.'));
    foot.append(inner);
    document.body.appendChild(foot);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded',build,{once:true});
  } else build();
})();
