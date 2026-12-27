    let assets = [];
    let regions = [];
    let stockFundConfig = null;
    let portfolioSnapshot = null;
    const { escapeHtml, formatPercent, friendlyHistoryError, historyRanges } = TradingUI;

    const ASSET_DETAILS_STORAGE_KEY = 'wangchangying-asset-details-v1';
    const app = document.querySelector('#app');
    const toast = document.querySelector('#toast');
    const historyState = new Map();
    const benchmarkState = new Map();
    const listedHistoryState = new Map();
    const historyRefreshPolls = new Map();
    const holdingsState = new Map();
    const backtestState = new Map();
    let toastTimer;
    const REQUEST_TIMEOUT_MS = 30000;
    const HISTORY_REFRESH_POLL_MS = 5000;
    const HISTORY_REFRESH_MAX_POLLS = 120;

    const state = {};
    const drawdownState = {};
    const automaticSignals = new Map();

    async function fetchWithTimeout(resource, options = {}) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        return await fetch(resource, { ...options, signal: controller.signal });
      } catch (error) {
        if (error.name === 'AbortError') throw new Error('数据请求超过 30 秒，请稍后重试');
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    }

    function loadAssetDetailsState() {
      try {
        const saved = JSON.parse(localStorage.getItem(ASSET_DETAILS_STORAGE_KEY));
        if (saved && typeof saved === 'object') return saved;
      } catch (_) {}
      return {};
    }

    function bindAllocationLinks(container) {
      container.querySelectorAll('[data-asset-link]').forEach(element => {
        element.addEventListener('click', () => {
          const assetId = element.getAttribute('data-asset-link');
          const card = document.querySelector(`[data-asset-card="${assetId}"]`);
          if (card) {
            card.scrollIntoView({ behavior: 'smooth', block: 'start' });
            setTimeout(() => {
              const expandButton = card.querySelector('[data-asset-expand]');
              if (expandButton && !expandButton.hidden) setAssetDetails(assetId, true);
            }, 600);
          }
        });
      });
    }

    function renderDonut(containerId, entries, options) {
      const container = document.querySelector(`#${containerId}`);
      if (!container) return;
      const colors = ['#24966b', '#3fae7b', '#6cbe78', '#e6ad3f', '#f08b5f', '#db6c78', '#7d91d7', '#ac82d1', '#4eabc0', '#94b84d'];
      const allocationBase = entries.reduce((sum, entry) => sum + Math.max(0, entry.value), 0);
      if (!(allocationBase > 0)) {
        container.innerHTML = `<div class="allocation-empty">${escapeHtml(options.emptyText)}</div>`;
        return;
      }
      const centerX = 215;
      const centerY = 190;
      const radius = 95;
      const circumference = 2 * Math.PI * radius;
      let offset = 0;
      const slices = entries.map((entry, index) => {
        const normalized = Math.max(0, entry.value) / allocationBase;
        const startAngle = -90 + offset / circumference * 360;
        const midAngle = startAngle + normalized * 180;
        const radians = midAngle * Math.PI / 180;
        const length = normalized * circumference;
        offset += length;
        return {
          ...entry,
          index,
          normalized,
          length,
          offset: offset - length,
          radians,
          side: Math.cos(radians) >= 0 ? 'right' : 'left',
          labelY: centerY + Math.sin(radians) * 145
        };
      }).filter(slice => slice.normalized > 0);

      ['left', 'right'].forEach(side => {
        const sideSlices = slices.filter(slice => slice.side === side).sort((a, b) => a.labelY - b.labelY);
        const minY = 34;
        const maxY = 346;
        const gap = 27;
        sideSlices.forEach((slice, index) => {
          slice.labelY = Math.max(slice.labelY, index ? sideSlices[index - 1].labelY + gap : minY);
        });
        for (let index = sideSlices.length - 1; index >= 0; index -= 1) {
          const ceiling = index === sideSlices.length - 1 ? maxY : sideSlices[index + 1].labelY - gap;
          sideSlices[index].labelY = Math.min(sideSlices[index].labelY, ceiling);
        }
      });

      const segments = slices.map(slice => {
        const { asset } = slice;
        const lineStartX = centerX + Math.cos(slice.radians) * (radius + 5);
        const lineStartY = centerY + Math.sin(slice.radians) * (radius + 5);
        const right = slice.side === 'right';
        const elbowX = right ? 330 : 100;
        const labelX = right ? 338 : 92;
        const anchor = right ? 'start' : 'end';
        const segment = `<circle class="allocation-segment" cx="${centerX}" cy="${centerY}" r="${radius}" stroke="${colors[slice.index % colors.length]}" stroke-dasharray="${slice.length.toFixed(3)} ${(circumference - slice.length).toFixed(3)}" stroke-dashoffset="${(-slice.offset).toFixed(3)}" data-asset-link="${asset.id}" style="cursor:pointer;"><title>${escapeHtml(asset.name)} ${escapeHtml(slice.displayValue)}</title></circle>`;
        return `${segment}<polyline class="allocation-label-line" fill="none" points="${lineStartX.toFixed(1)},${lineStartY.toFixed(1)} ${elbowX},${slice.labelY.toFixed(1)} ${right ? labelX - 4 : labelX + 4},${slice.labelY.toFixed(1)}" data-asset-link="${asset.id}" style="cursor:pointer;"></polyline><text class="allocation-label" x="${labelX}" y="${(slice.labelY - 2).toFixed(1)}" text-anchor="${anchor}" data-asset-link="${asset.id}" style="cursor:pointer;">${escapeHtml(asset.shortName)}</text><text class="allocation-label-value" x="${labelX}" y="${(slice.labelY + 10).toFixed(1)}" text-anchor="${anchor}" data-asset-link="${asset.id}" style="cursor:pointer;">${escapeHtml(slice.displayValue)}</text>`;
      }).join('');
      container.innerHTML = `<svg class="allocation-chart" viewBox="0 0 430 380" role="img" aria-label="${escapeHtml(options.ariaLabel)}"><circle class="allocation-track" cx="${centerX}" cy="${centerY}" r="${radius}"></circle>${segments}<text class="allocation-center-title" x="${centerX}" y="187" text-anchor="middle">${escapeHtml(options.centerTitle)}</text><text class="allocation-center-note" x="${centerX}" y="203" text-anchor="middle">${escapeHtml(options.centerNote)}</text></svg>`;
      bindAllocationLinks(container);
    }

    function renderAllocationDonuts() {
      renderDonut('allocationDonut', assets.map(asset => ({
        asset,
        value: asset.weight,
        displayValue: `${asset.weight}%`
      })), {
        ariaLabel: '各基金标的目标配置占比环形图',
        centerTitle: '目标配置',
        centerNote: '100%',
        emptyText: '暂无目标配置'
      });

      const exchangeRate = Number(portfolioSnapshot?.exchangeRates?.USD_CNY);
      const holdings = assets.map(asset => {
        const holding = portfolioSnapshot?.stocks?.funds?.[asset.id]?.holding;
        const currency = portfolioSnapshot?.stocks?.funds?.[asset.id]?.currency || asset.currency;
        const multiplier = currency === 'USD' && holding !== 0 ? exchangeRate : 1;
        const complete = Number.isFinite(holding) && Number.isFinite(multiplier) && multiplier > 0;
        return { asset, value: complete ? Math.max(0, holding * multiplier) : NaN };
      });
      const complete = holdings.every(entry => Number.isFinite(entry.value));
      const total = complete ? holdings.reduce((sum, entry) => sum + entry.value, 0) : 0;
      const currentEntries = holdings.map(entry => ({
        ...entry,
        displayValue: total > 0 ? `${(entry.value / total * 100).toFixed(1)}%` : '—'
      }));
      const date = portfolioSnapshot?.asOf || '尚未录入';
      document.querySelector('#currentAllocationDate').textContent = date;
      renderDonut('currentAllocationDonut', complete ? currentEntries : [], {
        ariaLabel: '各基金标的当前持仓占比环形图',
        centerTitle: '当前持仓',
        centerNote: date,
        emptyText: complete ? '当前股票持仓为空' : '持仓快照未完整，无法计算占比'
      });
    }

    const assetDetailsState = loadAssetDetailsState();
    function render() {
      renderAllocationDonuts();
      app.innerHTML = regions.map(region => {
        const list = assets.filter(asset => asset.region === region);
        const weight = list.reduce((sum, asset) => sum + asset.weight, 0);
        return `<section class="region">
          <div class="region-head"><h2>${escapeHtml(region)}</h2><span class="region-total">配置占比 ${weight}%</span></div>
          <div class="asset-list">${list.map(assetCard).join('')}</div>
        </section>`;
      }).join('');

      document.querySelectorAll('[data-backtest-run]').forEach(button => {
        button.addEventListener('click', event => {
          event.stopPropagation();
          setAssetDetails(button.dataset.backtestRun, true);
          toggleBacktestMenu(button.dataset.backtestRun);
        });
      });
      document.querySelectorAll('[data-asset-expand]').forEach(button => {
        button.addEventListener('click', () => setAssetDetails(button.dataset.assetExpand, true));
      });
      document.querySelectorAll('[data-asset-collapse]').forEach(button => {
        button.addEventListener('click', () => setAssetDetails(button.dataset.assetCollapse, false));
      });
      document.addEventListener('click', closeBacktestMenus);
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeBacktestMenus();
      });
      PositionManager.bind(app);
      updateSummary();
      loadAllHistories();
      loadAllHoldings();
      loadListedEtfs();
    }

    function assetCard(asset) {
      if (asset.instrumentType === 'listedEtf') return listedEtfCard(asset);
      const detailsExpanded = assetDetailsState[asset.id];
      const signalName = escapeHtml(asset.drawdownBenchmark?.name || '基金累计净值');
      const startsAfterDrawdown = Number.isFinite(asset.startDrawdown);
      const ladderValues = startsAfterDrawdown
        ? [0, ...Array.from({ length: asset.maxMultiple }, (_, index) => index + 1)]
        : Array.from({ length: asset.maxMultiple }, (_, index) => index + 1);
      const choices = ladderValues.map(value => {
        const condition = startsAfterDrawdown
          ? value === 0 ? `回撤低于 ${asset.startDrawdown}%` : `回撤 ${asset.startDrawdown + asset.step * (value - 1)}%`
          : value === 1 ? '未达首档回撤' : `回撤 ${asset.step * (value - 1)}%`;
        const action = value === 0 ? '停止定投' : `${value} 倍定投`;
        return `<div class="ladder-step" data-auto-ladder="${asset.id}" data-auto-multiple="${value}"><div class="ladder-row"><span class="ladder-dot"></span><span>${condition}</span><strong>${action}</strong></div></div>`;
      }).join('');
      const strategyMeta = startsAfterDrawdown
        ? `${signalName}回撤 <b>${asset.startDrawdown}%</b> 启动，之后每回撤 <b>${asset.step}%</b> 加一倍`
        : `${signalName}每回撤 <b>${asset.step}%</b> 加一倍`;
      const topup = asset.topups
        ? `<div class="topup-list">${asset.topups.map(([drawdown, amount]) => `<div class="topup-row"><span>回撤 ${drawdown}%</span><b>补仓 ${AmountPrivacy.html(formatTopupPlanAmount(asset, amount))}</b></div>`).join('')}</div>`
        : `<div class="no-topup">暂不考虑额外补仓</div>`;
      return `<article class="asset ${detailsExpanded ? '' : 'is-collapsed'}" data-asset-card="${asset.id}">
        <div class="asset-header">
          <div>
            <div class="asset-heading"><span class="asset-name">${escapeHtml(asset.name)}</span><span class="weight">${asset.weight}%</span><span class="asset-title-actions"><button class="asset-backtest-run" type="button" data-backtest-run="${asset.id}" aria-haspopup="menu" aria-expanded="false" aria-controls="backtest-menu-${asset.id}" disabled>回测</button><span class="asset-current-drawdown" data-current-drawdown="${asset.id}"><span>距${signalName}历史高点回撤</span><strong>计算中…</strong></span><span class="asset-data-status refreshing" data-history-status="${asset.id}">读取中</span><div class="backtest-period-menu" id="backtest-menu-${asset.id}" role="menu" aria-label="选择回测时间段" hidden></div></span></div>
            <div class="asset-meta"><span>基础 <b>${AmountPrivacy.html(asset.daily)}</b></span><span>年定投 <b>${AmountPrivacy.html(asset.annual.toLocaleString('zh-CN'))} 元</b></span><span>${strategyMeta}</span></div>
          </div>
          <div class="asset-header-side">
            <div class="current-multiple"><span>当前定投倍率</span><strong data-current-multiple="${asset.id}">${formatMultiple(asset)}</strong></div>
            <div class="current-daily ${asset.topups ? 'has-topup' : ''}"><span>${asset.topups ? '当前执行建议' : '策略当前每日定投'}</span><strong data-current-action="${asset.id}">${AmountPrivacy.html(formatCurrentAction(asset))}</strong></div>
            <div class="asset-view-actions">
              <button class="asset-view-button" type="button" data-asset-expand="${asset.id}" aria-controls="asset-details-${asset.id}" aria-expanded="false" ${detailsExpanded ? 'hidden' : ''}>详情</button>
              <button class="asset-view-button" type="button" data-asset-collapse="${asset.id}" aria-controls="asset-details-${asset.id}" aria-expanded="true" ${detailsExpanded ? '' : 'hidden'}>收起</button>
            </div>
          </div>
        </div>
        ${PortfolioSnapshot.metrics(portfolioSnapshot?.stocks?.funds?.[asset.id], { unit: 'K', currency: asset.currency, asOf: portfolioSnapshot?.asOf, label: `${escapeHtml(asset.name)}持仓快照`, detailHtml: PositionManager.render({ scope: 'stocks', targetId: asset.id, record: portfolioSnapshot?.stocks?.funds?.[asset.id], currency: asset.currency, outerExpanded: Boolean(detailsExpanded) }) })}
        <div class="asset-details" id="asset-details-${asset.id}" ${detailsExpanded ? '' : 'hidden'}>
          <div class="strategy-grid">
            <div class="execution-plan">
              <div><div class="strategy-label">自动回撤定投阶梯 <span class="strategy-current" data-strategy-current="${asset.id}">等待${asset.drawdownBenchmark ? '指数' : '净值'}…</span></div><div class="ladder" role="list" aria-label="${escapeHtml(asset.name)}自动定投倍数">${choices}</div></div>
              <div><div class="strategy-label">额外补仓计划</div>${topup}</div>
            </div>
            <div><section class="holdings-panel" id="holdings-${asset.id}" aria-label="${escapeHtml(asset.name)}最新公开持仓"><div class="holdings-loading">等待加载最新公开持仓...</div></section></div>
          </div>
          <section class="history-panel" id="history-${asset.id}" aria-label="${escapeHtml(asset.name)}历史净值"><div class="history-loading">等待加载历史净值...</div></section>
          <section class="backtest-panel" id="backtest-${asset.id}" aria-label="${escapeHtml(asset.name)}阶梯定投回测"></section>
        </div>
      </article>`;
    }

    function listedEtfCard(asset) {
      const detailsExpanded = assetDetailsState[asset.id];
      const plan = asset.topups.map(([drawdown, amount]) => `<div class="topup-row" data-listed-tier="${drawdown}"><span>回撤 ${drawdown}%</span><b>${AmountPrivacy.html(Number(amount).toLocaleString('zh-CN'))} 美元</b></div>`).join('');
      const record = portfolioSnapshot?.stocks?.funds?.[asset.id];
      return `<article class="asset listed-etf ${detailsExpanded ? '' : 'is-collapsed'}" data-asset-card="${asset.id}">
        <div class="asset-header"><div><div class="asset-heading"><span class="asset-name">${escapeHtml(asset.name)}</span><span class="weight">${asset.weight}%</span><span class="asset-data-status refreshing" data-listed-status="${asset.id}">读取行情</span></div>
        <div class="asset-meta"><span>代码 <b>${asset.symbol}</b></span><span>币种 <b>美元</b></span><span><b>仅回撤加仓</b>，不执行每日或阶梯定投</span></div></div>
        <div class="asset-header-side"><div class="current-multiple"><span>距历史高点回撤</span><strong data-listed-drawdown="${asset.id}">—</strong></div><div class="current-daily has-topup"><span>当前加仓建议</span><strong data-listed-action="${asset.id}">计算中…</strong></div><div class="asset-view-actions"><button class="asset-view-button" type="button" data-asset-expand="${asset.id}" aria-controls="asset-details-${asset.id}" aria-expanded="false" ${detailsExpanded ? 'hidden' : ''}>详情</button><button class="asset-view-button" type="button" data-asset-collapse="${asset.id}" aria-controls="asset-details-${asset.id}" aria-expanded="true" ${detailsExpanded ? '' : 'hidden'}>收起</button></div></div></div>
        ${PortfolioSnapshot.metrics(record, { unit: 'K', currency: 'USD', asOf: portfolioSnapshot?.asOf, label: `${escapeHtml(asset.name)}持仓快照`, detailHtml: PositionManager.render({ scope: 'stocks', targetId: asset.id, record, currency: 'USD', outerExpanded: Boolean(detailsExpanded) }) })}
        <div class="asset-details" id="asset-details-${asset.id}" ${detailsExpanded ? '' : 'hidden'}>
          <div class="strategy-grid"><div><div class="strategy-label">美元回撤加仓档位</div><div class="topup-list">${plan}</div></div><section class="listed-quote" data-listed-quote="${asset.id}"><div class="history-loading">正在加载调整收盘价…</div></section></div>
          <section class="history-panel listed-history-panel" data-listed-history="${asset.id}" aria-label="${escapeHtml(asset.symbol)} 历史复权 K 线"><div class="history-loading">正在加载历史 K 线…</div></section>
        </div>
      </article>`;
    }

    async function loadListedEtfs(forceRefresh = false) {
      await Promise.all(assets.filter(asset => asset.instrumentType === 'listedEtf').map(async asset => {
        const quotePanel = document.querySelector(`[data-listed-quote="${asset.id}"]`);
        try {
          const response = await fetch(`/api/securities/${asset.market.toLowerCase()}/${asset.symbol}/status?scope=stocks&component=${asset.id}${forceRefresh ? '&refresh=1' : ''}`, { cache: 'no-store' });
          const payload = await response.json();
          if (!response.ok) throw new Error(payload.detail || payload.error || '行情不可用');
          const signal = payload.signal || { amount: 0, status: 'waiting' };
          document.querySelector(`[data-listed-drawdown="${asset.id}"]`).textContent = `${Number(payload.drawdown).toFixed(2)}%`;
          AmountPrivacy.setText(document.querySelector(`[data-listed-action="${asset.id}"]`), asset.enabled === false ? "已停用" : `${Number(signal.amount).toLocaleString('zh-CN')} 美元`);
          const status = document.querySelector(`[data-listed-status="${asset.id}"]`);
          status.className = `asset-data-status ${payload.stale ? 'stale' : 'fresh'}`;
          status.textContent = payload.stale ? '缓存行情' : '数据已更新';
          document.querySelectorAll(`[data-asset-card="${asset.id}"] [data-listed-tier]`).forEach(row => row.classList.toggle('is-active', Number(row.dataset.listedTier) === signal.threshold));
          quotePanel.innerHTML = `<h3 class="holdings-title">${escapeHtml(asset.shortName)}行情</h3><div class="listed-quote-grid"><span>最新价 <b>${AmountPrivacy.html(`$${Number(payload.latestPrice).toFixed(2)}`)}</b></span><span>历史峰值 <b>${AmountPrivacy.html(`$${Number(payload.peak).toFixed(2)}`)}</b></span><span>峰值日期 <b>${payload.peakDate}</b></span><span>行情日期 <b>${payload.asOf}</b></span></div><div class="holdings-source">${escapeHtml(payload.source)}${payload.stale ? ' · 当前使用陈旧缓存' : ''}</div>`;
          listedHistoryState.set(asset.id, { range: listedHistoryState.get(asset.id)?.range || '1y', data: payload });
          renderListedHistory(asset);
        } catch (error) {
          document.querySelector(`[data-listed-status="${asset.id}"]`).className = 'asset-data-status stale';
          document.querySelector(`[data-listed-status="${asset.id}"]`).textContent = '行情不可用';
          quotePanel.innerHTML = `<div class="history-error">${escapeHtml(error.message)}<button class="retry-button" type="button" data-listed-retry>重新加载</button></div>`;
          quotePanel.querySelector('[data-listed-retry]').addEventListener('click', () => loadListedEtfs(true));
          const historyPanel = document.querySelector(`[data-listed-history="${asset.id}"]`);
          if (historyPanel) historyPanel.innerHTML = `<div class="history-error">历史 K 线暂不可用</div>`;
        }
      }));
    }

    function renderListedHistory(asset) {
      const entry = listedHistoryState.get(asset.id);
      const panel = document.querySelector(`[data-listed-history="${asset.id}"]`);
      if (!entry || !panel) return;
      const history = (entry.data.history || []).filter(point => point.date && Number.isFinite(Number(point.close))).map(point => ({
        date: point.date,
        open: Number(point.open),
        high: Number(point.high),
        low: Number(point.low),
        close: Number(point.close)
      }));
      const availableRanges = getAvailableHistoryRanges(history);
      if (!availableRanges.some(([value]) => value === entry.range)) entry.range = 'all';
      const points = filterHistoryPoints(history, entry.range);
      if (points.length < 2) {
        panel.innerHTML = '<div class="history-error">该时间范围内没有足够的价格数据</div>';
        return;
      }
      const first = points[0].close;
      const latest = points[points.length - 1];
      const returnRate = (latest.close / first - 1) * 100;
      const pricePoints = points.map(point => ({ date: point.date, nav: point.close }));
      const drawdown = calculateMaxDrawdown(pricePoints);
      const highs = points.map(point => Number.isFinite(point.high) ? point.high : point.close);
      const lows = points.map(point => Number.isFinite(point.low) ? point.low : point.close);
      const ranges = availableRanges.map(([value, label]) => `<button type="button" class="range-button ${entry.range === value ? 'active' : ''}" data-listed-history-range="${value}" aria-pressed="${entry.range === value}">${label}</button>`).join('');
      const hasOhlc = points.every(point => [point.open, point.high, point.low].every(Number.isFinite));
      panel.innerHTML = `<div class="history-head"><div class="history-title-row"><h3 class="history-title">历史复权${hasOhlc ? ' K 线' : '价格走势'}</h3><div class="range-control" aria-label="K 线时间范围">${ranges}</div></div><div class="history-code">${escapeHtml(asset.symbol)} · 美元</div></div>
        <div class="history-body">${buildListedChart(asset.id, points, hasOhlc)}<div class="history-stats">
          <div class="history-stat"><span>区间涨跌</span><strong class="${returnRate > 0 ? 'positive' : returnRate < 0 ? 'negative' : ''}">${formatPercent(returnRate)}</strong></div>
          <div class="history-stat"><span>区间最大回撤</span><strong class="negative">${formatPercent(drawdown.rate)}</strong></div>
          <div class="history-stat"><span>区间最高价</span><strong>${AmountPrivacy.html(`$${Math.max(...highs).toFixed(2)}`)}</strong></div>
          <div class="history-stat"><span>区间最低价</span><strong>${AmountPrivacy.html(`$${Math.min(...lows).toFixed(2)}`)}</strong></div>
          <div class="history-stat"><span>最新收盘价</span><strong>${AmountPrivacy.html(`$${latest.close.toFixed(2)}`)}</strong></div>
        </div></div><div class="history-source">${points[0].date} 至 ${latest.date} · ${hasOhlc ? '复权开高低收' : '缓存仅含调整收盘价，刷新行情后恢复 K 线'} · 数据来源 ${escapeHtml(entry.data.source)}${entry.data.stale ? ' · 陈旧缓存' : ''}</div>`;
      panel.querySelectorAll('[data-listed-history-range]').forEach(button => button.addEventListener('click', () => {
        entry.range = button.dataset.listedHistoryRange;
        renderListedHistory(asset);
      }));
      bindListedChartPointer(asset.id);
    }

    function aggregateCandles(points, limit = 150) {
      if (points.length <= limit) return points;
      const size = Math.ceil(points.length / limit);
      const candles = [];
      for (let index = 0; index < points.length; index += size) {
        const group = points.slice(index, index + size);
        candles.push({
          date: group[group.length - 1].date,
          open: group[0].open,
          high: Math.max(...group.map(point => point.high)),
          low: Math.min(...group.map(point => point.low)),
          close: group[group.length - 1].close
        });
      }
      return candles;
    }

    function buildListedChart(assetId, points, hasOhlc) {
      const width = 720, height = 250, left = 52, right = 706, top = 16, bottom = 216;
      const source = hasOhlc ? aggregateCandles(points) : points;
      const values = source.flatMap(point => hasOhlc ? [point.high, point.low] : [point.close]);
      let minimum = Math.min(...values), maximum = Math.max(...values);
      const padding = Math.max((maximum - minimum) * .08, maximum * .005, .05);
      minimum -= padding; maximum += padding;
      const x = index => left + (index + .5) / source.length * (right - left);
      const y = value => top + (maximum - value) / (maximum - minimum) * (bottom - top);
      const grid = [0, 1, 2, 3].map(index => {
        const value = maximum - index / 3 * (maximum - minimum);
        const vertical = y(value);
        return `<line class="chart-grid" x1="${left}" y1="${vertical}" x2="${right}" y2="${vertical}"></line><text class="chart-axis-label" x="${left - 7}" y="${vertical + 3}" text-anchor="end">$${value.toFixed(2)}</text>`;
      }).join('');
      let plot;
      if (hasOhlc) {
        const candleWidth = Math.max(1.5, Math.min(5, (right - left) / source.length * .66));
        plot = source.map((point, index) => {
          const center = x(index), openY = y(point.open), closeY = y(point.close);
          const rising = point.close >= point.open;
          return `<g class="k-candle ${rising ? 'rising' : 'falling'}"><line x1="${center}" y1="${y(point.high)}" x2="${center}" y2="${y(point.low)}"></line><rect x="${center - candleWidth / 2}" y="${Math.min(openY, closeY)}" width="${candleWidth}" height="${Math.max(1, Math.abs(closeY - openY))}"></rect></g>`;
        }).join('');
      } else {
        const line = downsample(source.map(point => point.close), 600).map(item => `${x(item.index)},${y(item.value)}`).join(' ');
        plot = `<polyline class="chart-line" points="${line}"></polyline>`;
      }
      listedHistoryState.get(assetId).chart = { source, minimum, maximum, left, right, top, bottom };
      return `<div class="nav-chart-wrap" data-listed-chart-wrap="${assetId}"><svg class="nav-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${hasOhlc ? '历史复权 K 线图' : '历史调整收盘价走势图'}">${grid}${plot}<text class="chart-axis-label" x="${left}" y="239">${points[0].date}</text><text class="chart-axis-label" x="${right}" y="239" text-anchor="end">${points[points.length - 1].date}</text><line class="chart-cursor" data-listed-chart-cursor x1="${left}" y1="${top}" x2="${left}" y2="${bottom}" hidden></line><rect class="chart-hit" data-listed-chart-hit x="${left}" y="${top}" width="${right - left}" height="${bottom - top}"></rect></svg><div class="chart-tooltip" data-listed-chart-tooltip hidden></div></div>`;
    }

    function bindListedChartPointer(assetId) {
      const wrap = document.querySelector(`[data-listed-chart-wrap="${assetId}"]`);
      const chart = listedHistoryState.get(assetId)?.chart;
      if (!wrap || !chart) return;
      const svg = wrap.querySelector('svg');
      const cursor = wrap.querySelector('[data-listed-chart-cursor]');
      const tooltip = wrap.querySelector('[data-listed-chart-tooltip]');
      const hit = wrap.querySelector('[data-listed-chart-hit]');
      hit.addEventListener('pointermove', event => {
        const rect = svg.getBoundingClientRect();
        const viewX = (event.clientX - rect.left) / rect.width * 720;
        const ratio = Math.max(0, Math.min(.999999, (viewX - chart.left) / (chart.right - chart.left)));
        const index = Math.floor(ratio * chart.source.length);
        const point = chart.source[index];
        const x = chart.left + (index + .5) / chart.source.length * (chart.right - chart.left);
        cursor.setAttribute('x1', x); cursor.setAttribute('x2', x); cursor.hidden = false;
        const hasOhlc = [point.open, point.high, point.low].every(Number.isFinite);
        tooltip.innerHTML = hasOhlc ? `${point.date}<br>开 $${point.open.toFixed(2)} · 高 $${point.high.toFixed(2)}<br>低 $${point.low.toFixed(2)} · 收 $${point.close.toFixed(2)}` : `${point.date}<br>调整收盘价 $${point.close.toFixed(2)}`;
        tooltip.style.left = `${x / 720 * 100}%`;
        tooltip.style.top = `${(chart.top + 8) / 250 * 100}%`;
        tooltip.hidden = false;
      });
      hit.addEventListener('pointerleave', () => { cursor.hidden = true; tooltip.hidden = true; });
    }

    function setAssetDetails(assetId, expanded) {
      const card = document.querySelector(`[data-asset-card="${assetId}"]`);
      const details = document.querySelector(`#asset-details-${assetId}`);
      if (!card || !details) return;
      details.hidden = !expanded;
      card.classList.toggle('is-collapsed', !expanded);
      const expandButton = card.querySelector('[data-asset-expand]');
      const collapseButton = card.querySelector('[data-asset-collapse]');
      const positionManager = card.querySelector('[data-stock-position-manager]');
      const moveFocus = document.activeElement === expandButton || document.activeElement === collapseButton;
      expandButton.hidden = expanded;
      collapseButton.hidden = !expanded;
      if (positionManager) positionManager.hidden = !expanded;
      expandButton.setAttribute('aria-expanded', String(expanded));
      collapseButton.setAttribute('aria-expanded', String(expanded));
      if (!expanded) closeBacktestMenus();
      assetDetailsState[assetId] = expanded;
      localStorage.setItem(ASSET_DETAILS_STORAGE_KEY, JSON.stringify(assetDetailsState));
      if (moveFocus) (expanded ? collapseButton : expandButton).focus();
    }

    async function loadAllHistories() {
      const mutualFunds = assets.filter(asset => asset.instrumentType !== 'listedEtf');
      let nextIndex = 0;
      async function worker() {
        while (nextIndex < mutualFunds.length) {
          const asset = mutualFunds[nextIndex];
          nextIndex += 1;
          await loadHistory(asset);
        }
      }
      await Promise.all([worker(), worker(), worker()]);
    }

    async function loadAllHoldings() {
      const mutualFunds = assets.filter(asset => asset.instrumentType !== 'listedEtf');
      let nextIndex = 0;
      async function worker() {
        while (nextIndex < mutualFunds.length) {
          const asset = mutualFunds[nextIndex];
          nextIndex += 1;
          await loadHoldings(asset);
        }
      }
      await Promise.all([worker(), worker(), worker()]);
    }

    async function loadHoldings(asset, forceRefresh = false) {
      const panel = document.querySelector(`#holdings-${asset.id}`);
      holdingsState.set(asset.id, { status: 'loading' });
      panel.innerHTML = `<div class="holdings-loading">正在获取最新公开持仓...</div>`;
      try {
        const response = await fetch(`/api/funds/${asset.code}/holdings${forceRefresh ? '?refresh=1' : ''}`);
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.detail || payload.error || '持仓数据服务暂时不可用');
        holdingsState.set(asset.id, { status: 'ready', data: payload });
        renderHoldings(asset);
      } catch (error) {
        const message = friendlyHoldingsError(error.message);
        holdingsState.set(asset.id, { status: 'error', error: message });
        panel.innerHTML = `<div class="holdings-error"><span>${escapeHtml(message)}</span><button class="retry-button" type="button" data-holdings-retry="${asset.id}">重新加载</button></div>`;
        panel.querySelector('[data-holdings-retry]').addEventListener('click', () => loadHoldings(asset, true));
      }
    }

    function renderHoldings(asset) {
      const entry = holdingsState.get(asset.id);
      const panel = document.querySelector(`#holdings-${asset.id}`);
      const rows = entry.data.rows || [];
      if (!rows.length) {
        panel.innerHTML = `<div class="holdings-error">该基金暂无可展示的公开持仓</div>`;
        return;
      }
      const total = rows.reduce((sum, row) => sum + row.ratio, 0);
      const maximum = Math.max(...rows.map(row => row.ratio));
      const isUnderlyingEtf = entry.data.holdingType === 'underlying-etf';
      const isFof = entry.data.holdingType === 'fof';
      const title = isUnderlyingEtf ? '底层 ETF 持仓' : isFof ? 'FOF 直接基金持仓' : '最新公开持仓';
      const period = isUnderlyingEtf
        ? `${entry.data.underlyingFundName} · ${entry.data.reportPeriod}`
        : entry.data.reportPeriod;
      const body = rows.map((row, index) => `<tr>
        <td>${index + 1}</td>
        <td class="holding-code">${escapeHtml(isFof ? row.category.replace(/^基金持仓 · /, '') : row.code || '—')}</td>
        <td class="holding-name">${escapeHtml(row.name)}</td>
        <td><div class="holding-ratio"><span class="holding-ratio-bar"><span class="holding-ratio-fill" style="display:block;width:${row.ratio / maximum * 100}%"></span></span><b>${row.ratio.toFixed(2)}%</b></div></td>
      </tr>`).join('');
      panel.innerHTML = `<div class="holdings-head">
          <div><h3 class="holdings-title">${title}</h3><div class="holdings-period">${escapeHtml(period)}</div></div>
          <div class="holdings-total"><span>所列持仓合计</span>${total.toFixed(2)}%</div>
        </div>
        <table class="holdings-table">
          <thead><tr><th>序号</th><th>${isFof ? '类型' : '代码'}</th><th>持仓名称</th><th>占净值</th></tr></thead>
          <tbody>${body}</tbody>
        </table>
        <div class="holdings-source">数据来源 ${escapeHtml(entry.data.source)}${entry.data.warning ? ' · 更新失败，当前使用缓存' : ''}</div>`;
    }

    async function loadHistory(asset, forceRefresh = false, attempt = 0) {
      const panel = document.querySelector(`#history-${asset.id}`);
      const previous = historyState.get(asset.id);
      historyState.set(asset.id, { ...previous, status: 'loading', range: previous?.range || '1y' });
      panel.innerHTML = `<div class="history-loading">正在获取历史净值...</div>`;
      try {
        const response = await fetchWithTimeout(`/api/funds/${asset.code}/history?scope=stocks&component=${asset.id}${forceRefresh ? '&refresh=1' : ''}`);
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.detail || payload.error || '数据服务暂时不可用');
        historyState.set(asset.id, { status: 'ready', range: previous?.range || '1y', data: payload });
        applyAutomaticStrategy(asset, payload.signal, forceRefresh);
        document.querySelector(`[data-backtest-run="${asset.id}"]`).disabled = asset.enabled === false;
        renderBacktestMenu(asset);
        renderHistory(asset);
        scheduleHistoryRefreshPoll(asset, payload);
      } catch (error) {
        if (attempt < 2) {
          setTimeout(() => loadHistory(asset, forceRefresh, attempt + 1), 3000);
          return;
        }
        const message = friendlyHistoryError(error.message);
        historyState.set(asset.id, { status: 'error', range: previous?.range || '1y', error: message });
        markAutomaticStrategyUnavailable(asset);
        panel.innerHTML = `<div class="history-error"><span>${escapeHtml(message)}</span><button class="retry-button" type="button" data-history-retry="${asset.id}">重新加载</button></div>`;
        panel.querySelector('[data-history-retry]').addEventListener('click', () => loadHistory(asset, true));
      }
    }

    function scheduleHistoryRefreshPoll(asset, payload) {
      if (!['queued', 'refreshing'].includes(payload.cacheStatus)) {
        historyRefreshPolls.delete(asset.id);
        return;
      }
      const attempts = (historyRefreshPolls.get(asset.id) || 0) + 1;
      historyRefreshPolls.set(asset.id, attempts);
      if (attempts > HISTORY_REFRESH_MAX_POLLS) {
        historyRefreshPolls.delete(asset.id);
        const previous = historyState.get(asset.id);
        const timedOut = {
          ...payload,
          cacheStatus: 'stale',
          refreshError: '后台更新等待超过 10 分钟，请重新加载后重试'
        };
        historyState.set(asset.id, { status: 'ready', range: previous?.range || '1y', data: timedOut });
        updateSummary();
        renderHistory(asset);
        return;
      }
      setTimeout(async () => {
        try {
          const response = await fetchWithTimeout(`/api/funds/${asset.code}/history?scope=stocks&component=${asset.id}`);
          const refreshed = await response.json();
          if (!response.ok) throw new Error(refreshed.detail || refreshed.error || '数据服务暂时不可用');
          const previous = historyState.get(asset.id);
          historyState.set(asset.id, { status: 'ready', range: previous?.range || '1y', data: refreshed });
          applyAutomaticStrategy(asset, refreshed.signal);
          updateSummary();
          renderHistory(asset);
          scheduleHistoryRefreshPoll(asset, refreshed);
        } catch (_) {
          historyRefreshPolls.delete(asset.id);
        }
      }, HISTORY_REFRESH_POLL_MS);
    }

    async function loadBenchmarkStrategy(asset, forceRefresh = false, attempt = 0) {
      const benchmark = asset.drawdownBenchmark;
      if (!benchmark) return;
      benchmarkState.set(asset.id, { status: 'loading' });
      updateSummary();
      try {
        const query = forceRefresh ? '?refresh=1' : '';
        const response = await fetchWithTimeout(`/api/signals/stocks/${asset.id}${query}`);
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.detail || payload.error || '指数行情服务暂时不可用');
        applyAutomaticStrategy(asset, payload);
      } catch (error) {
        if (!forceRefresh && /后台加载/.test(error.message) && attempt < 15) {
          setTimeout(() => loadBenchmarkStrategy(asset, false, attempt + 1), 2000);
          return;
        }
        benchmarkState.set(asset.id, { status: 'error', error: error.message });
        markAutomaticStrategyUnavailable(asset, `${benchmark.name}行情不可用`);
      }
    }

    function formatSyncTime(value) {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '同步时间未知';
      const now = new Date();
      const sameDay = date.getFullYear() === now.getFullYear()
        && date.getMonth() === now.getMonth()
        && date.getDate() === now.getDate();
      const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      return sameDay ? `今天 ${time} 同步` : `${date.toLocaleDateString('zh-CN')} ${time} 同步`;
    }

    function historyFreshness(payload) {
      if (payload.cacheStatus === 'demo') return { label: '离线样本', className: 'fresh' };
      if (payload.cacheStatus === 'queued') return { label: '缓存数据 · 等待更新', className: 'refreshing' };
      if (payload.cacheStatus === 'refreshing') return { label: '缓存数据 · 正在更新', className: 'refreshing' };
      if (payload.cacheStatus === 'stale' || payload.warning) return { label: '缓存数据 · 更新失败', className: 'stale' };
      return { label: '数据已是最新', className: 'fresh' };
    }

    function renderHistory(asset) {
      const entry = historyState.get(asset.id);
      const panel = document.querySelector(`#history-${asset.id}`);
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
      const freshness = historyFreshness(entry.data);
      const ranges = availableRanges.map(([value, label]) => `<button type="button" class="range-button ${entry.range === value ? 'active' : ''}" data-history-range="${value}" aria-pressed="${entry.range === value}">${label}</button>`).join('');

      panel.innerHTML = `<div class="history-head">
          <div class="history-title-row"><h3 class="history-title">历史净值走势</h3><div class="range-control" aria-label="走势图时间范围">${ranges}</div></div>
          <div class="history-code">基金代码 ${asset.code}</div>
        </div>
        <div class="history-body">
          ${buildChart(asset.id, points)}
          <div class="history-stats">
            <div class="history-stat"><span>区间收益</span><strong class="${returnClass}">${formatPercent(returnRate)}</strong></div>
            <div class="history-stat"><span>最大回撤</span><strong class="negative">${formatPercent(drawdown.rate)}</strong></div>
            <div class="history-stat"><span>最大回撤修复时间</span><strong>${drawdown.recovery}</strong></div>
            <div class="history-stat"><span>区间最高点日期</span><strong>${points[highIndex].date}</strong></div>
            <div class="history-stat"><span>区间最低点日期</span><strong>${points[lowIndex].date}</strong></div>
          </div>
        </div>
        <div class="history-source">净值日期 ${latest.date} · ${escapeHtml(formatSyncTime(entry.data.fetchedAt))} · <span class="history-freshness ${freshness.className}"${entry.data.refreshError ? ` title="${escapeHtml(entry.data.refreshError)}"` : ''}>${freshness.label}</span> · 数据来源 ${escapeHtml(entry.data.source)}</div>`;

      panel.querySelectorAll('[data-history-range]').forEach(button => {
        button.addEventListener('click', () => {
          entry.range = button.dataset.historyRange;
          renderHistory(asset);
        });
      });
      bindChartPointer(asset.id, points);
    }

    function renderBacktestMenu(asset) {
      const historyEntry = historyState.get(asset.id);
      const menu = document.querySelector(`#backtest-menu-${asset.id}`);
      const selectedPeriod = backtestState.get(asset.id)?.period;
      const ranges = getAvailableHistoryRanges(historyEntry.data.points);
      menu.innerHTML = ranges.map(([period, label]) => `<button class="backtest-period-option ${selectedPeriod === period ? 'active' : ''}" type="button" role="menuitem" data-backtest-period="${period}">${label}</button>`).join('');
      menu.querySelectorAll('[data-backtest-period]').forEach(button => {
        button.addEventListener('click', event => {
          event.stopPropagation();
          closeBacktestMenus();
          startBacktest(asset, button.dataset.backtestPeriod);
        });
      });
    }

    function toggleBacktestMenu(assetId) {
      const menu = document.querySelector(`#backtest-menu-${assetId}`);
      const shouldOpen = menu.hidden;
      closeBacktestMenus();
      if (!shouldOpen) return;
      menu.hidden = false;
      const trigger = document.querySelector(`[data-backtest-run="${assetId}"]`);
      trigger.setAttribute('aria-expanded', 'true');
      menu.querySelector('.backtest-period-option')?.focus();
    }

    function closeBacktestMenus() {
      document.querySelectorAll('.backtest-period-menu').forEach(menu => {
        menu.hidden = true;
      });
      document.querySelectorAll('[data-backtest-run]').forEach(button => {
        button.setAttribute('aria-expanded', 'false');
      });
    }

    async function startBacktest(asset, period) {
      const panel = document.querySelector(`#backtest-${asset.id}`);
      const historyEntry = historyState.get(asset.id);
      if (!historyEntry || historyEntry.status !== 'ready') return;
      const periodLabel = historyRanges.find(([key]) => key === period)?.[1] || '所选周期';
      backtestState.set(asset.id, { period, status: 'loading' });
      renderBacktestMenu(asset);
      panel.innerHTML = `<div class="backtest-loading" role="status">正在回放${periodLabel}的定投交易...</div>`;
      try {
        const response = await fetch(`/api/funds/${asset.code}/backtest?period=${encodeURIComponent(period)}&component=${asset.id}`, { method: 'POST' });
        const contentType = response.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
          throw new Error('回测接口未返回 JSON。请重启本地服务后再试。');
        }
        const result = await response.json();
        if (!response.ok) throw new Error(result.detail || result.error || '回测服务暂时不可用');
        backtestState.set(asset.id, { period, status: 'ready' });
        renderBacktest(asset, result);
      } catch (error) {
        backtestState.set(asset.id, { period, status: 'error' });
        panel.innerHTML = `<div class="history-error"><span>${escapeHtml(error.message)}</span><button class="retry-button" type="button" data-backtest-retry>重新回测</button></div>`;
        panel.querySelector('[data-backtest-retry]').addEventListener('click', () => startBacktest(asset, period));
      }
    }

    function renderBacktest(asset, result) {
      const panel = document.querySelector(`#backtest-${asset.id}`);
      const metrics = result.metrics;
      const finalPoint = result.series?.[result.series.length - 1] || {};
      const fixedProfit = Number.isFinite(metrics.fixedProfit) ? metrics.fixedProfit : finalPoint.fixedProfit;
      const excessProfit = Number.isFinite(metrics.excessProfit)
        ? metrics.excessProfit
        : (Number.isFinite(finalPoint.strategyProfit) && Number.isFinite(finalPoint.fixedProfit)
          ? finalPoint.strategyProfit - finalPoint.fixedProfit
          : null);
      const currency = result.strategy.currency;
      const returnClass = metrics.strategyReturn > 0 ? 'positive' : metrics.strategyReturn < 0 ? 'negative' : '';
      const excessClass = excessProfit > 0 ? 'positive' : excessProfit < 0 ? 'negative' : '';
      panel.innerHTML = `<div class="backtest-head">
          <div><h3 class="backtest-title">${result.period.label}阶梯定投回测</h3><div class="backtest-period">${result.period.start} 至 ${result.period.end} · ${result.period.navDays} 个净值日</div></div>
          <span class="backtest-badge">最高 ${metrics.highestMultiple} 倍</span>
        </div>
        <div class="backtest-body">
          ${buildBacktestChart(asset.id, result)}
          <div class="backtest-stats">
            <div class="backtest-stat"><span>累计投入</span><strong>${AmountPrivacy.html(formatCurrency(metrics.strategyInvested, currency))}</strong></div>
            <div class="backtest-stat"><span>期末市值</span><strong>${AmountPrivacy.html(formatCurrency(metrics.strategyValue, currency))}</strong></div>
            <div class="backtest-stat"><span>累计盈亏</span><strong class="${returnClass}">${AmountPrivacy.html(formatSignedCurrency(metrics.strategyProfit, currency))}</strong></div>
            <div class="backtest-stat"><span>阶梯策略收益</span><strong class="${returnClass}">${AmountPrivacy.html(formatPercent(metrics.strategyReturn))}</strong></div>
            <div class="backtest-stat"><span>固定定投收益金额</span><strong class="${returnClass}">${AmountPrivacy.html(formatSignedCurrency(fixedProfit, currency))}</strong></div>
            <div class="backtest-stat"><span>阶梯相对固定收益金额</span><strong class="${excessClass}">${AmountPrivacy.html(formatSignedCurrency(excessProfit, currency))}</strong></div>
          </div>
        </div>
        <div class="backtest-source">后端回测 · ${AmountPrivacy.html(formatCurrency(result.strategy.baseAmount, currency))}/净值日 · 红利再投资 · 相对区间滚动最高${escapeHtml(result.strategy.signalName || '基金累计净值')} · 上一净值日触发 · ${Number.isFinite(result.strategy.startDrawdown)?`回撤 ${result.strategy.startDrawdown}% 启动，此后每回撤 ${result.strategy.step}% 升一档`:`每回撤 ${result.strategy.step}% 升一档`} · 最高 ${result.strategy.maxMultiple} 倍 · 未计费用及额外补仓</div>`;
      bindBacktestPointer(asset.id, result);
    }

    function buildBacktestChart(assetId, result) {
      const width = 720;
      const height = 250;
      const left = 52;
      const right = 706;
      const top = 16;
      const bottom = 216;
      const values = result.series.flatMap(point => [point.strategyProfit, point.fixedProfit]);
      const rawMinimum = Math.min(0, ...values);
      const rawMaximum = Math.max(0, ...values);
      const padding = Math.max((rawMaximum - rawMinimum) * .08, .25);
      const minimum = rawMinimum - padding;
      const maximum = rawMaximum + padding;
      const x = index => left + index / Math.max(result.series.length - 1, 1) * (right - left);
      const y = value => top + (maximum - value) / (maximum - minimum) * (bottom - top);
      const fixedLine = result.series.map((point, index) => `${x(index).toFixed(2)},${y(point.fixedProfit).toFixed(2)}`).join(' ');
      const strategySegments = buildBacktestSegments(result.series).map(segment => {
        const points = segment.indices.map(index => `${x(index).toFixed(2)},${y(result.series[index].strategyProfit).toFixed(2)}`).join(' ');
        return `<polyline class="backtest-strategy-line multiple-${segment.multiple}" data-backtest-multiple="${segment.multiple}" points="${points}"></polyline>`;
      }).join('');
      const activeMultiples = result.metrics.multipleDays
        .map((days, multiple) => ({ days, multiple }))
        .filter(item => item.days > 0);
      const strategyLegend = activeMultiples.map(item => `<span class="multiple-${item.multiple}"><i></i>${item.multiple === 0?'停止':`${item.multiple} 倍`} · ${item.days} 日</span>`).join('');
      const grid = [0, 1, 2, 3].map(index => {
        const value = maximum - index / 3 * (maximum - minimum);
        const vertical = y(value);
        const label = formatCompactCurrency(value);
        return `<line class="chart-grid" x1="${left}" y1="${vertical}" x2="${right}" y2="${vertical}"></line><text class="chart-axis-label" x="${left - 7}" y="${vertical + 3}" text-anchor="end" data-private-value="${label}">${AmountPrivacy.display(label)}</text>`;
      }).join('');
      return `<div><div class="backtest-chart-wrap" data-backtest-wrap="${assetId}">
          <svg class="backtest-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="阶梯定投与固定定投累计盈亏对比">
            ${grid}
            <polyline class="backtest-fixed-line" points="${fixedLine}"></polyline>
            ${strategySegments}
            <text class="chart-axis-label" x="${left}" y="239">${result.period.start}</text>
            <text class="chart-axis-label" x="${right}" y="239" text-anchor="end">${result.period.end}</text>
            <line class="chart-cursor" data-backtest-cursor x1="${left}" y1="${top}" x2="${left}" y2="${bottom}" hidden></line>
            <circle class="chart-point" data-backtest-point cx="${left}" cy="${y(0)}" r="4" hidden></circle>
            <rect class="chart-hit" data-backtest-hit x="${left}" y="${top}" width="${right - left}" height="${bottom - top}"></rect>
          </svg>
          <div class="chart-tooltip" data-backtest-tooltip hidden></div>
        </div><div class="backtest-legend">${strategyLegend}<span class="fixed"><i></i>固定定投</span></div></div>`;
    }

    function buildBacktestSegments(series) {
      if (!series.length) return [];
      const segments = [];
      let current = { multiple: series[0].multiple, indices: [0] };
      for (let index = 1; index < series.length; index += 1) {
        const multiple = series[index].multiple;
        if (multiple !== current.multiple) {
          segments.push(current);
          current = { multiple, indices: [index - 1, index] };
        } else {
          current.indices.push(index);
        }
      }
      segments.push(current);
      return segments;
    }

    function bindBacktestPointer(assetId, result) {
      const wrap = document.querySelector(`[data-backtest-wrap="${assetId}"]`);
      const svg = wrap.querySelector('svg');
      const hit = wrap.querySelector('[data-backtest-hit]');
      const cursor = wrap.querySelector('[data-backtest-cursor]');
      const marker = wrap.querySelector('[data-backtest-point]');
      const tooltip = wrap.querySelector('[data-backtest-tooltip]');
      const left = 52;
      const right = 706;
      const top = 16;
      const bottom = 216;
      const values = result.series.flatMap(point => [point.strategyProfit, point.fixedProfit]);
      const rawMinimum = Math.min(0, ...values);
      const rawMaximum = Math.max(0, ...values);
      const padding = Math.max((rawMaximum - rawMinimum) * .08, .25);
      const minimum = rawMinimum - padding;
      const maximum = rawMaximum + padding;

      function move(event) {
        const rect = svg.getBoundingClientRect();
        const viewX = (event.clientX - rect.left) / rect.width * 720;
        const ratio = Math.max(0, Math.min(1, (viewX - left) / (right - left)));
        const index = Math.round(ratio * (result.series.length - 1));
        const point = result.series[index];
        const x = left + index / Math.max(result.series.length - 1, 1) * (right - left);
        const y = top + (maximum - point.strategyProfit) / (maximum - minimum) * (bottom - top);
        cursor.setAttribute('x1', x);
        cursor.setAttribute('x2', x);
        cursor.hidden = false;
        marker.setAttribute('cx', x);
        marker.setAttribute('cy', y);
        marker.hidden = false;
        tooltip.innerHTML = `${point.date}<br>阶梯盈亏 ${AmountPrivacy.html(formatSignedCurrency(point.strategyProfit, result.strategy.currency))} · ${point.multiple === 0?'停止定投':`${point.multiple} 倍`}<br>固定盈亏 ${AmountPrivacy.html(formatSignedCurrency(point.fixedProfit, result.strategy.currency))}`;
        tooltip.style.left = `${x / 720 * 100}%`;
        tooltip.style.top = `${y / 250 * 100}%`;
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
      if (point.accumulatedNav != null && Number.isFinite(Number(point.accumulatedNav))) return Number(point.accumulatedNav);
      if (point.nav != null && Number.isFinite(Number(point.nav))) return Number(point.nav);
      return Number(point.close);
    }

    function applyAutomaticStrategy(asset, result, forceRefresh = false) {
      if (asset.enabled === false) {
        markAutomaticStrategyUnavailable(asset, '已停用 · 保留持仓');
        return;
      }
      if (asset.drawdownBenchmark) {
        if (forceRefresh || /后台加载/.test(result?.error || '')) {
          loadBenchmarkStrategy(asset, forceRefresh);
          return;
        }
        benchmarkState.set(asset.id, result?.error
          ? { status: 'error', error: result.error }
          : { status: 'ready', data: result });
      }
      if (!Number.isInteger(result?.multiple)) {
        markAutomaticStrategyUnavailable(asset, result?.error || '净值不可用 · 暂不计算');
        return;
      }
      automaticSignals.set(asset.id, result);
      state[asset.id] = result.multiple;
      drawdownState[asset.id] = result.drawdown;
      document.querySelectorAll(`[data-auto-ladder="${asset.id}"]`).forEach(step => {
        const active = Number(step.dataset.autoMultiple) === result.multiple;
        step.classList.toggle('is-active', active);
        if (active) step.setAttribute('aria-current', 'step');
        else step.removeAttribute('aria-current');
      });
      const status = document.querySelector(`[data-strategy-current="${asset.id}"]`);
      if (status) {
        status.classList.remove('is-error');
        const signalName = asset.drawdownBenchmark?.name || '基金';
        const monitoring = asset.drawdownBenchmark ? `基金回撤 ${result.fundDrawdown.toFixed(2)}% · ` : '';
        const decision = result.multiple === 0 ? '停止定投' : `自动 ${result.multiple} 倍`;
        const freshness = result.stale ? ' · 缓存数据' : '';
        status.textContent = `${monitoring}${signalName}信号回撤 ${result.drawdown.toFixed(2)}% · ${decision}${freshness}`;
      }
      updateSummary();
    }

    function markAutomaticStrategyUnavailable(asset, message = '净值不可用 · 暂不计算') {
      delete state[asset.id];
      delete drawdownState[asset.id];
      automaticSignals.delete(asset.id);
      document.querySelectorAll(`[data-auto-ladder="${asset.id}"]`).forEach(step => {
        step.classList.remove('is-active');
        step.removeAttribute('aria-current');
      });
      const status = document.querySelector(`[data-strategy-current="${asset.id}"]`);
      if (status) {
        status.classList.add('is-error');
        status.textContent = message;
      }
      updateSummary();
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

    function buildChart(assetId, points) {
      const width = 720;
      const height = 250;
      const left = 52;
      const right = 706;
      const top = 16;
      const bottom = 216;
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
      return `<div class="nav-chart-wrap" data-chart-wrap="${assetId}">
          <svg class="nav-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="基金历史累计净值走势图">
            ${grid}
            <polygon class="chart-area" points="${area}"></polygon>
            <polyline class="chart-line" points="${line}"></polyline>
            ${drawdownLine ? `<polyline class="chart-drawdown" points="${drawdownLine}"></polyline>` : ''}
            ${extremeMarker(highestIndex, 'MAX', 'max')}
            ${extremeMarker(lowestIndex, 'MIN', 'min')}
            <text class="chart-axis-label" x="${left}" y="239">${points[0].date}</text>
            <text class="chart-axis-label" x="${right}" y="239" text-anchor="end">${points[points.length - 1].date}</text>
            <line class="chart-cursor" data-chart-cursor x1="${left}" y1="${top}" x2="${left}" y2="${bottom}" hidden></line>
            <circle class="chart-point" data-chart-point cx="${left}" cy="${y(returns[0])}" r="4" hidden></circle>
            <rect class="chart-hit" data-chart-hit x="${left}" y="${top}" width="${right - left}" height="${bottom - top}"></rect>
          </svg>
          <div class="chart-tooltip" data-chart-tooltip hidden></div>
        </div>`;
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

    function bindChartPointer(assetId, points) {
      const wrap = document.querySelector(`[data-chart-wrap="${assetId}"]`);
      const svg = wrap.querySelector('svg');
      const hit = wrap.querySelector('[data-chart-hit]');
      const cursor = wrap.querySelector('[data-chart-cursor]');
      const marker = wrap.querySelector('[data-chart-point]');
      const tooltip = wrap.querySelector('[data-chart-tooltip]');
      const left = 52;
      const right = 706;
      const top = 16;
      const bottom = 216;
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
        tooltip.style.top = `${y / 250 * 100}%`;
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

    function formatCurrency(value, currency = 'CNY') {
      if (!Number.isFinite(value)) return '--';
      const unit = currency === 'USD' ? '美元' : '元';
      return `${Math.round(value).toLocaleString('zh-CN')} ${unit}`;
    }

    function formatSignedCurrency(value, currency = 'CNY') {
      if (!Number.isFinite(value)) return '--';
      const rounded = Math.round(value);
      const unit = currency === 'USD' ? '美元' : '元';
      return `${rounded > 0 ? '+' : ''}${rounded.toLocaleString('zh-CN')} ${unit}`;
    }

    function formatCompactCurrency(value) {
      const rounded = Math.round(value);
      return `${rounded > 0 ? '+' : ''}${rounded}`;
    }

    function friendlyHoldingsError(message) {
      if (/NameResolutionError|Could not resolve|nodename nor servname|Max retries exceeded/i.test(message)) {
        return '持仓数据源暂时无法连接；首次成功获取后将自动使用本地缓存。';
      }
      if (/未披露|空的可解析持仓|未返回可解析/i.test(message)) {
        return '数据源尚未提供这支基金可解析的最新持仓。';
      }
      return message.length > 180 ? `${message.slice(0, 177)}...` : message;
    }

    function formatDaily(asset) {
      const multiple = state[asset.id];
      if (!Number.isInteger(multiple)) return '计算中…';
      const amount = parseFloat(asset.daily) * multiple;
      const unit = asset.daily.replace(/^\d+(?:\.\d+)?\s*/, '');
      return `${amount.toLocaleString('zh-CN')} ${unit}`;
    }

    function topupAmountInYuan(value) {
      const text = String(value ?? '').trim();
      const match = text.match(/^(\d+(?:\.\d+)?)K$/i);
      const amount = match ? Number(match[1]) * 1000 : Number(text.replace(/,/g, ''));
      return Number.isFinite(amount) ? `${amount.toLocaleString('zh-CN')} 元` : text;
    }

    function formatTopupAmount(asset, value) {
      if ((asset.topupCurrency || asset.dailyCurrency) === 'USD') {
        const amount = Number(value);
        return Number.isFinite(amount) ? `${amount.toLocaleString('zh-CN')} 美元` : String(value);
      }
      return topupAmountInYuan(value);
    }

    function formatTopupPlanAmount(asset, value) {
      return formatTopupAmount(asset, value);
    }

    function formatCurrentAction(asset) {
      if (asset.enabled === false) return '已停用';
      const daily = formatDaily(asset);
      if (!asset.topups) return daily;
      const drawdown = drawdownState[asset.id];
      if (!Number.isFinite(drawdown) || daily === '计算中…') return '计算中…';
      const action = automaticSignals.get(asset.id)?.topup;
      const topup = formatTopupAmount(asset, action?.amount ?? 0);
      return `定投 ${daily} · 补仓 ${topup}`;
    }

    function formatMultiple(asset) {
      const multiple = state[asset.id];
      return Number.isInteger(multiple) ? multiple === 0 ? '停止' : `${multiple} 倍` : '计算中…';
    }

    function formatCurrentDrawdown(asset) {
      const drawdown = drawdownState[asset.id];
      if (!Number.isFinite(drawdown)) return '计算中…';
      return drawdown === 0 ? '0%' : `${drawdown.toFixed(2)}%`;
    }

    function updateSummary() {
      const dcaAssets = assets.filter(asset => asset.instrumentType !== 'listedEtf');
      const base = dcaAssets.reduce((sum, asset) => sum + asset.annual, 0);
      const readyAssets = dcaAssets.filter(asset => Number.isInteger(state[asset.id]));
      const current = readyAssets.reduce((sum, asset) => sum + asset.annual * state[asset.id], 0);
      const pendingCount = dcaAssets.length - readyAssets.length;
      const strategyStatus = asset => asset.drawdownBenchmark
        ? benchmarkState.get(asset.id)?.status || historyState.get(asset.id)?.status
        : historyState.get(asset.id)?.status;
      const failedCount = dcaAssets.filter(asset => strategyStatus(asset) === 'error').length;
      document.querySelector('#baseAnnualPlan').innerHTML = `${AmountPrivacy.html(base.toLocaleString('zh-CN'))} <small>元</small>`;
      document.querySelector('#annualPlan').innerHTML = pendingCount
        ? `${failedCount ? '待补全' : '计算中'} <small>${readyAssets.length}/${assets.length}</small>`
        : `${AmountPrivacy.html(current.toLocaleString('zh-CN'))} <small>元</small>`;
      const maxMultiple = Math.max(1, ...dcaAssets.map(asset => asset.maxMultiple));
      const counts = Array.from({ length: maxMultiple }, (_, index) => index + 1).map(multiple => ({
        multiple,
        count: dcaAssets.filter(asset => state[asset.id] === multiple).length
      }));
      const stoppedCount = dcaAssets.filter(asset => state[asset.id] === 0).length;
      const stopped = stoppedCount ? `<span class="multiple-count"><span>停止</span><strong>${stoppedCount}<small>个</small></strong></span>` : '';
      const pending = pendingCount ? `<span class="multiple-count"><span>${failedCount ? '待补全' : '待计算'}</span><strong>${pendingCount}<small>个</small></strong></span>` : '';
      document.querySelector('#multipleCounts').innerHTML = stopped + counts.map(({ count, multiple }) => `<span class="multiple-count"><span>${multiple} 倍</span><strong>${count}<small>个</small></strong></span>`).join('') + pending;
      assets.forEach(asset => {
        const multipleOutput = document.querySelector(`[data-current-multiple="${asset.id}"]`);
        const actionOutput = document.querySelector(`[data-current-action="${asset.id}"]`);
        const drawdownOutput = document.querySelector(`[data-current-drawdown="${asset.id}"]`);
        const dataStatusOutput = document.querySelector(`[data-history-status="${asset.id}"]`);
        const historyEntry = historyState.get(asset.id);
        if (multipleOutput) multipleOutput.textContent = formatMultiple(asset);
        if (actionOutput) AmountPrivacy.setText(actionOutput, formatCurrentAction(asset));
        if (drawdownOutput) {
          const value = drawdownOutput.querySelector('strong');
          const signalError = strategyStatus(asset) === 'error';
          drawdownOutput.classList.toggle('is-error', signalError);
          if (value) value.textContent = signalError ? '暂不可用' : formatCurrentDrawdown(asset);
          const benchmarkData = benchmarkState.get(asset.id)?.data;
          if (benchmarkData) drawdownOutput.title = `${asset.drawdownBenchmark.name}行情日期 ${benchmarkData.signalDate || "未知"}`;
        }
        if (dataStatusOutput) {
          if (historyEntry?.status === 'error') {
            dataStatusOutput.className = 'asset-data-status stale';
            dataStatusOutput.textContent = '数据不可用';
            dataStatusOutput.removeAttribute('title');
          } else if (historyEntry?.data) {
            const freshness = historyFreshness(historyEntry.data);
            dataStatusOutput.className = `asset-data-status ${freshness.className}`;
            dataStatusOutput.textContent = freshness.label;
            dataStatusOutput.title = `净值日期 ${historyEntry.data.latestDate || '未知'} · ${formatSyncTime(historyEntry.data.fetchedAt)}`;
          }
        }
      });
    }

    function updateInvestingDays() {
      if (!stockFundConfig.investmentStartDate) return;
      const start = new Date(`${stockFundConfig.investmentStartDate}T00:00:00`);
      if (Number.isNaN(start.getTime())) return;
      document.querySelector('#investingJourney').hidden = false;
      document.querySelector('#investingStart').textContent = `始于 ${start.toLocaleDateString('zh-CN')}`;
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const days = Math.max(0, Math.floor((today - start) / 86400000) + 1);
      document.querySelector('#investingDays').textContent = days.toLocaleString('zh-CN');
    }

    function showToast(message) {
      clearTimeout(toastTimer);
      toast.textContent = message;
      toast.classList.add('show');
      toastTimer = setTimeout(() => toast.classList.remove('show'), 2200);
    }

    async function initialize() {
      try {
        const [response, snapshot] = await Promise.all([
          fetch('/api/config', { cache: 'no-store' }),
          PortfolioSnapshot.load()
        ]);
        if (!response.ok) throw new Error('统一配置加载失败');
        const config = await response.json();
        portfolioSnapshot = snapshot;
        document.querySelector('#stockCapacity').innerHTML = PortfolioSnapshot.capacity(config, snapshot, {
          id: 'stockCapacityTitle',
          title: '股票仓位满度',
          ids: ['stocks'],
          linked: false
        });
        stockFundConfig = config.stockFunds;
        assets = stockFundConfig.items.map(item => {
          const listed = item.instrumentType === 'listedEtf';
          const currencyRate = item.dailyCurrency === 'USD' ? stockFundConfig.usdCnyBudgetRate : 1;
          const annual = listed || item.enabled === false ? 0 : Math.round(item.dailyAmount * stockFundConfig.budgetTradingDays * currencyRate);
          return {
            ...item,
            annual,
            daily: listed ? '仅回撤加仓' : `${item.dailyAmount} ${item.dailyCurrency === 'USD' ? '美元' : '元'}/日`
          };
        });
        regions = [...new Set(assets.map(asset => asset.region))];

        assets.forEach(asset => {
          state[asset.id] = asset.instrumentType === 'listedEtf' ? undefined : null;
          assetDetailsState[asset.id] = assetDetailsState[asset.id] !== false;
        });
        render();
        window.ScrollRestoration.restoreAfterRender();
        updateInvestingDays();
        document.querySelector('.note').textContent = `执行信号使用各成分配置的数据源。美元日投按预算汇率 1 美元 = ${stockFundConfig.usdCnyBudgetRate} 元折算预算。`;
      } catch (error) {
        app.innerHTML = `<div class="history-error">${escapeHtml(error.message)}。请确认通过本地服务访问，并检查 config.json。</div>`;
      }
    }

    initialize();
