(() => {
  'use strict';
  // One site map drives everything a visitor uses to find their way:
  // the top bar, the "All pages" menu, the breadcrumb and the in-section tabs.
  // Rename or move a page here and every page updates together.
  const tabs = [
    ['Overview','/app.html','genesis'],
    ['Genesis Signals','/genesis-signals.html','genesis'],
    ['Paper Results','/results.html','genesis'],
    ['Command Center','/dashboard.html','genesis'],
    ['Testnet Portfolio','/testnet.html','genesis'],
    ['Portfolio Lab','/portfolio.html','genesis'],
    ['Wallet Signals','/smart-money-signals.html','smart'],
    ['Wallet Positions','/smart-money.html','smart'],
    ['Flow Map','/smart-money-flow.html','smart'],
    ['Wallet Watch','/wallet-watch.html','smart'],
    ['Market Outcomes','/smart-money-market.html','smart'],
    ['Research','/research.html','learn'],
    ['Kalshi Predictions','/kalshi-predictions.html','learn'],
    ['Sports Intelligence','/sports-intelligence.html','learn'],
    ['Learn Trading','/learn.html','learn'],
    ['Recovery Lab','/recovery.html','learn'],
    ['About TK Empire','/about.html','connect'],
    ['Community','/community.html','connect'],
    ['Private Beta','/join.html','connect']
  ];
  // One line per page: what you will find there, in plain words.
  const blurbs = {
    '/app.html':'Today’s status and results at a glance',
    '/genesis-signals.html':'Current signals and open paper positions',
    '/results.html':'Win rate, closed trades and history',
    '/dashboard.html':'Detailed engine status and diagnostics',
    '/testnet.html':'Hyperliquid testnet balance, orders and P&L',
    '/portfolio.html':'Strategy telemetry and private planning notes',
    '/smart-money-signals.html':'Fresh buys, sells and unusual activity',
    '/smart-money.html':'Top wallets’ performance and holdings',
    '/smart-money-flow.html':'Where wallet money is flowing, by market',
    '/wallet-watch.html':'Near-live trades from watched wallets',
    '/smart-money-market.html':'Current prices on tracked Polymarket events',
    '/research.html':'Market regime, indicator weights and reasoning',
    '/kalshi-predictions.html':'Public Kalshi markets alongside Polymarket',
    '/sports-intelligence.html':'Public sports events, market activity and reported scores',
    '/learn.html':'Risk, market structure and methodology',
    '/recovery.html':'Plan your way back from a drawdown',
    '/about.html':'Our story and operating principles',
    '/community.html':'The Imperians community',
    '/join.html':'Request access to Genesis'
  };
  // [menu heading, key, one-line summary, page the top-bar link opens]
  const groups = [
    ['Genesis','genesis','Our AI trading engine. Paper trading only — no real money.','/app.html'],
    ['Smart Money','smart','What large Polymarket wallets are doing. Research only.','/smart-money-signals.html'],
    ['Research & Learn','learn','Market research and trading education.','/research.html'],
    ['About','connect','Who we are and how to get involved.','/about.html']
  ];
  // Data mode shown beside the breadcrumb, so visitors always know what they are looking at.
  const modes = {genesis:'paper',smart:'research',learn:'research',connect:'about'};
  const pageMode = {'/testnet.html':'testnet'};
  const modeLabel = {paper:'PAPER · NO LIVE ORDERS',testnet:'HYPERLIQUID TESTNET',research:'PUBLIC RESEARCH',about:'TK EMPIRE'};

  const file = p => (p || '').split('/').filter(Boolean).pop() || 'index.html';
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  window.TKSiteMap = {tabs, groups, blurbs};

  function build() {
    const current = file(location.pathname);
    const currentTab = tabs.find(([,href]) => file(href) === current);
    const currentGroup = currentTab ? currentTab[2] : null;
    let nav = document.querySelector('body > nav.empire-global-nav, body > nav');
    if (!nav) { nav = document.createElement('nav'); document.body.prepend(nav); }
    nav.className = 'empire-global-nav';
    nav.setAttribute('aria-label','Main navigation');
    // Never replace an in-page navigation such as the Smart Money Flow Map links.
    // Command-center scripts update these existing status nodes by ID.
    const statusNodes = [...nav.querySelectorAll('#genesis-nav-status, #modePill, #lastUpdated')];
    nav.replaceChildren();
    const skipLink = document.body.querySelector(':scope > .skip');
    if (skipLink) skipLink.after(nav);
    else document.body.prepend(nav);

    const inner = el('div','empire-global-nav__inner');
    const brand = el('a','empire-global-nav__brand');
    brand.href = '/';
    brand.setAttribute('aria-label','TK Empire home');
    brand.innerHTML = '<img src="/assets/img/tk-empire-crest-192.jpg" alt=""><span>TK EMPIRE<small>BUILT FOR LEGACY</small></span>';

    const toggle = el('button','empire-global-nav__toggle');
    toggle.type = 'button';
    toggle.append(el('span','empire-global-nav__toggle-wide','All pages'),el('span','empire-global-nav__toggle-narrow','Menu'));
    toggle.setAttribute('aria-expanded','false');
    toggle.setAttribute('aria-controls','empire-nav-links');
    toggle.setAttribute('aria-label','Explore menu: all TK Empire pages');

    // "All pages" panel: one column per section, every page with a one-line description.
    const links = el('div','empire-global-nav__links');
    links.id = 'empire-nav-links';
    const home = el('a','empire-global-nav__home','← Home');
    home.href = '/';
    if (current === 'index.html') home.setAttribute('aria-current','page');
    links.appendChild(home);
    groups.forEach(([heading,kind,summary]) => {
      const group = el('div','empire-global-nav__group' + (kind === currentGroup ? ' is-current-section' : ''));
      group.append(el('div','empire-global-nav__group-title',heading),el('p','empire-global-nav__group-summary',summary));
      tabs.filter(tab => tab[2] === kind).forEach(([label,href]) => {
        const link = el('a','empire-global-nav__link');
        link.href = href;
        link.append(el('span','empire-global-nav__link-label',label));
        // The page name is the link's accessible name; the description is read after it.
        link.setAttribute('aria-label',label);
        if (blurbs[href]) {
          const desc = el('span','empire-global-nav__link-desc',blurbs[href]);
          desc.id = 'nav-desc-' + file(href).replace(/\.html$/,'');
          link.setAttribute('aria-describedby',desc.id);
          link.append(desc);
        }
        if (file(href) === current) { link.classList.add('is-active'); link.setAttribute('aria-current','page'); }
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
        // On phones the menu is one long column: start it at the section you are in.
        const here = links.querySelector('.is-current-section');
        if (here && window.matchMedia('(max-width:1120px)').matches) links.scrollTop = here.offsetTop - 8;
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

    // The most-used page stays one tap away on every screen size.
    const genesisShortcut = el('a','empire-global-nav__shortcut','Genesis Signals');
    genesisShortcut.href = '/genesis-signals.html';
    genesisShortcut.setAttribute('aria-label','Open Genesis Signals — paper positions');
    if (current === 'genesis-signals.html') genesisShortcut.setAttribute('aria-current','page');
    // Wide screens: the four sections sit in the top bar; the one you are in is underlined.
    // aria-current stays on the page link in the menu, so assistive tech announces one current page.
    const quick = el('div','empire-global-nav__quick');
    groups.forEach(([heading,kind,,href]) => {
      const a = el('a','empire-global-nav__quick-link',heading);
      a.href = href;
      if (kind === currentGroup) a.classList.add('is-current');
      quick.appendChild(a);
    });
    inner.append(brand,genesisShortcut,toggle,links);
    brand.after(quick);
    nav.appendChild(inner);
    if (statusNodes.length) {
      const status = el('div','empire-global-nav__status');
      status.setAttribute('aria-label','Genesis live status');
      statusNodes.forEach(node => status.appendChild(node));
      nav.appendChild(status);
    }
    document.querySelectorAll('#empire-site-tabs').forEach(x => x.remove());
    buildSectionRail(currentTab, nav);
    if (!document.querySelector('script[src*="/assets/js/genesis-live.js"]')) {
      const live = document.createElement('script');
      live.src = '/assets/js/genesis-live.js?v=2';
      live.defer = true;
      document.head.appendChild(live);
    }
  }

  // "You are here": Home › Section › Page, the data mode, and tabs for every page in the section.
  function buildSectionRail(currentTab, nav) {
    if (!currentTab) return;
    document.querySelectorAll('.empire-section-rail, .tk-rail').forEach(x => x.remove());
    const [label,href,kind] = currentTab;
    const group = groups.find(g => g[1] === kind);
    const rail = el('div','tk-rail');
    const top = el('div','tk-rail__top');
    const crumbs = el('nav','tk-rail__crumbs');
    crumbs.setAttribute('aria-label','Breadcrumb');
    const ol = el('ol');
    const homeLi = el('li'); const homeA = el('a','', 'Home'); homeA.href = '/'; homeLi.append(homeA);
    const secLi = el('li'); const secA = el('a','', group[0]); secA.href = group[3]; secLi.append(secA);
    const pageLi = el('li'); const pageSpan = el('span','', label); pageSpan.setAttribute('aria-current','page'); pageLi.append(pageSpan);
    ol.append(homeLi,secLi,pageLi);
    crumbs.append(ol);
    const mode = pageMode[href] || modes[kind];
    const chip = el('span','tk-rail__mode',modeLabel[mode]);
    chip.dataset.type = mode;
    top.append(crumbs,chip);
    const sectionTabs = el('nav','tk-rail__tabs');
    sectionTabs.setAttribute('aria-label',group[0] + ' pages');
    tabs.filter(t => t[2] === kind).forEach(([l,h]) => {
      const a = el('a','tk-rail__tab',l);
      a.href = h;
      if (h === href) a.classList.add('is-current');
      sectionTabs.append(a);
    });
    rail.append(top,sectionTabs);
    const anchor = nav.nextElementSibling && nav.nextElementSibling.classList.contains('genesis-live-strip') ? nav.nextElementSibling : nav;
    anchor.after(rail);
    // Keep the current tab in view on phones, where the tab row scrolls sideways.
    const cur = sectionTabs.querySelector('.is-current');
    if (cur && sectionTabs.scrollWidth > sectionTabs.clientWidth) sectionTabs.scrollLeft = cur.offsetLeft - 16;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded',build,{once:true});
  } else build();
})();
