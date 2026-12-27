(() => {
  const SCROLL_KEY = 'wangchangying-stock-position-scroll';
  const expandedDetails = new Set();

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[character]));
  }

  function privateHtml(value) {
    return window.AmountPrivacy ? window.AmountPrivacy.html(value) : escapeHtml(value);
  }

  function money(value, currency, signed = false) {
    if (!Number.isFinite(value)) return '—';
    const sign = value < 0 ? '-' : signed && value > 0 ? '+' : '';
    const symbol = currency === 'USD' ? '$' : '¥';
    return `${sign}${symbol}${Math.abs(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function rate(position) {
    const result = PortfolioSnapshot.calculate(position);
    return Number.isFinite(result.returnRate) ? PortfolioSnapshot.formatRate(result.returnRate) : '—';
  }

  function valueClass(value) {
    return !Number.isFinite(value) || value === 0 ? '' : value > 0 ? 'positive' : 'negative';
  }

  function positionRow(position, currency) {
    const returnRate = rate(position);
    return `<article class="stock-position-row">
      <div class="stock-position-name"><strong>${escapeHtml(position.name)}</strong><span>${escapeHtml(position.source)}</span></div>
      <div class="stock-position-values">
        <div><span>当前持仓</span><b>${privateHtml(money(position.holding, currency))}</b></div>
        <div><span>累计收益</span><b class="${valueClass(position.totalProfit)}">${privateHtml(money(position.totalProfit, currency, true))}</b></div>
        <div><span>收益率</span><b class="${valueClass(position.totalProfit)}">${escapeHtml(returnRate)}</b></div>
      </div>
      <div class="stock-position-actions">
        <button type="button" data-position-edit="${escapeHtml(position.id)}" data-name="${escapeHtml(position.name)}" data-source="${escapeHtml(position.source)}" data-holding="${Number(position.holding)}" data-total-profit="${Number(position.totalProfit)}">编辑</button>
        <button class="stock-position-delete" type="button" data-position-delete="${escapeHtml(position.id)}">删除</button>
      </div>
    </article>`;
  }

  function render(options) {
    const positions = Array.isArray(options.record?.positions) ? options.record.positions : [];
    const currency = options.currency || 'CNY';
    const key = `${options.scope}:${options.targetId}`;
    const detailsExpanded = expandedDetails.has(key);
    return `<section class="stock-position-manager" data-stock-position-manager data-scope="${escapeHtml(options.scope)}" data-target-id="${escapeHtml(options.targetId)}" data-currency="${escapeHtml(currency)}" ${options.outerExpanded === false ? 'hidden' : ''}>
      <div class="stock-position-manager-head">
        <div><h3>具体持仓明细</h3><p>各笔收益率及上方汇总由系统自动计算</p></div>
        <div><span>${positions.length} 笔</span><button type="button" data-position-detail-toggle aria-expanded="${detailsExpanded}">${detailsExpanded ? '收起' : '详情'}</button><button type="button" data-position-form-toggle>新增持仓</button></div>
      </div>
      <div class="stock-position-manager-body" ${detailsExpanded ? '' : 'hidden'}>
        <div class="stock-position-list">${positions.length ? positions.map(position => positionRow(position, currency)).join('') : '<p class="stock-position-empty">暂无具体持仓，点击“新增持仓”录入。</p>'}</div>
        <form class="stock-position-form" hidden>
          <label><span>持仓名称</span><input name="name" maxlength="80" required placeholder="例如：某某指数基金"></label>
          <label><span>持仓来源</span><input name="source" maxlength="80" required placeholder="例如：支付宝、摩根 App"></label>
          <label><span>当前持仓（${currency === 'USD' ? '美元' : '元'}）</span><input name="holding" type="number" min="0" step="0.01" required></label>
          <label><span>累计收益（${currency === 'USD' ? '美元' : '元'}，可为负数）</span><input name="totalProfit" type="number" step="0.01" required></label>
          <div class="stock-position-form-actions"><button type="submit">保存</button><button type="button" data-position-form-cancel>取消</button></div>
          <p class="stock-position-form-status" role="status"></p>
        </form>
      </div>
    </section>`;
  }

  function managerKey(manager) {
    return `${manager.dataset.scope}:${manager.dataset.targetId}`;
  }

  function setManagerDetails(manager, expanded) {
    const body = manager.querySelector('.stock-position-manager-body');
    const button = manager.querySelector('[data-position-detail-toggle]');
    body.hidden = !expanded;
    button.setAttribute('aria-expanded', String(expanded));
    button.textContent = expanded ? '收起' : '详情';
    if (expanded) expandedDetails.add(managerKey(manager));
    else expandedDetails.delete(managerKey(manager));
  }

  function rememberPosition(manager) {
    try {
      sessionStorage.setItem(SCROLL_KEY, JSON.stringify({
        page: `${location.pathname}${location.search}`,
        scope: manager.dataset.scope,
        targetId: manager.dataset.targetId,
        viewportTop: manager.getBoundingClientRect().top,
        detailsExpanded: !manager.querySelector('.stock-position-manager-body')?.hidden
      }));
    } catch (_) {}
  }

  function restorePosition(root) {
    let saved;
    try {
      saved = JSON.parse(sessionStorage.getItem(SCROLL_KEY) || 'null');
      if (!saved || saved.page !== `${location.pathname}${location.search}`) return;
      sessionStorage.removeItem(SCROLL_KEY);
    } catch (_) { return; }
    const manager = root.querySelector(`[data-stock-position-manager][data-scope="${saved.scope}"][data-target-id="${saved.targetId}"]`);
    if (!manager || !Number.isFinite(saved.viewportTop)) return;
    if (saved.detailsExpanded) setManagerDetails(manager, true);
    const restore = () => window.scrollBy(0, manager.getBoundingClientRect().top - saved.viewportTop);
    requestAnimationFrame(() => requestAnimationFrame(restore));
    setTimeout(restore, 120);
  }

  function pendingTarget(scope) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(SCROLL_KEY) || 'null');
      if (saved?.page === `${location.pathname}${location.search}` && saved.scope === scope) return saved.targetId || null;
    } catch (_) {}
    return null;
  }

  function resetForm(form) {
    form.reset();
    delete form.dataset.editId;
    form.querySelector('[type="submit"]').textContent = '保存';
    form.querySelector('.stock-position-form-status').textContent = '';
  }

  function bind(root = document) {
    root.querySelectorAll('[data-stock-position-manager]').forEach(manager => {
      const form = manager.querySelector('.stock-position-form');
      const formToggle = manager.querySelector('[data-position-form-toggle]');
      const detailToggle = manager.querySelector('[data-position-detail-toggle]');
      const openForm = () => {
        setManagerDetails(manager, true);
        form.hidden = false;
        formToggle.setAttribute('aria-expanded', 'true');
        form.querySelector('[name="name"]').focus();
      };
      const closeForm = () => {
        form.hidden = true;
        formToggle.setAttribute('aria-expanded', 'false');
        resetForm(form);
      };

      detailToggle.addEventListener('click', () => {
        const expanding = manager.querySelector('.stock-position-manager-body').hidden;
        if (!expanding) closeForm();
        setManagerDetails(manager, expanding);
      });
      formToggle.addEventListener('click', () => form.hidden ? openForm() : closeForm());
      form.querySelector('[data-position-form-cancel]').addEventListener('click', closeForm);

      manager.querySelectorAll('[data-position-edit]').forEach(button => {
        button.addEventListener('click', () => {
          form.elements.name.value = button.dataset.name;
          form.elements.source.value = button.dataset.source;
          form.elements.holding.value = button.dataset.holding;
          form.elements.totalProfit.value = button.dataset.totalProfit;
          form.dataset.editId = button.dataset.positionEdit;
          form.querySelector('[type="submit"]').textContent = '保存修改';
          openForm();
        });
      });

      form.addEventListener('submit', async event => {
        event.preventDefault();
        const submit = form.querySelector('[type="submit"]');
        const status = form.querySelector('.stock-position-form-status');
        const editId = form.dataset.editId;
        submit.disabled = true;
        status.textContent = '正在保存…';
        try {
          const endpoint = `/api/positions/${manager.dataset.scope}/${manager.dataset.targetId}${editId ? `/${editId}` : ''}`;
          const response = await fetch(endpoint, {
            method: editId ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: form.elements.name.value,
              source: form.elements.source.value,
              holding: form.elements.holding.value,
              totalProfit: form.elements.totalProfit.value
            })
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || '保存失败');
          rememberPosition(manager);
          window.location.reload();
        } catch (error) {
          status.textContent = error.message || '保存失败';
          submit.disabled = false;
        }
      });

      manager.querySelectorAll('[data-position-delete]').forEach(button => {
        button.addEventListener('click', async () => {
          if (!window.confirm('确定删除这笔基金持仓吗？删除后总持仓和总收益会自动更新。')) return;
          button.disabled = true;
          try {
            const response = await fetch(`/api/positions/${manager.dataset.scope}/${manager.dataset.targetId}/${button.dataset.positionDelete}`, { method: 'DELETE' });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || '删除失败');
            rememberPosition(manager);
            window.location.reload();
          } catch (error) {
            window.alert(error.message || '删除失败');
            button.disabled = false;
          }
        });
      });
    });
    restorePosition(root);
  }

  window.PositionManager = { render, bind, pendingTarget };
  window.StockPositionManager = window.PositionManager;
})();
