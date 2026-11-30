/* RubricCheck QA docs-site: Marketplace CTA config, scroll header, pipeline tabs, theme & billing toggles */
(function () {
  // Single source of truth for direct 1-click Zendesk Marketplace install (set in Stage 3 after listing goes live)
  const ZENDESK_MARKETPLACE_INSTALL_URL = "";

  // 1. Wire primary install CTAs automatically once Marketplace URL is live
  if (ZENDESK_MARKETPLACE_INSTALL_URL) {
    document.querySelectorAll("[data-install-cta]").forEach((el) => {
      el.setAttribute("href", ZENDESK_MARKETPLACE_INSTALL_URL);
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
      const liveLabel = el.getAttribute("data-live-label");
      if (liveLabel) el.textContent = liveLabel;
    });
  }

  // 2. Sticky header separation on scroll
  const header = document.querySelector("[data-site-header]");
  if (header && !header.classList.contains("site-header--solid")) {
    const syncHeader = () => {
      header.classList.toggle("is-scrolled", window.scrollY > 12);
    };
    syncHeader();
    window.addEventListener("scroll", syncHeader, { passive: true });
  }

  // 3. Mobile navigation drawer
  const toggleBtn = document.querySelector("[data-nav-toggle]");
  const drawer = document.querySelector("[data-mobile-drawer]");
  if (toggleBtn && drawer) {
    const closeDrawer = () => {
      drawer.classList.remove("is-open");
      toggleBtn.setAttribute("aria-expanded", "false");
    };
    toggleBtn.addEventListener("click", () => {
      const next = !drawer.classList.contains("is-open");
      drawer.classList.toggle("is-open", next);
      toggleBtn.setAttribute("aria-expanded", String(next));
    });
    drawer.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", closeDrawer);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && drawer.classList.contains("is-open")) {
        closeDrawer();
        toggleBtn.focus();
      }
    });
  }

  // 4. Interactive 3-step visual workflow (How it works)
  const stepTabs = Array.from(document.querySelectorAll("[data-step-tab]"));
  const stepPanels = Array.from(document.querySelectorAll("[data-step-panel]"));
  if (stepTabs.length > 0 && stepPanels.length > 0) {
    const activateStep = (stepId) => {
      stepTabs.forEach((tab) => {
        const active = tab.getAttribute("data-step-tab") === stepId;
        tab.setAttribute("aria-selected", String(active));
        tab.setAttribute("tabindex", active ? "0" : "-1");
      });
      stepPanels.forEach((panel) => {
        const active = panel.getAttribute("data-step-panel") === stepId;
        panel.classList.toggle("is-active", active);
        panel.hidden = !active;
      });
    };

    stepTabs.forEach((tab, idx) => {
      tab.addEventListener("click", () => {
        activateStep(tab.getAttribute("data-step-tab"));
      });
      tab.addEventListener("keydown", (e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowDown") {
          e.preventDefault();
          const next = stepTabs[(idx + 1) % stepTabs.length];
          next.focus();
          activateStep(next.getAttribute("data-step-tab"));
        } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
          e.preventDefault();
          const prev = stepTabs[(idx - 1 + stepTabs.length) % stepTabs.length];
          prev.focus();
          activateStep(prev.getAttribute("data-step-tab"));
        }
      });
    });
  }

  // 5. Interactive Light / Dark Zendesk workspace preview
  const themeButtons = document.querySelectorAll("[data-preview-theme]");
  if (themeButtons.length > 0) {
    const sidebarImg = document.querySelector('[data-theme-img="sidebar"]');
    const dashImg = document.querySelector('[data-theme-img="dashboard"]');
    const frames = document.querySelectorAll("[data-theme-frame]");

    themeButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-preview-theme");
        const isDark = mode === "dark";
        themeButtons.forEach((b) => {
          b.setAttribute("aria-pressed", String(b === btn));
        });
        if (sidebarImg) {
          sidebarImg.setAttribute(
            "src",
            isDark ? "./assets/sidebar-pii-dark.webp" : "./assets/sidebar-pii-light.webp"
          );
          sidebarImg.setAttribute(
            "alt",
            isDark
              ? "RubricCheck QA ticket sidebar in Zendesk Dark Mode showing score and PII redaction alert"
              : "RubricCheck QA ticket sidebar in Zendesk Light Mode showing score and PII redaction alert"
          );
        }
        if (dashImg) {
          dashImg.setAttribute(
            "src",
            isDark
              ? "./assets/dashboard-overview-dark.webp"
              : "./assets/dashboard-overview-light.webp"
          );
          dashImg.setAttribute(
            "alt",
            isDark
              ? "RubricCheck QA workspace overview in Zendesk Dark Mode"
              : "RubricCheck QA workspace overview in Zendesk Light Mode"
          );
        }
        frames.forEach((frame) => {
          frame.classList.toggle("ui-shot--dark", isDark);
        });
      });
    });
  }

  // 6. Monthly / Annual billing toggle (home & pricing pages)
  const cycleButtons = document.querySelectorAll("[data-billing-cycle]");
  if (cycleButtons.length > 0) {
    const amountNodes = document.querySelectorAll("[data-price-monthly]");
    const noteNodes = document.querySelectorAll("[data-note-monthly]");

    const applyCycle = (cycle) => {
      const isAnnual = cycle === "annual";
      cycleButtons.forEach((btn) => {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-billing-cycle") === cycle));
      });
      amountNodes.forEach((el) => {
        el.textContent = isAnnual
          ? el.getAttribute("data-price-annual")
          : el.getAttribute("data-price-monthly");
      });
      noteNodes.forEach((el) => {
        el.textContent = isAnnual
          ? el.getAttribute("data-note-annual")
          : el.getAttribute("data-note-monthly");
      });
    };

    cycleButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        applyCycle(btn.getAttribute("data-billing-cycle"));
      });
    });
  }

  // 7. Gentle scroll reveals (never traps elements invisible on jump links or fast scroll)
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const revealNodes = Array.from(document.querySelectorAll("[data-reveal]"));
  if (!reduceMotion && "IntersectionObserver" in window && revealNodes.length > 0) {
    document.documentElement.classList.add("js-ready");

    const revealVisible = () => {
      const cutoff = window.innerHeight * 0.98;
      revealNodes.forEach((el) => {
        if (!el.classList.contains("is-visible") && el.getBoundingClientRect().top <= cutoff) {
          el.classList.add("is-visible");
        }
      });
    };

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.02 }
    );

    revealNodes.forEach((el) => observer.observe(el));
    revealVisible();
    window.addEventListener("scroll", revealVisible, { passive: true });
    window.addEventListener("hashchange", revealVisible);
  }
})();
