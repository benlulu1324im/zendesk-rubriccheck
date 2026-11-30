/* RubricCheck QA docs-site client interactions: mobile nav, theme showcase, billing toggle */
(function () {
  // 1. Mobile navigation drawer
  const toggleBtn = document.querySelector('[data-nav-toggle]');
  const drawer = document.querySelector('[data-mobile-drawer]');
  if (toggleBtn && drawer) {
    const closeDrawer = () => {
      drawer.classList.remove('is-open');
      toggleBtn.setAttribute('aria-expanded', 'false');
    };
    toggleBtn.addEventListener('click', () => {
      const next = !drawer.classList.contains('is-open');
      drawer.classList.toggle('is-open', next);
      toggleBtn.setAttribute('aria-expanded', String(next));
    });
    drawer.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', closeDrawer);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && drawer.classList.contains('is-open')) {
        closeDrawer();
        toggleBtn.focus();
      }
    });
  }

  // 2. Interactive Light / Dark Zendesk Garden product preview (index.html)
  const themeButtons = document.querySelectorAll('[data-preview-theme]');
  if (themeButtons.length > 0) {
    const sidebarImg = document.querySelector('[data-theme-img="sidebar"]');
    const dashImg = document.querySelector('[data-theme-img="dashboard"]');
    const frames = document.querySelectorAll('[data-theme-frame]');

    themeButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-preview-theme');
        themeButtons.forEach((b) => {
          b.setAttribute('aria-pressed', String(b === btn));
        });
        const isDark = mode === 'dark';
        if (sidebarImg) {
          sidebarImg.setAttribute(
            'src',
            isDark ? './assets/sidebar-pii-dark.webp' : './assets/sidebar-pii-light.webp'
          );
          sidebarImg.setAttribute(
            'alt',
            isDark
              ? 'RubricCheck QA ticket sidebar in Zendesk Dark Mode showing 87/100 Pass score and credit card PII redaction alert'
              : 'RubricCheck QA ticket sidebar in Zendesk Light Mode showing 87/100 Pass score and credit card PII redaction alert'
          );
        }
        if (dashImg) {
          dashImg.setAttribute(
            'src',
            isDark
              ? './assets/dashboard-overview-dark.webp'
              : './assets/dashboard-overview-light.webp'
          );
          dashImg.setAttribute(
            'alt',
            isDark
              ? 'RubricCheck QA navigation bar dashboard in Zendesk Dark Mode with quality KPIs and PII exposure queue'
              : 'RubricCheck QA navigation bar dashboard in Zendesk Light Mode with quality KPIs and PII exposure queue'
          );
        }
        frames.forEach((frame) => {
          frame.classList.toggle('stage-frame--dark', isDark);
        });
      });
    });
  }

  // 3. Monthly / Annual billing toggle (pricing.html)
  const cycleButtons = document.querySelectorAll('[data-billing-cycle]');
  if (cycleButtons.length > 0) {
    const amountNodes = document.querySelectorAll('[data-price-monthly]');
    const noteNodes = document.querySelectorAll('[data-note-monthly]');

    const applyCycle = (cycle) => {
      const isAnnual = cycle === 'annual';
      cycleButtons.forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.getAttribute('data-billing-cycle') === cycle));
      });
      amountNodes.forEach((el) => {
        el.textContent = isAnnual
          ? el.getAttribute('data-price-annual')
          : el.getAttribute('data-price-monthly');
      });
      noteNodes.forEach((el) => {
        el.textContent = isAnnual
          ? el.getAttribute('data-note-annual')
          : el.getAttribute('data-note-monthly');
      });
    };

    cycleButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        applyCycle(btn.getAttribute('data-billing-cycle'));
      });
    });
  }
})();
