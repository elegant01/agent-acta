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
