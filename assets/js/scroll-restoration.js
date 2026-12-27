(() => {
  const POSITION_PREFIX = 'wangchangying-scroll-position:';
  const RESTORE_REQUEST_KEY = 'wangchangying-scroll-restore-request';
  const ORIGIN_PREFIX = 'wangchangying-navigation-origin:';
  const ORIGIN_MAX_AGE = 2 * 60 * 60 * 1000;

  function pageId(url = location.href) {
    const parsed = new URL(url, location.origin);
    const pathname = parsed.pathname === '/index.html' ? '/' : parsed.pathname;
    return `${pathname}${parsed.search}`;
  }

  function positionKey(id = pageId()) {
    return `${POSITION_PREFIX}${id}`;
  }

  function originKey(id = pageId()) {
    return `${ORIGIN_PREFIX}${id}`;
  }

  function savePosition() {
    try {
      sessionStorage.setItem(positionKey(), String(window.scrollY));
    } catch (_) {}
  }

  function shouldRestore() {
    try {
      if (sessionStorage.getItem(RESTORE_REQUEST_KEY) === pageId()) return true;
      return performance.getEntriesByType('navigation')[0]?.type === 'back_forward';
    } catch (_) {
      return false;
    }
  }

  function restoreAfterRender() {
    if (!shouldRestore()) return;

    let savedPosition;
    try {
      savedPosition = Number(sessionStorage.getItem(positionKey()));
      if (sessionStorage.getItem(RESTORE_REQUEST_KEY) === pageId()) {
        sessionStorage.removeItem(RESTORE_REQUEST_KEY);
      }
    } catch (_) {
      return;
    }
    if (!Number.isFinite(savedPosition) || savedPosition < 0) return;

    const restore = () => window.scrollTo(0, savedPosition);
    requestAnimationFrame(() => requestAnimationFrame(restore));
    setTimeout(restore, 100);
    setTimeout(restore, 400);
  }

  function rememberNavigation(destination) {
    const target = new URL(destination, location.href);
    const targetId = pageId(target.href);
    const sourceId = pageId();
    if (target.origin !== location.origin || targetId === sourceId) return;

    try {
      savePosition();
      sessionStorage.setItem(originKey(targetId), JSON.stringify({
        source: sourceId,
        createdAt: Date.now()
      }));
    } catch (_) {}
  }

  function navigate(destination) {
    rememberNavigation(destination);
    location.href = destination;
  }

  window.addEventListener('pagehide', savePosition);
  window.addEventListener('pageshow', event => {
    if (event.persisted) restoreAfterRender();
  });

  document.addEventListener('click', event => {
    const link = event.target.closest('a[data-return-to]');
    if (event.defaultPrevented || (event.button !== undefined && event.button !== 0) || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    if (link) {
      try {
        const expectedPage = pageId(link.dataset.returnTo);
        const savedOrigin = JSON.parse(sessionStorage.getItem(originKey()) || 'null');
        const originIsValid = savedOrigin?.source === expectedPage
          && Date.now() - savedOrigin.createdAt <= ORIGIN_MAX_AGE;
        if (!originIsValid) return;

        savePosition();
        sessionStorage.setItem(RESTORE_REQUEST_KEY, expectedPage);
        sessionStorage.removeItem(originKey());
        event.preventDefault();
        location.href = link.href;
      } catch (_) {
        // The link's href remains the fallback for direct visits.
      }
      return;
    }

    const outboundLink = event.target.closest('a[href]');
    if (outboundLink) {
      try {
        rememberNavigation(outboundLink.href);
      } catch (_) {}
    }
  });

  window.ScrollRestoration = { navigate, restoreAfterRender };
})();
