(() => {
  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[character]));
  }

  function money(value) {
    return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 0 });
  }

  function scoreClass(score) {
    if (!Number.isFinite(score)) return '';
    if (score >= 75) return 'is-cheap';
    if (score >= 40) return 'is-neutral';
    return 'is-expensive';
  }

  function multiple(value) {
    if (!Number.isFinite(value)) return '—';
    return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(2).replace(/0$/, '')}×`;
  }

  function renderTemperature(data) {
    const target = document.querySelector('#goldTemperature');
    const warning = data.warning ? `<p class="temperature-warning">${escapeHtml(data.warning)}</p>` : '';
    const indicators = (data.indicators || []).map(item => {
      const value = item.value === null || item.value === undefined
        ? '见观测说明'
        : `${Number(item.value).toLocaleString('zh-CN', { maximumFractionDigits: 3 })}${escapeHtml(item.unit || '')}`;
      const context = Number.isFinite(item.deviation)
        ? ` · 趋势偏离 ${item.deviation > 0 ? '+' : ''}${item.deviation.toFixed(1)}%${Number.isFinite(item.drawdown) ? ` · 高点回撤 ${item.drawdown.toFixed(1)}%` : ''}`
        : Number.isFinite(item.change)
          ? ` · 期间变化 ${item.change > 0 ? '+' : ''}${item.change.toFixed(2)}${item.id === 'realYield' ? '个百分点' : '%'}`
          : '';
      const result = item.scored
        ? `<strong class="${scoreClass(item.score)}">${Number(item.score).toFixed(1)}</strong>`
        : `<strong class="indicator-status">${escapeHtml(item.status || '观察项')}</strong>`;
      const weight = item.scored ? `计分权重 ${escapeHtml(item.weight)}%` : '宏观观察 · 不计分';
      return `<article class="indicator-card">
        <div class="indicator-head"><span>${escapeHtml(item.name)}</span>${result}</div>
        <div class="indicator-value">${value}${context}</div>
        <p>${escapeHtml(item.note)}</p>
        <footer><span>${weight}</span><time>${escapeHtml(item.asOf)}</time></footer>
      </article>`;
    }).join('');
    const action = data.multiple > 0
      ? `${multiple(data.multiple)} 定投 · ${money(data.dailyAmount)}元/日`
      : '今日不定投';
    target.innerHTML = `<div class="temperature-summary">
      <div class="score-ring ${scoreClass(data.score)}"><strong>${Number(data.score).toFixed(1)}</strong><span>/ 100</span></div>
      <div class="temperature-action"><span>今日状态：${escapeHtml(data.label)}</span><strong>${action}</strong><p>50分及以下不定投；超过50分后，每提高10分增加1倍，每倍20元/日。</p></div>
      <div class="temperature-meta"><span>数据截至</span><strong>${escapeHtml(data.asOf)}</strong><small>${data.cacheStatus === 'stale' ? '使用缓存' : '已完成计算'}</small></div>
    </div>${warning}<div class="indicator-grid">${indicators}</div>
    <p class="temperature-footnote">最终分数由实际金价25%、黄金/GDP趋势30%、实际利率15%、美元15%和央行购金15%构成；ETF需求不参与。倍率只控制每日新增投入，不触发卖出。</p>`;
  }

  async function loadTemperature(force = false) {
    const target = document.querySelector('#goldTemperature');
    const button = document.querySelector('#refreshGoldTemperature');
    button.disabled = true;
    if (force) target.innerHTML = '<p class="loading">正在刷新宏观与黄金数据…</p>';
    try {
      const response = await fetch(`/api/markets/gold/temperature${force ? '?refresh=1' : ''}`, { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || data.error || '黄金温度计加载失败');
      renderTemperature(data);
    } catch (error) {
      target.innerHTML = `<p class="temperature-error">${escapeHtml(error.message)}。温度计暂不可用，不据此提高定投倍数。</p>`;
    } finally {
      button.disabled = false;
    }
  }

  async function render() {
    const target = document.querySelector('#goldFund');
    try {
      const [response, snapshot] = await Promise.all([
        fetch('/api/config', { cache: 'no-store' }),
        PortfolioSnapshot.load()
      ]);
      if (!response.ok) throw new Error('统一配置加载失败');
      const config = await response.json();
      document.querySelector('#goldCapacity').innerHTML = PortfolioSnapshot.capacity(config, snapshot, {
        id: 'goldCapacityTitle',
        title: '黄金仓位满度',
        ids: ['gold'],
        linked: false
      });

      target.innerHTML = config.gold.items.map(item => {
        const record = snapshot.gold?.[item.id];
        const budget = config.gold.total * item.weight / 100;
        return `<article class="fund-card">
        <div class="fund-card-head">
          <div><div class="fund-name-row"><h3>${escapeHtml(item.name)}</h3><span>${escapeHtml(item.code)}</span></div><p>组内目标 ${item.weight}%${item.enabled === false ? " · 已停用" : ""}</p></div>
          <div class="target-amount"><span>目标额度</span><strong>${money(budget)} 元</strong></div>
        </div>
        ${PortfolioSnapshot.metrics(record, {
          unit: 'K',
          currency: item.currency,
          asOf: snapshot.asOf,
          label: `${item.name}持仓快照`,
          detailHtml: PositionManager.render({ scope: 'gold', targetId: item.id, record, currency: item.currency })
        })}
      </article>`;
      }).join('');
      PositionManager.bind(target);
      window.ScrollRestoration.restoreAfterRender();
    } catch (error) {
      target.innerHTML = `<p class="loading">${escapeHtml(error.message)}。请通过本地服务访问并检查配置。</p>`;
    }
  }

  render();
  document.querySelector('#refreshGoldTemperature').addEventListener('click', () => loadTemperature(true));
  loadTemperature();
})();
