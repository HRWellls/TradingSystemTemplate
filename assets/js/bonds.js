    let bondConfig = null;
    let bondCategories = [];
    let BOND_TOTAL = 0;
    let portfolioSnapshot = null;
    const { escapeHtml, formatPercent, friendlyHistoryError } = TradingUI;
    const historyRanges = TradingUI.historyRanges.filter(([key]) => key !== '10y');


    const historyState = new Map();
    const expandedFunds = new Set();

    function renderBondGrid() {
      const grid = document.querySelector('#bondGrid');
      grid.innerHTML = bondCategories.map((category, categoryIndex) => {
        const hasHoldings = category.funds.some(fund => portfolioSnapshot?.bonds?.[fund.id]?.holding > 0);
        if (category.ratio === 0 && !hasHoldings) return '';
        const fundRows = category.funds.map(fund => {
          const fundId = `fund-${fund.id}`;
          const isExpanded = expandedFunds.has(fundId);
          return `
            <div class="bond-fund-row">
              <span>
                <span class="bond-fund-name">${escapeHtml(fund.name)}</span>
                <span class="bond-fund-code">${fund.code}</span>
              </span>
              <span class="bond-fund-amount">${AmountPrivacy.html((BOND_TOTAL * fund.ratio / 100).toLocaleString('zh-CN'))} 元</span>
              <span class="bond-fund-ratio">${fund.ratio}%</span>
              <button class="bond-fund-view-button" type="button" data-fund-toggle="${fundId}" aria-controls="${fundId}" aria-expanded="${isExpanded}">${isExpanded ? '收起' : '详情'}</button>
            </div>
            ${PortfolioSnapshot.metrics(portfolioSnapshot?.bonds?.[fund.id], { unit: 'W', asOf: portfolioSnapshot?.asOf, label: `${fund.name}持仓快照`, detailHtml: PositionManager.render({ scope: 'bonds', targetId: fund.id, record: portfolioSnapshot?.bonds?.[fund.id], currency: 'CNY', outerExpanded: isExpanded }) })}
            <div class="bond-fund-details" id="${fundId}" ${isExpanded ? '' : 'hidden'}>
              <section class="history-panel" id="history-${fund.id}" aria-label="${escapeHtml(fund.name)}历史净值">
                <div class="history-loading">等待加载历史净值...</div>
              </section>
            </div>
          `;
        }).join('');

        return `
          <div class="bond-card" data-bond-card="${categoryIndex}">
            <div class="bond-card-header">
              <span class="bond-card-title">${escapeHtml(category.title)}</span>
              <span class="bond-card-ratio">${category.ratio}%</span>
            </div>
            <div class="bond-card-meta">
              <div class="bond-card-meta-row"><span>配置金额</span><b>${AmountPrivacy.html((BOND_TOTAL * category.ratio / 100).toLocaleString('zh-CN'))} 元</b></div>
              <div class="bond-card-meta-row"><span>期限范围</span><b>${category.duration}</b></div>
              <div class="bond-card-meta-row"><span>风险标签</span><b>${escapeHtml(category.riskType)} · 定期复核</b></div>
              ${fundRows}
            </div>
          </div>
        `;
      }).join('');

      document.querySelectorAll('[data-fund-toggle]').forEach(button => {
        button.addEventListener('click', () => {
          const fundId = button.dataset.fundToggle;
          const details = document.querySelector(`#${fundId}`);
          const code = fundId.replace('fund-', '');
          const positionManager = document.querySelector(`[data-stock-position-manager][data-scope="bonds"][data-target-id="${code}"]`);
          const isExpanded = !details.hidden;

          if (isExpanded) {
            details.hidden = true;
            expandedFunds.delete(fundId);
            button.textContent = '详情';
            button.setAttribute('aria-expanded', 'false');
            if (positionManager) positionManager.hidden = true;
          } else {
            details.hidden = false;
            expandedFunds.add(fundId);
            button.textContent = '收起';
            button.setAttribute('aria-expanded', 'true');
            if (positionManager) positionManager.hidden = false;
            if (!historyState.has(code)) {
              loadHistory(code);
            }
          }
        });
      });
      PositionManager.bind(grid);
    }

    async function loadHistory(code, forceRefresh = false) {
      const panel = document.querySelector(`#history-${code}`);
      const previous = historyState.get(code);
      historyState.set(code, { ...previous, status: 'loading', range: previous?.range || '1y' });
      panel.innerHTML = `<div class="history-loading">正在获取历史净值...</div>`;

      try {
        const fund = bondCategories.flatMap(category => category.funds).find(item => item.id === code);
        const response = await fetch(`/api/funds/${fund.code}/history${forceRefresh ? '?refresh=1' : ''}`);
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.detail || payload.error || '数据服务暂时不可用');
        historyState.set(code, { status: 'ready', range: previous?.range || '1y', data: payload });
        renderHistory(code);
      } catch (error) {
        const message = friendlyHistoryError(error.message);
        historyState.set(code, { status: 'error', range: previous?.range || '1y', error: message });
        panel.innerHTML = `<div class="history-error"><span>${escapeHtml(message)}</span><button class="retry-button" type="button" data-history-retry="${code}">重新加载</button></div>`;
        panel.querySelector('[data-history-retry]').addEventListener('click', () => loadHistory(code, true));
      }
    }

    function renderHistory(code) {
      const entry = historyState.get(code);
      const panel = document.querySelector(`#history-${code}`);
      const availableRanges = getAvailableHistoryRanges(entry.data.points);
      if (!availableRanges.some(([value]) => value === entry.range)) entry.range = 'all';
      const points = filterHistoryPoints(entry.data.points, entry.range);

      if (points.length < 2) {
        panel.innerHTML = `<div class="history-error">该时间范围内没有足够的净值数据</div>`;
        return;
      }

      const firstValue = chartValue(points[0]);
      const latest = points[points.length - 1];
      const latestValue = chartValue(latest);
      const returnRate = (latestValue / firstValue - 1) * 100;
      const values = points.map(chartValue);
      const lowIndex = values.indexOf(Math.min(...values));
      const highIndex = values.indexOf(Math.max(...values));
      const drawdown = calculateMaxDrawdown(points);
      const returnClass = returnRate > 0 ? 'positive' : returnRate < 0 ? 'negative' : '';
      const ranges = availableRanges.map(([value, label]) =>
        `<button type="button" class="range-button ${entry.range === value ? 'active' : ''}" data-history-range="${value}" aria-pressed="${entry.range === value}">${label}</button>`
      ).join('');

      panel.innerHTML = `
        <div class="history-head">
          <div class="history-title-row">
            <h3 class="history-title">历史净值走势</h3>
            <div class="range-control" aria-label="走势图时间范围">${ranges}</div>
          </div>
        </div>
        <div class="history-body">
          ${buildChart(code, points)}
          <div class="history-stats">
            <div class="history-stat"><span>区间收益</span><strong class="${returnClass}">${formatPercent(returnRate)}</strong></div>
            <div class="history-stat"><span>最大回撤</span><strong class="negative">${formatPercent(drawdown.rate)}</strong></div>
            <div class="history-stat"><span>最大回撤修复时间</span><strong>${drawdown.recovery}</strong></div>
            <div class="history-stat"><span>区间最高点日期</span><strong>${points[highIndex].date}</strong></div>
            <div class="history-stat"><span>区间最低点日期</span><strong>${points[lowIndex].date}</strong></div>
          </div>
        </div>
        <div class="history-source">净值日期 ${latest.date} · 数据来源 ${escapeHtml(entry.data.source)}${entry.data.warning ? ' · 当前使用缓存' : ''}</div>
      `;

      panel.querySelectorAll('[data-history-range]').forEach(button => {
        button.addEventListener('click', () => {
          entry.range = button.dataset.historyRange;
          renderHistory(code);
        });
      });
      bindChartPointer(code, points);
    }

    function buildChart(code, points) {
      const width = 720;
      const height = 360;
      const left = 52;
      const right = 706;
      const top = 16;
      const bottom = 330;
      const base = chartValue(points[0]);
      const returns = points.map(point => (chartValue(point) / base - 1) * 100);
      let minimum = Math.min(...returns);
      let maximum = Math.max(...returns);
      const padding = Math.max((maximum - minimum) * .08, .25);
      minimum -= padding;
      maximum += padding;
      const x = index => left + index / Math.max(points.length - 1, 1) * (right - left);
      const y = value => top + (maximum - value) / (maximum - minimum) * (bottom - top);
      const chartPoints = downsample(returns, 600);
      const line = chartPoints.map(item => `${x(item.index).toFixed(2)},${y(item.value).toFixed(2)}`).join(' ');
      const drawdown = calculateMaxDrawdown(points);
      const drawdownValues = returns.slice(drawdown.peakIndex, drawdown.troughIndex + 1);
      const drawdownLine = drawdown.rate < 0
        ? downsample(drawdownValues, 240).map(item => `${x(item.index + drawdown.peakIndex).toFixed(2)},${y(item.value).toFixed(2)}`).join(' ')
        : '';
      const highestIndex = returns.indexOf(Math.max(...returns));
      const lowestIndex = returns.indexOf(Math.min(...returns));
      const extremeMarker = (index, label, className) => {
        const markerX = x(index);
        const markerY = y(returns[index]);
        const labelY = className === 'max' ? markerY - 9 : markerY + 17;
        const anchor = markerX < left + 28 ? 'start' : markerX > right - 28 ? 'end' : 'middle';
        return `<circle class="chart-extreme-point ${className}" cx="${markerX}" cy="${markerY}" r="4"></circle><text class="chart-extreme-label ${className}" x="${markerX}" y="${labelY}" text-anchor="${anchor}">${label}</text>`;
      };
      const area = `${left},${bottom} ${line} ${right},${bottom}`;
      const grid = [0, 1, 2, 3].map(index => {
        const value = maximum - index / 3 * (maximum - minimum);
        const vertical = y(value);
        return `<line class="chart-grid" x1="${left}" y1="${vertical}" x2="${right}" y2="${vertical}"></line><text class="chart-axis-label" x="${left - 7}" y="${vertical + 3}" text-anchor="end">${formatPercent(value)}</text>`;
      }).join('');

      return `<div class="nav-chart-wrap" data-chart-wrap="${code}">
        <svg class="nav-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="基金历史累计净值走势图">
          ${grid}
          <polygon class="chart-area" points="${area}"></polygon>
          <polyline class="chart-line" points="${line}"></polyline>
          ${drawdownLine ? `<polyline class="chart-drawdown" points="${drawdownLine}"></polyline>` : ''}
          ${extremeMarker(highestIndex, 'MAX', 'max')}
          ${extremeMarker(lowestIndex, 'MIN', 'min')}
          <text class="chart-axis-label" x="${left}" y="350">${points[0].date}</text>
          <text class="chart-axis-label" x="${right}" y="350" text-anchor="end">${points[points.length - 1].date}</text>
          <line class="chart-cursor" data-chart-cursor x1="${left}" y1="${top}" x2="${left}" y2="${bottom}" hidden></line>
          <circle class="chart-point" data-chart-point cx="${left}" cy="${y(returns[0])}" r="4" hidden></circle>
          <rect class="chart-hit" data-chart-hit x="${left}" y="${top}" width="${right - left}" height="${bottom - top}"></rect>
        </svg>
        <div class="chart-tooltip" data-chart-tooltip hidden></div>
      </div>`;
    }

    function bindChartPointer(code, points) {
      const wrap = document.querySelector(`[data-chart-wrap="${code}"]`);
      if (!wrap) return;
      const svg = wrap.querySelector('svg');
      const hit = wrap.querySelector('[data-chart-hit]');
      const cursor = wrap.querySelector('[data-chart-cursor]');
      const marker = wrap.querySelector('[data-chart-point]');
      const tooltip = wrap.querySelector('[data-chart-tooltip]');
      const left = 52;
      const right = 706;
      const top = 16;
      const bottom = 330;
      const base = chartValue(points[0]);
      const returns = points.map(point => (chartValue(point) / base - 1) * 100);
      const rawMinimum = Math.min(...returns);
      const rawMaximum = Math.max(...returns);
      const padding = Math.max((rawMaximum - rawMinimum) * .08, .25);
      const minimum = rawMinimum - padding;
      const maximum = rawMaximum + padding;

      function move(event) {
        const rect = svg.getBoundingClientRect();
        const viewX = (event.clientX - rect.left) / rect.width * 720;
        const ratio = Math.max(0, Math.min(1, (viewX - left) / (right - left)));
        const index = Math.round(ratio * (points.length - 1));
        const x = left + index / (points.length - 1) * (right - left);
        const y = top + (maximum - returns[index]) / (maximum - minimum) * (bottom - top);
        cursor.setAttribute('x1', x);
        cursor.setAttribute('x2', x);
        cursor.hidden = false;
        marker.setAttribute('cx', x);
        marker.setAttribute('cy', y);
        marker.hidden = false;
        tooltip.innerHTML = `${points[index].date}<br>单位净值 ${points[index].nav.toFixed(4)}<br>区间 ${formatPercent(returns[index])}`;
        tooltip.style.left = `${x / 720 * 100}%`;
        tooltip.style.top = `${y / 360 * 100}%`;
        tooltip.hidden = false;
      }

      function leave() {
        cursor.hidden = true;
        marker.hidden = true;
        tooltip.hidden = true;
      }

      hit.addEventListener('pointermove', move);
      hit.addEventListener('pointerleave', leave);
    }

    function filterHistoryPoints(points, range) {
      if (range === 'all' || !points.length) return points;
      const rangeConfig = historyRanges.find(([value]) => value === range);
      if (!rangeConfig || rangeConfig[2] === null) return points;
      const cutoff = subtractCalendarMonths(points[points.length - 1].date, rangeConfig[2]);
      return points.filter(point => point.date >= cutoff);
    }

    function getAvailableHistoryRanges(points) {
      if (!points.length) return historyRanges.filter(([value]) => value === 'all');
      const firstDate = points[0].date;
      const lastDate = points[points.length - 1].date;
      return historyRanges.filter(([, , months]) => months === null || firstDate <= subtractCalendarMonths(lastDate, months));
    }

    function subtractCalendarMonths(dateText, months) {
      const [year, month, day] = dateText.split('-').map(Number);
      const targetMonthIndex = year * 12 + month - 1 - months;
      const targetYear = Math.floor(targetMonthIndex / 12);
      const targetMonth = targetMonthIndex - targetYear * 12;
      const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
      return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
    }

    function chartValue(point) {
      return Number.isFinite(point.accumulatedNav) ? point.accumulatedNav : point.nav;
    }

    function calculateMaxDrawdown(points) {
      const values = points.map(chartValue);
      let peakIndex = 0;
      let drawdownPeakIndex = 0;
      let troughIndex = 0;
      let maximumDrawdown = 0;

      values.forEach((value, index) => {
        if (value > values[peakIndex]) peakIndex = index;
        const rate = (value / values[peakIndex] - 1) * 100;
        if (rate < maximumDrawdown) {
          maximumDrawdown = rate;
          drawdownPeakIndex = peakIndex;
          troughIndex = index;
        }
      });

      if (maximumDrawdown === 0) return { rate: 0, recovery: '0 天', peakIndex: 0, troughIndex: 0 };
      const recoveryIndex = values.findIndex((value, index) => index > troughIndex && value >= values[drawdownPeakIndex]);
      if (recoveryIndex === -1) return { rate: maximumDrawdown, recovery: '修复中', peakIndex: drawdownPeakIndex, troughIndex };
      const troughDate = new Date(`${points[troughIndex].date}T00:00:00`);
      const recoveryDate = new Date(`${points[recoveryIndex].date}T00:00:00`);
      const recoveryDays = Math.round((recoveryDate - troughDate) / 86400000);
      return { rate: maximumDrawdown, recovery: `${recoveryDays} 天`, peakIndex: drawdownPeakIndex, troughIndex };
    }

    function downsample(values, limit) {
      if (values.length <= limit) return values.map((value, index) => ({ value, index }));
      const result = [];
      for (let outputIndex = 0; outputIndex < limit; outputIndex += 1) {
        const index = Math.round(outputIndex / (limit - 1) * (values.length - 1));
        result.push({ value: values[index], index });
      }
      return result;
    }

    function temperatureColor(score) {
      if (!Number.isFinite(score)) return '#7f8984';
      if (score < 40) return '#698078';
      if (score < 60) return '#4f8a78';
      if (score < 75) return '#4a9fd8';
      if (score < 80) return '#327fae';
      if (score < 90) return '#1d5c7a';
      return '#123c53';
    }

    function temperaturePercent(value, digits = 2) {
      return Number.isFinite(value) ? `${value.toFixed(digits)}%` : '—';
    }

    function temperatureNumber(value, digits = 1) {
      return Number.isFinite(value) ? value.toFixed(digits) : '—';
    }

    function temperatureAmount(value) {
      const formatted = PortfolioSnapshot.formatAmount(value, 'W');
      return AmountPrivacy.html(formatted);
    }

    function fundTemperatureBadge(fund, category) {
      if (fund.status !== 'ready') return { text: fund.message || '数据不足', className: 'risk' };
      if (fund.stale) return { text: '净值过期', className: 'risk' };
      if (fund.anomalous) return { text: '异常待复核', className: 'risk' };
      if (!Number.isFinite(fund.remaining)) return { text: '仓位待录入', className: 'risk' };
      if (fund.remaining <= 0) return { text: '已满配', className: '' };
      if (category.degraded) return { text: '降级观察', className: '' };
      if (fund.eligible) return { text: `${category.tier}档 · ${category.tranchePortion}%`, className: 'ready' };
      if (fund.confirmed) return { text: '基金已确认', className: '' };
      return { text: '等待基金回撤', className: '' };
    }

    function categoryTemperatureSignal(category) {
      if (category.remaining <= 0) return '已满配，不参与总分';
      if (category.degraded) return '市场数据降级，仅供观察';
      if (category.riskReviewRequired) return '异常波动，暂停并人工复核';
      if (category.actionable) return `${category.tier}档补仓条件已满足`;
      if (category.tier) return `类别达到 ${category.tier} 档，等待具体基金确认`;
      return '尚未达到第一档补仓条件';
    }

    function renderBondTemperature(data) {
      const container = document.querySelector('#bondTemperature');
      const score = data.score;
      const color = temperatureColor(score);
      const marketTemperature = Number.isFinite(score) ? Math.max(0, Math.min(100, 100 - score)) : null;
      const marketTemperatureText = marketTemperature === null
        ? '数据不足'
        : `${temperatureNumber(marketTemperature)}，${data.label || '数据不足'}，机会值 ${temperatureNumber(score)}`;
      const categories = [...(data.categories || [])].sort((left, right) => (right.score ?? -1) - (left.score ?? -1));
      const notices = [
        data.degraded ? '部分市场基准不可用，相关类别正在使用基金净值代理；降级类别不会触发补仓提示。' : '',
        data.usingCache ? (data.warning || '当前使用上次成功缓存。') : '',
        data.actionable ? '至少一个类别及具体基金已同时通过分位门槛；下单前仍需核对公告、额度和资金用途。' : '当前没有标的同时满足全部补仓门槛。'
      ].filter(Boolean);
      const categoryCards = categories.map((category, categoryIndex) => {
        const categoryColor = temperatureColor(category.score);
        const segmentText = category.segments?.length
          ? category.segments.map(item => item.period).join('、')
          : '基金净值代理';
        const fundRows = (category.funds || []).map(fund => {
          const badge = fundTemperatureBadge(fund, category);
          const fundMetric = fund.status === 'ready'
            ? `250日回撤 ${temperaturePercent(fund.drawdown)} · 历史分位 ${temperatureNumber(fund.drawdownPercentile)}%`
            : escapeHtml(fund.message || '数据不足');
          const remaining = Number.isFinite(fund.remaining) ? `缺口 ${temperatureAmount(fund.remaining)}` : '缺口待录入';
          return `<div class="temperature-fund">
            <div class="temperature-fund-name"><b>${escapeHtml(fund.name)}</b><span>${fund.code} · ${fundMetric}</span></div>
            <span class="temperature-fund-gap">${remaining}</span>
            <span class="temperature-badge ${badge.className}">${escapeHtml(badge.text)}</span>
          </div>`;
        }).join('');
        const warning = category.riskReviewRequired
          ? '<div class="temperature-message warning">检测到基金单日异常波动，请先复核公告与估值。</div>'
          : category.degraded
            ? `<div class="temperature-message warning">${escapeHtml(category.errors?.join('；') || '市场基准加载失败')}</div>`
            : '';
        const detailsId = `temperatureDetails${categoryIndex}`;
        return `<article class="temperature-card" style="--temperature-color:${categoryColor};--temperature-width:${Math.max(0, Math.min(category.score || 0, 100))}%">
          <div class="temperature-card-summary">
            <div class="temperature-card-top">
              <div><div class="temperature-card-name">${escapeHtml(category.title)}</div><div class="temperature-card-meta">${escapeHtml(category.duration)} · ${escapeHtml(category.riskType)}</div></div>
              <div class="temperature-card-score">${temperatureNumber(category.score)} <small>/ 100</small></div>
            </div>
            <div class="temperature-track" aria-hidden="true"><span></span></div>
            <div class="temperature-card-line"><span>${escapeHtml(category.label)} · ${escapeHtml(categoryTemperatureSignal(category))}</span><button class="temperature-toggle" type="button" aria-expanded="false" aria-controls="${detailsId}">展开详情</button></div>
          </div>
          <div class="temperature-details" id="${detailsId}" hidden>
            <div class="temperature-facts">
              <div class="temperature-fact"><span>250日回撤</span><strong>${temperaturePercent(category.drawdown)}</strong></div>
              <div class="temperature-fact"><span>回撤分位 D</span><strong>${temperatureNumber(category.drawdownPercentile)}%</strong></div>
              <div class="temperature-fact"><span>到期收益率</span><strong>${temperaturePercent(category.yield, 3)}</strong></div>
              <div class="temperature-fact"><span>收益率分位 Y</span><strong>${temperatureNumber(category.yieldPercentile)}%</strong></div>
            </div>
            <div class="temperature-benchmark">基准：${escapeHtml(category.benchmark)} · ${escapeHtml(segmentText)} · 数据截至 ${escapeHtml(category.asOf || '—')} · 待补 ${temperatureAmount(category.remaining)}</div>
            ${warning}${fundRows}
          </div>
        </article>`;
      }).join('');

      container.innerHTML = `<div class="temperature-overview" style="--temperature-color:${color}">
        <div class="temperature-score-box">
          <div class="temperature-score-caption">剩余仓位加权机会值</div>
          <div class="temperature-score">${temperatureNumber(score)} <small>/ 100</small></div>
          <div class="temperature-state">${escapeHtml(data.label || '数据不足')}</div>
          <div class="temperature-formula">${escapeHtml(data.formula || '75% × 回撤分位 + 25% × 到期收益率分位')}</div>
        </div>
        <div class="temperature-overview-facts">
          <div class="temperature-overview-fact"><span>债券总可用额度</span><strong>${temperatureAmount(data.available)}</strong></div>
          <div class="temperature-overview-fact"><span>市场数据截至</span><strong>${escapeHtml(data.asOf || '—')}</strong></div>
          ${notices.map((message, index) => `<div class="temperature-message ${index < notices.length - 1 ? 'warning' : ''}">${escapeHtml(message)}</div>`).join('')}
          <div class="market-thermometer" style="--market-temperature-position:${marketTemperature ?? 50}%" role="meter" aria-label="债券市场温度" aria-valuemin="0" aria-valuemax="100"${marketTemperature === null ? '' : ` aria-valuenow="${marketTemperature.toFixed(1)}"`} aria-valuetext="${escapeHtml(marketTemperatureText)}">
            <div class="market-thermometer-head">
              <span class="market-thermometer-title">债券市场温度</span>
              <span class="market-thermometer-reading"><strong>${temperatureNumber(marketTemperature)}</strong> / 100 · ${escapeHtml(data.label || '数据不足')} · 机会值 ${temperatureNumber(score)}</span>
            </div>
            <div class="market-thermometer-track" aria-hidden="true"><span class="market-thermometer-marker"></span></div>
            <div class="market-thermometer-scale"><span>冷 · 机会值高，适合关注</span><span>热 · 机会值低，不宜补仓</span></div>
          </div>
        </div>
      </div>
      <div class="temperature-grid">${categoryCards}</div>
      <div class="temperature-source">${escapeHtml(data.source || '中债指数')} · 持仓快照 ${escapeHtml(data.snapshotAsOf || '尚未录入')} · 机会值不是上涨概率</div>`;

      container.querySelectorAll('.temperature-toggle').forEach(button => {
        button.addEventListener('click', () => {
          const details = document.getElementById(button.getAttribute('aria-controls'));
          if (!details) return;
          const expanded = button.getAttribute('aria-expanded') === 'true';
          button.setAttribute('aria-expanded', String(!expanded));
          button.textContent = expanded ? '展开详情' : '收起';
          details.hidden = expanded;
        });
      });
    }

    async function loadBondTemperature(forceRefresh = false) {
      const container = document.querySelector('#bondTemperature');
      const button = document.querySelector('#temperatureRefresh');
      button.disabled = true;
      button.textContent = forceRefresh ? '正在刷新市场数据…' : '正在读取…';
      if (!container.querySelector('.temperature-overview')) {
        container.innerHTML = '<div class="temperature-loading">首次获取市场指数可能需要约一分钟，后续将直接读取本地缓存…</div>';
      }
      try {
        const response = await fetch(`/api/markets/bonds/temperature${forceRefresh ? '?refresh=1' : ''}`, { cache: 'no-store' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.detail || data.error || '债市温度计加载失败');
        renderBondTemperature(data);
      } catch (error) {
        container.innerHTML = `<div class="temperature-error">${escapeHtml(friendlyHistoryError(error.message))}。可以稍后点击“刷新市场数据”重试。</div>`;
      } finally {
        button.disabled = false;
        button.textContent = '刷新市场数据';
      }
    }

    async function loadCacheStatus() {
      const output = document.querySelector('#cacheStatus');
      try {
        const response = await fetch('/api/funds/cache-status?scope=bonds', { cache: 'no-store' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '缓存状态读取失败');
        output.innerHTML = `本地历史缓存 <strong>${data.cached}/${data.total}</strong> 支（覆盖率 <strong>${data.coverage}%</strong>），其中 ${data.fresh} 支仍在 ${data.ttlHours} 小时有效期内`;
      } catch (error) {
        output.textContent = `${error.message}。请确认本地服务已启动。`;
      }
    }

    async function warmupAllFunds() {
      const button = document.querySelector('#warmupButton');
      const output = document.querySelector('#cacheStatus');
      button.disabled = true;
      button.textContent = '正在预热，请稍候…';
      output.textContent = '正在并发更新全部债券基金历史净值；上游数据源较慢时可能需要几分钟。';
      try {
        const response = await fetch('/api/funds/warmup?scope=bonds', { method: 'POST' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.detail || data.error || '预热失败');
        const failedCodes = (data.results || []).filter(item => !item.ok).map(item => item.code);
        output.innerHTML = `预热完成：更新成功 ${data.updated} 支，更新失败 ${data.failed} 支；当前缓存 <strong>${data.cached}/${data.total}</strong> 支（${data.coverage}%）${failedCodes.length ? `；失败代码 ${failedCodes.join('、')}` : ''}`;
      } catch (error) {
        output.textContent = `${friendlyHistoryError(error.message)} 已成功写入的缓存会继续保留。`;
      } finally {
        button.disabled = false;
        button.textContent = `重新预热全部 ${bondCategories.flatMap(category => category.funds).length} 支基金`;
      }
    }

    function renderAllocationDonut() {
      const container = document.querySelector('#allocationDonut');
      if (!container) return;

      const bonds = bondCategories
        .map((category, index) => ({ name: category.title, ratio: category.ratio, color: category.color, index }))
        .filter(bond => bond.ratio > 0);

      const center = 190;
      const radius = 95;
      const labelRadius = 150;
      const circumference = 2 * Math.PI * radius;
      let offset = 0;

      const segments = bonds.map(({ name, ratio, color, index }) => {
        const normalized = ratio / 100;
        const length = normalized * circumference;
        const startAngle = -90 + offset / circumference * 360;
        const midAngle = startAngle + normalized * 180;
        const radians = midAngle * Math.PI / 180;

        const lineStartRadius = radius + 5;
        const lineEndRadius = labelRadius - 12;
        const lineStartX = center + Math.cos(radians) * lineStartRadius;
        const lineStartY = center + Math.sin(radians) * lineStartRadius;
        const lineEndX = center + Math.cos(radians) * lineEndRadius;
        const lineEndY = center + Math.sin(radians) * lineEndRadius;
        const labelX = center + Math.cos(radians) * labelRadius;
        const labelY = center + Math.sin(radians) * labelRadius;
        const anchor = Math.cos(radians) >= 0 ? 'start' : 'end';

        const segment = `<circle class="allocation-segment" cx="${center}" cy="${center}" r="${radius}" stroke="${color}" stroke-dasharray="${length.toFixed(3)} ${(circumference - length).toFixed(3)}" stroke-dashoffset="${(-offset).toFixed(3)}" data-bond-link="${index}"><title>${escapeHtml(name)} ${ratio}%</title></circle>`;

        const label = `<line class="allocation-label-line" x1="${lineStartX.toFixed(1)}" y1="${lineStartY.toFixed(1)}" x2="${lineEndX.toFixed(1)}" y2="${lineEndY.toFixed(1)}" data-bond-link="${index}"></line><text class="allocation-label" x="${labelX.toFixed(1)}" y="${(labelY - 1).toFixed(1)}" text-anchor="${anchor}" data-bond-link="${index}">${escapeHtml(name)}</text><text class="allocation-label-value" x="${labelX.toFixed(1)}" y="${(labelY + 11).toFixed(1)}" text-anchor="${anchor}" data-bond-link="${index}">${ratio}%</text>`;

        offset += length;
        return segment + label;
      }).join('');

      container.innerHTML = `<svg class="allocation-chart" viewBox="0 0 380 380" role="img" aria-label="债券各类别配置占比环形图"><circle class="allocation-track" cx="190" cy="190" r="95"></circle>${segments}</svg>`;

      container.querySelectorAll('[data-bond-link]').forEach(element => {
        element.addEventListener('click', () => {
          const card = document.querySelector(`[data-bond-card="${element.dataset.bondLink}"]`);
          if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      });
    }

    async function initialize() {
      try {
        const [response, snapshot] = await Promise.all([
          fetch('/api/config', { cache: 'no-store' }),
          PortfolioSnapshot.load()
        ]);
        if (!response.ok) throw new Error('统一配置加载失败');
        const config = await response.json();
        bondConfig = config.bonds;
        portfolioSnapshot = snapshot;
        document.querySelector('#bondCapacity').innerHTML = PortfolioSnapshot.capacity(config, snapshot, {
          id: 'bondCapacityTitle',
          title: '债券仓位满度',
          ids: ['bonds'],
          linked: false
        });
        bondCategories = bondConfig.categories;
        const restoredPositionTarget = PositionManager.pendingTarget('bonds');
        if (restoredPositionTarget) expandedFunds.add(`fund-${restoredPositionTarget}`);
        BOND_TOTAL = bondConfig.total;
        const rateRatio = bondCategories.filter(item => item.riskType === '利率债').reduce((sum, item) => sum + item.ratio, 0);
        const creditRatio = bondCategories.filter(item => item.riskType === '信用债').reduce((sum, item) => sum + item.ratio, 0);
        const money = value => `${AmountPrivacy.html(value.toLocaleString('zh-CN'))} <small>元</small>`;
        document.querySelector('#bondTotal').innerHTML = money(BOND_TOTAL);
        document.querySelector('#rateBondTotal').innerHTML = money(BOND_TOTAL * rateRatio / 100);
        document.querySelector('#creditBondTotal').innerHTML = money(BOND_TOTAL * creditRatio / 100);
        document.querySelector('#bondStrategy').textContent = bondConfig.strategyText;
        document.querySelector('#bondReviewNote').textContent = bondConfig.reviewNote;
        document.querySelector('#bondAllocationMix').textContent = `利率债 ${rateRatio}% · 信用债 ${creditRatio}%`;
        document.querySelector('#categorySummary').innerHTML = `<div class="category-card"><div class="category-label">利率债配置</div><div class="category-value" style="color:#2878a5">${rateRatio}%</div></div><div class="category-card"><div class="category-label">信用债配置</div><div class="category-value" style="color:#d4a135">${creditRatio}%</div></div>`;
        document.querySelector('#warmupButton').textContent = `一键预热全部 ${bondCategories.flatMap(category => category.funds).length} 支基金`;
        document.querySelector('#warmupButton').addEventListener('click', warmupAllFunds);
        document.querySelector('#temperatureRefresh').addEventListener('click', () => loadBondTemperature(true));
        renderAllocationDonut();
        renderBondGrid();
        if (restoredPositionTarget && document.querySelector(`#history-${restoredPositionTarget}`)) loadHistory(restoredPositionTarget);
        loadCacheStatus();
        loadBondTemperature();
      } catch (error) {
        document.querySelector('#bondGrid').innerHTML = `<div class="history-error">${escapeHtml(error.message)}。请通过本地服务访问并检查 config.json。</div>`;
      }
    }

    initialize();
