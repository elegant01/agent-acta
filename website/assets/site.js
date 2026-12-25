(() => {
  document.querySelectorAll('[data-year]').forEach(node => {
    node.textContent = String(new Date().getFullYear());
  });

  const fallbackCopy = text => {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  };

  document.querySelectorAll('[data-copy]').forEach(button => {
    button.addEventListener('click', async () => {
      const target = document.getElementById(button.dataset.copy);
      if (!target) return;
      const text = target.textContent.trim();
      let copied = false;
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          copied = true;
        } else {
          copied = fallbackCopy(text);
        }
      } catch {
        copied = fallbackCopy(text);
      }
      const original = button.dataset.originalLabel || button.textContent;
      button.dataset.originalLabel = original;
      button.textContent = copied ? '已复制' : '请手动复制';
      button.dataset.copied = String(copied);
      window.clearTimeout(button._copyTimer);
      button._copyTimer = window.setTimeout(() => {
        button.textContent = original;
        delete button.dataset.copied;
      }, 1800);
    });
  });

  document.querySelectorAll('[data-gallery]').forEach(gallery => {
    const slides = [...gallery.querySelectorAll('[data-gallery-slide]')];
    const tabs = [...gallery.querySelectorAll('[data-gallery-to]')];
    const title = gallery.querySelector('[data-gallery-title]');
    const description = gallery.querySelector('[data-gallery-description]');
    const count = gallery.querySelector('[data-gallery-count]');
    const toggle = gallery.querySelector('[data-gallery-toggle]');
    const progress = gallery.querySelector('[data-gallery-progress]');
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const duration = 6500;
    let current = 0;
    let timer = null;
    let enabled = true;
    let hovered = false;
    let focused = false;
    let inView = true;
    let touchStartX = null;

    const updateToggle = () => {
      if (!toggle) return;
      const running = enabled && !reducedMotion.matches;
      toggle.textContent = running ? '暂停' : '播放';
      toggle.setAttribute('aria-label', running ? '暂停自动轮播' : '开始自动轮播');
    };

    const stopTimer = () => {
      window.clearInterval(timer);
      timer = null;
      gallery.classList.remove('is-playing');
      if (progress) {
        progress.style.transition = 'none';
        progress.style.transform = 'scaleX(0)';
      }
    };

    const startTimer = () => {
      stopTimer();
      updateToggle();
      if (!enabled || reducedMotion.matches || hovered || focused || document.hidden || !inView) return;
      gallery.classList.add('is-playing');
      if (progress) {
        void progress.offsetWidth;
        progress.style.transition = `transform ${duration}ms linear`;
        progress.style.transform = 'scaleX(1)';
      }
      timer = window.setInterval(() => show(current + 1), duration);
    };

    const show = (next) => {
      current = (next + slides.length) % slides.length;
      slides.forEach((slide, i) => {
        const active = i === current;
        slide.classList.toggle('is-active', active);
        slide.classList.toggle('is-before', i === (current - 1 + slides.length) % slides.length);
        slide.setAttribute('aria-hidden', String(!active));
      });
      tabs.forEach((tab, i) => {
        tab.classList.toggle('is-active', i === current);
        tab.setAttribute('aria-current', String(i === current));
      });
      const active = slides[current];
      if (title) title.textContent = active.dataset.title;
      if (description) description.textContent = active.dataset.description;
      if (count) count.textContent = `${String(current + 1).padStart(2, '0')} / ${String(slides.length).padStart(2, '0')}`;
      startTimer();
    };

    gallery.querySelector('[data-gallery-prev]')?.addEventListener('click', () => show(current - 1));
    gallery.querySelector('[data-gallery-next]')?.addEventListener('click', () => show(current + 1));
    tabs.forEach(tab => tab.addEventListener('click', () => show(Number(tab.dataset.galleryTo))));
    toggle?.addEventListener('click', () => {
      enabled = !enabled;
      startTimer();
    });
    gallery.addEventListener('mouseenter', () => { hovered = true; startTimer(); });
    gallery.addEventListener('mouseleave', () => { hovered = false; startTimer(); });
    gallery.addEventListener('focusin', () => { focused = true; startTimer(); });
    gallery.addEventListener('focusout', () => {
      if (!gallery.contains(document.activeElement)) { focused = false; startTimer(); }
    });
    gallery.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      show(current + (event.key === 'ArrowLeft' ? -1 : 1));
    });
    gallery.addEventListener('pointerdown', event => {
      if (event.pointerType === 'touch' || event.pointerType === 'pen') touchStartX = event.clientX;
    }, { passive: true });
    gallery.addEventListener('pointerup', event => {
      if (touchStartX === null) return;
      const delta = event.clientX - touchStartX;
      touchStartX = null;
      if (Math.abs(delta) > 45) show(current + (delta < 0 ? 1 : -1));
    }, { passive: true });
    gallery.addEventListener('pointercancel', () => { touchStartX = null; });
    document.addEventListener('visibilitychange', startTimer);
    reducedMotion.addEventListener('change', startTimer);
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(entries => {
        inView = entries[0]?.isIntersecting ?? true;
        startTimer();
      }, { threshold: .15 }).observe(gallery);
    }
    show(0);
  });

  if (document.body.classList.contains('docs-page')) {
    const menuButton = document.querySelector('.docs-menu-toggle');
    const sidebar = document.querySelector('.docs-sidebar');
    menuButton?.addEventListener('click', () => {
      const open = menuButton.getAttribute('aria-expanded') !== 'true';
      menuButton.setAttribute('aria-expanded', String(open));
      menuButton.textContent = open ? '关闭目录' : '文档目录';
      sidebar?.classList.toggle('is-open', open);
    });
    sidebar?.querySelectorAll('a[href^="#"]').forEach(link => {
      link.addEventListener('click', () => {
        menuButton?.setAttribute('aria-expanded', 'false');
        if (menuButton) menuButton.textContent = '文档目录';
        sidebar.classList.remove('is-open');
      });
    });
  }

  if (document.body.classList.contains('docs-page') && 'IntersectionObserver' in window) {
    const links = [...document.querySelectorAll('.docs-sidebar nav a, .docs-outline nav a')];
    const sections = links.map(link => document.querySelector(link.getAttribute('href'))).filter(Boolean);
    const setActive = id => {
      links.forEach(link => link.classList.toggle('active', link.getAttribute('href') === `#${id}`));
    };
    const observer = new IntersectionObserver(entries => {
      const visible = entries.filter(entry => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (visible[0]) setActive(visible[0].target.id);
    }, { rootMargin: '-90px 0px -65% 0px', threshold: 0 });
    sections.forEach(section => observer.observe(section));
    if (location.hash && document.querySelector(location.hash)) setActive(location.hash.slice(1));
  }
})();
