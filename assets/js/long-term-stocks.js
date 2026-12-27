(() => {
  const list = document.querySelector('#longTermStockList');
  const form = document.querySelector('#longTermSecurityForm');
  const addButton = document.querySelector('#addLongTermSecurity');
  if (!list || !form) return;
  let editingId = null;
  let securities = [];
  const expandedSecurityIds = new Set();
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const privateHtml = value => window.AmountPrivacy ? AmountPrivacy.html(value) : escapeHtml(value);
  const money = (value, currency) => Number.isFinite(value) ? `${currency === 'USD' ? '$' : '¥'}${Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';

  async function request(url, options = {}) {
    const response = await fetch(url, { cache: 'no-store', ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.detail || payload.error || '操作失败');
    return payload;
  }

  function securityFormValues(security) {
    form.elements.name.value = security?.name || '';
    form.elements.symbol.value = security?.symbol || '';
    form.elements.currency.value = security?.currency || 'CNY';
    form.elements.market.value = security?.market || 'SH';
    form.elements.currency.disabled = Boolean(security);
  }

  function openSecurityForm(security = null) {
    editingId = security?.id || null;
    securityFormValues(security);
    form.hidden = false;
    form.querySelector('.long-term-form-status').textContent = '';
    form.elements.name.focus();
  }

  function closeSecurityForm() {
    editingId = null;
    form.reset();
    form.elements.currency.disabled = false;
    form.hidden = true;
  }

  function transactionRows(security) {
    if (!security.transactions.length) return '<tr><td colspan="4">尚未录入建仓或加仓记录</td></tr>';
    return security.transactions.map(item => `<tr><td>${item.date}</td><td>${privateHtml(money(item.price, security.currency))}</td><td>${Number(item.quantity).toLocaleString('zh-CN')}</td><td><button type="button" data-transaction-edit="${item.id}">编辑</button><button type="button" data-transaction-delete="${item.id}">删除</button></td></tr>`).join('');
  }

  function render() {
    if (!securities.length) {
      list.innerHTML = '<div class="stock-position-empty">尚未新增长持个股。</div>';
      return;
    }
    list.innerHTML = securities.map(security => {
      const metrics = security.metrics || {};
      const quote = security.quote;
      const status = security.error ? `行情不可用：${escapeHtml(security.error)}` : `${quote?.asOf || '—'} · ${escapeHtml(quote?.source || '')}${quote?.stale ? ' · 陈旧缓存' : ''}`;
      const expanded = expandedSecurityIds.has(security.id);
      const returnRate = Number.isFinite(metrics.returnRate) ? `${metrics.returnRate > 0 ? '+' : ''}${metrics.returnRate.toFixed(2)}%` : '—';
      const returnClass = metrics.returnRate > 0 ? 'positive' : metrics.returnRate < 0 ? 'negative' : '';
      return `<article class="long-term-card" data-security-id="${security.id}">
        <div class="long-term-card-head"><div class="long-term-card-title"><h3>${escapeHtml(security.name)}</h3><span>${escapeHtml(security.symbol)} · ${security.currency}</span></div><div class="long-term-detail-actions"><button type="button" data-security-expand aria-controls="long-term-details-${security.id}" aria-expanded="false" ${expanded ? 'hidden' : ''}>详情</button><button type="button" data-security-collapse aria-controls="long-term-details-${security.id}" aria-expanded="true" ${expanded ? '' : 'hidden'}>收起</button></div></div>
        <div class="long-term-metrics"><div><span>持仓数量</span><strong>${Number(metrics.quantity || 0).toLocaleString('zh-CN')}</strong></div><div><span>加权成本</span><strong>${privateHtml(money(metrics.averageCost, security.currency))}</strong></div><div><span>股票现价</span><strong>${privateHtml(money(quote?.latestPrice, security.currency))}</strong></div><div><span>收益率</span><strong class="${returnClass}">${returnRate}</strong></div></div>
        <div class="long-term-card-details" id="long-term-details-${security.id}" ${expanded ? '' : 'hidden'}>
          <div class="long-term-detail-head"><div><span>未实现收益</span><strong class="${metrics.profit > 0 ? 'positive' : metrics.profit < 0 ? 'negative' : ''}">${privateHtml(money(metrics.profit, security.currency))}</strong></div><p>${status}</p></div>
          <div class="long-term-card-actions"><button type="button" data-security-refresh>刷新现价</button><button type="button" data-security-edit>编辑标的</button><button type="button" class="danger" data-security-delete>删除标的</button></div>
          <table class="long-term-table"><thead><tr><th>日期</th><th>成交价格</th><th>数量</th><th>操作</th></tr></thead><tbody>${transactionRows(security)}</tbody></table>
          <button type="button" class="long-term-primary" data-transaction-add>增加建仓/加仓记录</button>
          <form class="long-term-form transaction-form" data-transaction-form hidden><label><span>日期</span><input type="date" name="date" required></label><label><span>成交价格</span><input type="number" name="price" min="0" step="any" required></label><label><span>数量</span><input type="number" name="quantity" min="0" step="any" required></label><div class="long-term-form-actions"><button type="submit">保存记录</button><button type="button" data-transaction-cancel>取消</button></div><p class="long-term-form-status" role="alert"></p></form>
        </div>
      </article>`;
    }).join('');
    bindCards();
  }

  function bindCards() {
    list.querySelectorAll('[data-security-id]').forEach(card => {
      const security = securities.find(item => item.id === card.dataset.securityId);
      const transactionForm = card.querySelector('[data-transaction-form]');
      let editingTransaction = null;
      const setDetailsExpanded = expanded => {
        expanded ? expandedSecurityIds.add(security.id) : expandedSecurityIds.delete(security.id);
        card.querySelector('.long-term-card-details').hidden = !expanded;
        card.querySelector('[data-security-expand]').hidden = expanded;
        card.querySelector('[data-security-collapse]').hidden = !expanded;
      };
      card.querySelector('[data-security-expand]').addEventListener('click', () => setDetailsExpanded(true));
      card.querySelector('[data-security-collapse]').addEventListener('click', () => setDetailsExpanded(false));
      card.querySelector('[data-security-edit]').addEventListener('click', () => openSecurityForm(security));
      card.querySelector('[data-security-refresh]').addEventListener('click', () => load(true));
      card.querySelector('[data-security-delete]').addEventListener('click', async () => {
        if (!window.confirm(`确认删除 ${security.name} 及其全部交易记录？`)) return;
        await request(`/api/long-term-stocks/${security.id}?confirm=1`, { method: 'DELETE' });
        await load();
      });
      const openTransaction = transaction => {
        editingTransaction = transaction || null;
        transactionForm.hidden = false;
        transactionForm.elements.date.value = transaction?.date || new Date().toISOString().slice(0, 10);
        transactionForm.elements.price.value = transaction?.price || '';
        transactionForm.elements.quantity.value = transaction?.quantity || '';
        transactionForm.elements.date.focus();
      };
      card.querySelector('[data-transaction-add]').addEventListener('click', () => openTransaction(null));
      card.querySelector('[data-transaction-cancel]').addEventListener('click', () => { transactionForm.hidden = true; });
      card.querySelectorAll('[data-transaction-edit]').forEach(button => button.addEventListener('click', () => openTransaction(security.transactions.find(item => item.id === button.dataset.transactionEdit))));
      card.querySelectorAll('[data-transaction-delete]').forEach(button => button.addEventListener('click', async () => {
        if (!window.confirm('确认删除这笔买入记录？')) return;
        await request(`/api/long-term-stocks/${security.id}/transactions/${button.dataset.transactionDelete}`, { method: 'DELETE' });
        await load();
      }));
      transactionForm.addEventListener('submit', async event => {
        event.preventDefault();
        const payload = Object.fromEntries(new FormData(transactionForm));
        const url = editingTransaction ? `/api/long-term-stocks/${security.id}/transactions/${editingTransaction.id}` : `/api/long-term-stocks/${security.id}/transactions`;
        try {
          await request(url, { method: editingTransaction ? 'PUT' : 'POST', body: JSON.stringify(payload) });
          await load();
        } catch (error) { transactionForm.querySelector('.long-term-form-status').textContent = error.message; }
      });
    });
  }

  async function load(force = false) {
    try {
      const payload = await request(`/api/long-term-stocks${force ? '?refresh=1' : ''}`);
      securities = payload.securities || [];
      render();
    } catch (error) { list.innerHTML = `<div class="history-error">${escapeHtml(error.message)}</div>`; }
  }

  addButton.addEventListener('click', () => openSecurityForm());
  form.querySelector('[data-security-cancel]').addEventListener('click', closeSecurityForm);
  form.elements.currency.addEventListener('change', () => { form.elements.market.value = form.elements.currency.value === 'USD' ? 'US' : 'SH'; });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const payload = Object.fromEntries(new FormData(form));
    if (editingId) payload.currency = securities.find(item => item.id === editingId).currency;
    try {
      await request(editingId ? `/api/long-term-stocks/${editingId}` : '/api/long-term-stocks', { method: editingId ? 'PUT' : 'POST', body: JSON.stringify(payload) });
      closeSecurityForm();
      await load();
    } catch (error) { form.querySelector('.long-term-form-status').textContent = error.message; }
  });

  load();
})();
