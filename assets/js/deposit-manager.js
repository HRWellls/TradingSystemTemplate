(() => {
  const SCROLL_POSITION_KEY = 'wangchangying-deposit-scroll-position';

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[character]));
  }

  function privateHtml(value) {
    return window.AmountPrivacy ? window.AmountPrivacy.html(value) : escapeHtml(value);
  }

  function dateText(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function addMonths(value, months) {
    const [year, month, day] = String(value).split('-').map(Number);
    if (![year, month, day, months].every(Number.isFinite)) return '';
    const index = year * 12 + month - 1 + Number(months);
    const targetYear = Math.floor(index / 12);
    const targetMonth = index - targetYear * 12;
    const lastDay = new Date(targetYear, targetMonth + 1, 0).getDate();
    return dateText(new Date(targetYear, targetMonth, Math.min(day, lastDay)));
  }

  function money(value, currency) {
    if (!Number.isFinite(value)) return '—';
    return new Intl.NumberFormat('zh-CN', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(value);
  }

  function statusFor(deposit) {
    if (!deposit.startDate || !deposit.maturityDate) return { label: '日期待补', className: 'pending' };
    const today = dateText();
    if (deposit.maturityDate < today) return { label: '已到期', className: 'matured' };
    if (deposit.startDate > today) return { label: '尚未起息', className: 'pending' };
    return { label: '计息中', className: 'active' };
  }

  function rememberPosition(manager) {
    try {
      sessionStorage.setItem(SCROLL_POSITION_KEY, JSON.stringify({
        page: `${location.pathname}${location.search}`,
        scope: manager.dataset.scope,
        targetId: manager.dataset.targetId,
        viewportTop: manager.getBoundingClientRect().top,
        detailsExpanded: !manager.querySelector('.deposit-manager-body')?.hidden
      }));
    } catch (_) {}
  }

  function restorePosition(root) {
    let saved;
    try {
      saved = JSON.parse(sessionStorage.getItem(SCROLL_POSITION_KEY) || 'null');
      if (!saved || saved.page !== `${location.pathname}${location.search}`) return;
      sessionStorage.removeItem(SCROLL_POSITION_KEY);
    } catch (_) {
      return;
    }

    const manager = [...root.querySelectorAll('[data-deposit-manager]')].find(item =>
      item.dataset.scope === saved.scope && item.dataset.targetId === saved.targetId
    );
    if (!manager || !Number.isFinite(saved.viewportTop)) return;
    if (saved.detailsExpanded) {
      const body = manager.querySelector('.deposit-manager-body');
      const button = manager.querySelector('.deposit-detail-toggle');
      body.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      button.textContent = '收起';
    }
    const restore = () => window.scrollBy(0, manager.getBoundingClientRect().top - saved.viewportTop);
    requestAnimationFrame(() => requestAnimationFrame(restore));
    setTimeout(restore, 100);
    setTimeout(restore, 400);
  }

  function depositRow(deposit, currency) {
    const result = PortfolioSnapshot.calculateDeposit(deposit);
    const status = statusFor(deposit);
    const returnRate = Number.isFinite(result.principal) && result.principal > 0 && Number.isFinite(result.accruedProfit)
      ? result.accruedProfit / result.principal * 100
      : null;
    const dates = deposit.startDate && deposit.maturityDate
      ? `${escapeHtml(deposit.startDate)} → ${escapeHtml(deposit.maturityDate)}`
      : '原汇总迁移记录，日期待补；可删除后按实际存单重新录入';
    return `<div class="deposit-lot">
      <div class="deposit-lot-main">
        <div><strong>${privateHtml(money(result.principal, currency))}</strong><span class="deposit-status ${status.className}">${status.label}</span><span class="deposit-location"><i>来源</i>${escapeHtml(deposit.location || '待补')}</span></div>
        <small>${dates}</small>
      </div>
      <div class="deposit-lot-metrics">
        <div><span>约定年化</span><b>${Number(deposit.annualRate).toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}%</b></div>
        <div><span>当前持仓</span><b>${privateHtml(money(result.currentValue, currency))}</b></div>
        <div><span>截至今日收益</span><b>${privateHtml(money(result.accruedProfit, currency))}</b></div>
        <div><span>收益率</span><b>${returnRate === null ? '—' : `${returnRate > 0 ? '+' : ''}${returnRate.toFixed(2)}%`}</b></div>
        <div><span>预计到期金额</span><b>${privateHtml(money(result.maturityAmount, currency))}</b></div>
      </div>
      <div class="deposit-actions">
        <button class="deposit-edit" type="button" data-deposit-edit="${escapeHtml(deposit.id)}" data-principal="${result.principal}" data-annual-rate="${Number(deposit.annualRate)}" data-start-date="${escapeHtml(deposit.startDate || '')}" data-maturity-date="${escapeHtml(deposit.maturityDate || '')}" data-location="${escapeHtml(deposit.location || '')}">编辑</button>
        <button class="deposit-delete" type="button" data-deposit-delete="${escapeHtml(deposit.id)}" aria-label="删除该笔存款">删除</button>
      </div>
    </div>`;
  }

  function render(options) {
    const deposits = Array.isArray(options.record?.deposits) ? options.record.deposits : [];
    const orderedDeposits = [...deposits].sort((left, right) => {
      if (!left.maturityDate) return right.maturityDate ? 1 : 0;
      if (!right.maturityDate) return -1;
      return left.maturityDate.localeCompare(right.maturityDate);
    });
    const defaultRate = Number.isFinite(Number(options.defaultAnnualRate)) ? Number(options.defaultAnnualRate) : '';
    return `<section class="deposit-manager" data-deposit-manager data-scope="${escapeHtml(options.scope)}" data-target-id="${escapeHtml(options.targetId)}" data-term-months="${Number(options.termMonths)}">
      <div class="deposit-manager-head"><h3>存款明细</h3><div class="deposit-head-actions"><span>${deposits.length} 笔</span><button class="deposit-detail-toggle" type="button" aria-expanded="false">详情</button><button class="deposit-form-toggle" type="button" aria-expanded="false">新增存款</button></div></div>
      <div class="deposit-manager-body" hidden>
        <div class="deposit-lots">${orderedDeposits.length ? orderedDeposits.map(item => depositRow(item, options.currency)).join('') : '<p class="deposit-empty">暂无存款，点击“新增存款”录入第一笔。</p>'}</div>
        <form class="deposit-form" data-default-rate="${defaultRate}" hidden>
        <label><span>存入本金（${options.currency === 'USD' ? '美元' : '元'}）</span><input name="principal" type="number" min="0.01" step="0.01" inputmode="decimal" required></label>
        <label><span>约定年化（%）</span><input name="annualRate" type="number" min="0" step="0.001" value="${defaultRate}" inputmode="decimal" required></label>
        <label><span>起息日</span><input name="startDate" type="date" required></label>
        <label><span>到期日</span><input name="maturityDate" type="date" required></label>
        <label class="deposit-location-field"><span>持仓来源</span><input name="location" type="text" maxlength="80" required placeholder="例如：招商银行新加坡账户"></label>
        <button class="deposit-add" type="submit">增加一笔存款</button>
        <button class="deposit-cancel" type="button" hidden>取消编辑</button>
        <span class="deposit-form-status" role="status"></span>
        </form>
      </div>
    </section>`;
  }

  function bind(root = document) {
    root.querySelectorAll('[data-deposit-manager]').forEach(manager => {
      const form = manager.querySelector('.deposit-form');
      const startInput = form.elements.startDate;
      const maturityInput = form.elements.maturityDate;
      const termMonths = Number(manager.dataset.termMonths);
      const submitButton = form.querySelector('.deposit-add');
      const cancelButton = form.querySelector('.deposit-cancel');
      const toggleButton = manager.querySelector('.deposit-form-toggle');
      const detailButton = manager.querySelector('.deposit-detail-toggle');
      const body = manager.querySelector('.deposit-manager-body');
      const setDetails = expanded => {
        body.hidden = !expanded;
        detailButton.setAttribute('aria-expanded', String(expanded));
        detailButton.textContent = expanded ? '收起' : '详情';
      };
      const collapseForm = () => {
        form.hidden = true;
        toggleButton.setAttribute('aria-expanded', 'false');
        toggleButton.textContent = '新增存款';
      };
      const resetForm = () => {
        form.reset();
        form.dataset.editId = '';
        form.elements.annualRate.value = form.dataset.defaultRate;
        startInput.value = dateText();
        maturityInput.value = addMonths(startInput.value, termMonths);
        submitButton.textContent = '增加一笔存款';
        cancelButton.hidden = true;
        form.querySelector('.deposit-form-status').textContent = '';
      };
      resetForm();
      collapseForm();
      setDetails(false);
      detailButton.addEventListener('click', () => {
        const expanding = body.hidden;
        if (!expanding) collapseForm();
        setDetails(expanding);
      });
      toggleButton.addEventListener('click', () => {
        if (!form.hidden) {
          collapseForm();
          return;
        }
        resetForm();
        setDetails(true);
        form.hidden = false;
        toggleButton.setAttribute('aria-expanded', 'true');
        toggleButton.textContent = '收起录入';
        form.elements.principal.focus();
      });
      startInput.addEventListener('change', () => {
        maturityInput.value = addMonths(startInput.value, termMonths);
      });
      cancelButton.addEventListener('click', () => {
        resetForm();
        collapseForm();
      });

      manager.querySelectorAll('[data-deposit-edit]').forEach(button => {
        button.addEventListener('click', () => {
          form.dataset.editId = button.dataset.depositEdit;
          form.elements.principal.value = button.dataset.principal;
          form.elements.annualRate.value = button.dataset.annualRate;
          form.elements.location.value = button.dataset.location;
          startInput.value = button.dataset.startDate || dateText();
          maturityInput.value = button.dataset.maturityDate || addMonths(startInput.value, termMonths);
          submitButton.textContent = '保存修改';
          cancelButton.hidden = false;
          form.querySelector('.deposit-form-status').textContent = '';
          setDetails(true);
          form.hidden = false;
          toggleButton.setAttribute('aria-expanded', 'true');
          toggleButton.textContent = '收起编辑';
          form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      });

      form.addEventListener('submit', async event => {
        event.preventDefault();
        const button = submitButton;
        const status = form.querySelector('.deposit-form-status');
        button.disabled = true;
        status.textContent = '正在保存…';
        const payload = Object.fromEntries(new FormData(form).entries());
        const editId = form.dataset.editId;
        try {
          const endpoint = `/api/deposits/${manager.dataset.scope}/${manager.dataset.targetId}${editId ? `/${editId}` : ''}`;
          const response = await fetch(endpoint, {
            method: editId ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || '保存失败');
          rememberPosition(manager);
          window.location.reload();
        } catch (error) {
          status.textContent = error.message || '保存失败';
          button.disabled = false;
        }
      });

      manager.querySelectorAll('[data-deposit-delete]').forEach(button => {
        button.addEventListener('click', async () => {
          if (!window.confirm('确定删除这笔存款吗？此操作会写入持仓快照。')) return;
          button.disabled = true;
          try {
            const response = await fetch(`/api/deposits/${manager.dataset.scope}/${manager.dataset.targetId}/${button.dataset.depositDelete}`, { method: 'DELETE' });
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

  window.DepositManager = { render, bind, addMonths };
})();
