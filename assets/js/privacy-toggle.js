(() => {
  const STORAGE_KEY = 'trading-system-amounts-hidden';
  let hidden = false;

  try {
    hidden = localStorage.getItem(STORAGE_KEY) === 'true';
  } catch (_) {
    hidden = false;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>'"]/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[character]));
  }

  function mask(value) {
    return String(value).replace(/\d[\d,.]*/g, number => '*'.repeat((number.match(/\d/g) || []).length));
  }

  function display(value) {
    const text = String(value);
    return hidden ? mask(text) : text;
  }

  function html(value) {
    const text = String(value);
    return `<span data-private-value="${escapeHtml(text)}">${escapeHtml(display(text))}</span>`;
  }

  function attribute(value) {
    return `data-private-value="${escapeHtml(String(value))}"`;
  }

  function apply(element) {
    const original = element.dataset.privateValue;
    if (original === undefined) return;
    const next = display(original);
    if (element.textContent !== next) element.textContent = next;
  }

  function applyAll(root = document) {
    if (root.nodeType === Node.ELEMENT_NODE && root.matches('[data-private-value]')) apply(root);
    root.querySelectorAll?.('[data-private-value]').forEach(apply);
  }

  function setText(element, value) {
    element.dataset.privateValue = String(value);
    apply(element);
  }

  function eyeIcon() {
    return hidden
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 10.7a2 2 0 0 0 2.7 2.7M9.9 4.2A10.8 10.8 0 0 1 12 4c5 0 8.7 4.4 9.5 5.5a4 4 0 0 1 .5.8M6.6 6.6A17.3 17.3 0 0 0 2.5 11.5C3.3 12.6 7 17 12 17c1.4 0 2.7-.3 3.8-.9"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12S6 7 12 7s9.5 5 9.5 5-3.5 5-9.5 5S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.5"/></svg>';
  }

  function updateButton(button) {
    button.innerHTML = eyeIcon();
    button.setAttribute('aria-pressed', String(hidden));
    button.setAttribute('aria-label', hidden ? '显示金额' : '隐藏金额');
    button.title = hidden ? '显示金额' : '隐藏金额';
  }

  function toggle(button) {
    hidden = !hidden;
    try {
      localStorage.setItem(STORAGE_KEY, String(hidden));
    } catch (_) {}
    applyAll();
    document.querySelectorAll('[data-privacy-toggle]').forEach(updateButton);
    window.dispatchEvent(new CustomEvent('amountprivacychange', { detail: { hidden } }));
  }

  function installButton() {
    const topbar = document.querySelector('.topbar-inner');
    if (!topbar || topbar.querySelector('[data-privacy-toggle]')) return;

    let actions = topbar.querySelector(':scope > .actions, :scope > .top-actions, :scope > .privacy-actions');
    if (!actions) {
      actions = document.createElement('div');
      actions.className = 'privacy-actions';
      [...topbar.children].slice(1).forEach(child => actions.appendChild(child));
      topbar.appendChild(actions);
    } else {
      actions.classList.add('privacy-actions');
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'privacy-toggle';
    button.dataset.privacyToggle = '';
    updateButton(button);
    button.addEventListener('click', () => toggle(button));
    actions.prepend(button);
  }

  const style = document.createElement('style');
  style.textContent = `
    .privacy-actions { display:flex; align-items:center; gap:8px; margin-left:auto; }
    .privacy-toggle { width:38px; height:38px; flex:0 0 auto; display:grid; place-items:center; padding:0; border:1px solid var(--line, #dfe4e1); border-radius:7px; background:var(--surface, #fff); color:var(--ink, #17201c); cursor:pointer; }
    .privacy-toggle:hover { border-color:#b7c1bc; background:#fbfcfb; }
    .privacy-toggle:focus-visible { outline:2px solid var(--green, #2d6a4f); outline-offset:2px; }
    .privacy-toggle svg { width:18px; height:18px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; }
    .top-actions .privacy-toggle { display:grid; }
  `;
  document.head.appendChild(style);

  window.AmountPrivacy = {
    applyAll,
    attribute,
    display,
    html,
    isHidden: () => hidden,
    mask,
    setText
  };

  installButton();
  applyAll();

  new MutationObserver(mutations => {
    mutations.forEach(mutation => {
      if (mutation.type === 'attributes') apply(mutation.target);
      mutation.addedNodes.forEach(node => {
        if (node.nodeType === Node.ELEMENT_NODE) applyAll(node);
      });
    });
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-private-value'] });
})();
