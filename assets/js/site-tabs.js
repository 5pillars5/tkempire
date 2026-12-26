(() => {
  'use strict';
  // One site map drives the shared header and the "More" menu on every page,
  // matching the header of the homepage app (/experience/).
  // Focused site map: the live chart, the heat maps and the wallets.
  // Other pages still exist at their URLs; they are just out of the menus.
  const tabs = [
    ['EAI Live Deck','/eai-live.html','live'],
    ['Empire Radar','/radar.html','live'],
    ['Capital Intelligence','/capital-flow.html','live'],
    ['Wallet Positions','/smart-money.html','smart'],
    ['Wallet Watch','/wallet-watch.html','smart'],
    ['Flow Map','/smart-money-flow.html','smart'],
    ['Services','/services.html','connect'],
    ['Web Studio','/web-studio.html','connect'],
    ['About TK Empire','/about.html','connect']
  ];
  const groups = [
    ['Live','live'],
    ['Wallets & Heat','smart'],
    ['Empire','connect']
  ];
  // Primary destinations: the same four as the homepage app.
  const APP = '/experience/index.html';
  const primary = [
    ['Home', '/', '<path d="M3 10.5 12 3l9 7.5V21h-6v-7H9v7H3z"/>'],
    ['Chart', '/eai-live.html', '<path d="M3 12h4l3-7 4 14 3-7h4"/>'],
    ['Wallets', '/smart-money.html', '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M16 12h2M3 9h18"/>'],
    ['Heat', '/smart-money-flow.html', '<path d="M3 3h5v5H3zM10 3h5v5h-5zM17 3h4v5h-4zM3 10h5v5H3zM10 10h5v5h-5zM17 10h4v5h-4zM3 17h5v4H3zM10 17h5v4h-5zM17 17h4v4h-4z"/>']
  ];

  // Sales pages (body data-nav="studio") get a plain menu for business owners instead of the
  // market shortcuts: no price ticker, no trading links, no trading disclaimer.
  const STUDIO = document.body && document.body.dataset.nav === 'studio';
  const studioPrimary = [
    ['Packages', '#packages', '<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5 12 12l9-4.5M12 12v9"/>'],
    ['Samples', '#work', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 9v11"/>'],
    ['Get a sample', '#start', '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>']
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
    // Studio pages keep the More menu to the company pages; the market pages stay off it.
    groups.filter(([,kind]) => !STUDIO || kind === 'connect').forEach(([heading,kind]) => {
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
    if (STUDIO) quick.style.gridTemplateColumns = 'repeat(3,minmax(0,1fr))'; // three tabs fill the phone tab bar (ignored on desktop, where it is a row)
    (STUDIO ? studioPrimary : primary).forEach(([label,href,icon]) => {
      const a = el('a','empire-global-nav__quick-link');
      a.href = href;
      a.innerHTML = svg(icon);
      a.append(el('span','',label));
      quick.appendChild(a);
    });
    // The live chart stays one tap away from every page.
    const genesisShortcut = el('a','empire-global-nav__shortcut','Live Deck');
    genesisShortcut.href = '/eai-live.html';
    genesisShortcut.setAttribute('aria-label','Open the EAI Live Deck chart');
    if (current === 'eai-live.html') genesisShortcut.setAttribute('aria-current','page');
    // Live price ticker in the corner.
    const ticker = el('span','tk-ticker');
    if (STUDIO) inner.append(brand,toggle,links);
    else inner.append(brand,genesisShortcut,toggle,links);
    brand.after(quick);
    if (!STUDIO) quick.after(ticker);
    nav.appendChild(inner);
    if (statusNodes.length) {
      const status = el('div','empire-global-nav__status');
      statusNodes.forEach(node => status.appendChild(node));
      nav.appendChild(status);
    }
    document.querySelectorAll('#empire-site-tabs, .empire-section-rail, .tk-rail').forEach(x => x.remove());
    if (STUDIO) return;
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
