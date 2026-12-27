(() => {
  const EMPTY_SNAPSHOT = Object.freeze({
    asOf: '',
    exchangeRates: {},
    stocks: { funds: {}, longTerm: { securities: [] } },
    bonds: {},
    cash: {},
    gold: {},
    strategies: {}
  });

  function isNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>'"]/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[character]));
  }

  function parseDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return null;
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function todayUtc() {
    const now = new Date();
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  }

  function calculateDeposit(deposit, asOf = todayUtc()) {
    const principal = Number(deposit?.principal);
    const annualRate = Number(deposit?.annualRate);
    const termMonths = Number(deposit?.termMonths);
    const start = parseDate(deposit?.startDate);
    const maturity = parseDate(deposit?.maturityDate);
    const validAmount = Number.isFinite(principal) && principal > 0;
    const validRate = Number.isFinite(annualRate) && annualRate >= 0;
    if (!validAmount || !validRate) {
      return { complete: false, principal: null, accruedProfit: null, currentValue: null, maturityAmount: null };
    }

    const nominalMaturityProfit = Number.isFinite(termMonths) && termMonths > 0
      ? principal * annualRate / 100 * termMonths / 12
      : null;
    if (!start || !maturity || maturity <= start) {
      return { complete: true, principal, accruedProfit: 0, currentValue: principal, maturityAmount: nominalMaturityProfit === null ? null : principal + nominalMaturityProfit };
    }

    const day = 86400000;
    const end = asOf instanceof Date && !Number.isNaN(asOf.getTime()) ? asOf : todayUtc();
    const elapsedDays = Math.max(0, Math.min(maturity.getTime(), end.getTime()) - start.getTime()) / day;
    const termDays = (maturity.getTime() - start.getTime()) / day;
    const maturityProfit = nominalMaturityProfit === null
      ? principal * annualRate / 100 * termDays / 365
      : nominalMaturityProfit;
    const accruedProfit = maturityProfit * elapsedDays / termDays;
    return {
      complete: true,
      principal,
      accruedProfit,
      currentValue: principal + accruedProfit,
      maturityAmount: principal + maturityProfit
    };
  }

  function privateHtml(value) {
    return window.AmountPrivacy ? window.AmountPrivacy.html(value) : escapeHtml(value);
  }

  function privateAttributes(value) {
    return window.AmountPrivacy ? window.AmountPrivacy.attribute(value) : '';
  }

  function privateText(value) {
    return escapeHtml(window.AmountPrivacy ? window.AmountPrivacy.display(value) : value);
  }

  async function load() {
    try {
      const [response, summaryResponse] = await Promise.all([
        fetch('/api/portfolio/snapshot', { cache: 'no-store' }),
        fetch('/api/portfolio/summary', { cache: 'no-store' }).catch(() => null)
      ]);
      if (!response.ok) throw new Error('持仓快照加载失败');
      const snapshot = await response.json();
      const portfolioSummary = summaryResponse?.ok ? await summaryResponse.json() : null;
      return {
        ...EMPTY_SNAPSHOT,
        ...snapshot,
        exchangeRates: snapshot?.exchangeRates || {},
        stocks: {
          funds: snapshot?.stocks?.funds || {},
          longTerm: snapshot?.stocks?.longTerm || { securities: [] }
        },
        bonds: snapshot?.bonds || {},
        cash: snapshot?.cash || {},
        gold: snapshot?.gold || {},
        strategies: snapshot?.strategies || {},
        portfolioSummary
      };
    } catch (_) {
      return EMPTY_SNAPSHOT;
    }
  }

  function calculate(record) {
    if (Array.isArray(record?.positions)) {
      const complete = record.positions.every(item => isNumber(item?.holding) && isNumber(item?.totalProfit));
      if (!complete) return { complete: false, holding: null, totalProfit: null, cost: null, returnRate: null };
      const holding = record.positions.reduce((total, item) => total + item.holding, 0);
      const totalProfit = record.positions.reduce((total, item) => total + item.totalProfit, 0);
      const cost = holding - totalProfit;
      return {
        complete: true,
        holding,
        totalProfit,
        cost,
        returnRate: cost > 0 ? totalProfit / cost * 100 : null
      };
    }

    if (Array.isArray(record?.deposits)) {
      const deposits = record.deposits.map(item => calculateDeposit(item));
      if (deposits.some(item => !item.complete)) {
        return { complete: false, holding: null, totalProfit: null, cost: null, returnRate: null };
      }
      const cost = deposits.reduce((total, item) => total + item.principal, 0);
      const totalProfit = deposits.reduce((total, item) => total + item.accruedProfit, 0);
      return {
        complete: true,
        holding: cost + totalProfit,
        totalProfit,
        cost,
        returnRate: cost > 0 ? totalProfit / cost * 100 : null
      };
    }

    const holding = record?.holding;
    const totalProfit = record?.totalProfit;
    const complete = isNumber(holding) && isNumber(totalProfit);
    if (!complete) return { complete: false, holding: null, totalProfit: null, cost: null, returnRate: null };

    const cost = holding - totalProfit;
    return {
      complete: true,
      holding,
      totalProfit,
      cost,
      returnRate: cost > 0 ? totalProfit / cost * 100 : null
    };
  }

  function formatAmount(value, unit, signed = false, currency = 'CNY') {
    if (!isNumber(value)) return '—';
    const divisor = unit === 'W' ? 10000 : 1000;
    const absolute = Math.abs(value);
    const digits = unit === 'W' ? 2 : currency === 'USD' && absolute < 100 ? 3 : currency === 'USD' && absolute < 1000 ? 2 : 1;
    const sign = value < 0 ? '-' : signed && value > 0 ? '+' : '';
    const symbol = currency === 'USD' ? '$' : '';
    return `${sign}${symbol}${(absolute / divisor).toFixed(digits)}${unit}`;
  }

  function formatRate(value) {
    if (!isNumber(value)) return '—';
    return `${value > 0 ? '+' : ''}${value.toFixed(1)}%`;
  }

  function valueClass(value) {
    return !isNumber(value) || value === 0 ? '' : value > 0 ? 'positive' : 'negative';
  }

  function metrics(record, options = {}) {
    const unit = options.unit || 'K';
    const currency = options.currency || 'CNY';
    const result = calculate(record);
    const date = options.asOf ? escapeHtml(options.asOf) : '尚未录入';
    const holdingAmount = formatAmount(result.holding, unit, false, currency);
    const profitAmount = formatAmount(result.totalProfit, unit, true, currency);
    const returnRate = formatRate(result.returnRate);
    const detailHtml = typeof options.detailHtml === 'string' ? options.detailHtml : '';

    return `<section class="position-snapshot ${result.complete ? '' : 'is-empty'}" aria-label="${escapeHtml(options.label || '持仓快照')}">
      <div class="position-snapshot-head"><span>持仓快照</span><time>${date}</time></div>
      <div class="position-snapshot-values">
        <div class="position-snapshot-metric"><span>当前持仓</span><strong ${privateAttributes(holdingAmount)}>${privateText(holdingAmount)}</strong></div>
        <div class="position-snapshot-metric"><span>累计收益</span><strong class="${valueClass(result.totalProfit)}" ${privateAttributes(profitAmount)}>${privateText(profitAmount)}</strong></div>
        <div class="position-snapshot-metric"><span>收益率</span><strong class="${valueClass(result.returnRate)}" ${privateAttributes(returnRate)}>${privateText(returnRate)}</strong></div>
      </div>
      ${detailHtml}
    </section>`;
  }

  function categoryRecords(config, snapshot) {
    const cny = record => ({ record, multiplier: 1 });
    const exchangeMultiplier = currency => currency === 'USD' ? snapshot.exchangeRates.USD_CNY : 1;
    const stockFund = item => ({
      record: snapshot.stocks.funds[item.id],
      multiplier: exchangeMultiplier(item.currency || item.dailyCurrency)
    });
    const strategyReserve = item => ({
      record: snapshot.strategies[item.id],
      multiplier: exchangeMultiplier(item.currency)
    });
    return {
      stocks: config.stockFunds.items.map(stockFund),
      bonds: config.bonds.categories.flatMap(category => category.funds.map(fund => cny(snapshot.bonds[fund.id]))),
      cash: config.cash.deposits.map(deposit => cny(snapshot.cash[deposit.id])),
      gold: config.gold.items.map(item => cny(snapshot.gold[item.id])),
      strategies: [
        ...config.multiStrategy.items.map(item => ({
          record: snapshot.strategies[item.id],
          multiplier: exchangeMultiplier(item.currency || item.dailyCurrency)
        })),
        ...(config.multiStrategy.usdReserves || []).map(strategyReserve)
      ]
    };
  }

  function summarize(config, snapshot) {
    if (snapshot?.portfolioSummary?.categories) return snapshot.portfolioSummary;
    const grouped = categoryRecords(config, snapshot);
    const categories = Object.fromEntries(Object.entries(grouped).map(([id, entries]) => {
      const calculated = entries.map(({ record, multiplier }) => ({ result: calculate(record), multiplier }));
      const complete = calculated.length > 0 && calculated.every(({ result, multiplier }) => result.complete && (result.holding === 0 || isNumber(multiplier) && multiplier > 0));
      const holding = complete ? calculated.reduce((total, { result, multiplier }) => total + result.holding * multiplier, 0) : null;
      return [id, { complete, holding }];
    }));
    const complete = Boolean(snapshot.asOf) && Object.values(categories).every(category => category.complete);
    const total = complete ? Object.values(categories).reduce((sum, category) => sum + category.holding, 0) : null;
    return { complete: complete && total > 0, total, categories };
  }

  function capacity(config, snapshot, options = {}) {
    const ids = options.ids || config.portfolio.assets.map(asset => asset.id);
    const assets = config.portfolio.assets.filter(asset => ids.includes(asset.id));
    const categories = summarize(config, snapshot).categories;
    const componentId = escapeHtml(options.id || 'positionCapacityTitle');
    const title = escapeHtml(options.title || '仓位满度');
    const date = snapshot.asOf ? escapeHtml(snapshot.asOf) : '尚未录入';
    const rows = assets.map(asset => {
      const category = categories[asset.id];
      const limit = asset.positionLimit;
      const complete = Boolean(snapshot.asOf) && category?.complete && isNumber(limit) && limit > 0;
      const holding = complete ? Math.max(0, category.holding) : null;
      const rate = complete ? holding / limit * 100 : null;
      const fill = complete ? Math.min(rate, 100) : 0;
      const amount = complete ? formatAmount(holding, 'W') : '—';
      const limitAmount = Number.isInteger(limit / 10000) ? `${limit / 10000}W` : formatAmount(limit, 'W');
      const content = `<div class="position-capacity-row-head" style="--capacity-color:${escapeHtml(asset.color)}"><span>${escapeHtml(asset.name)}</span><strong>${privateHtml(amount)}<small> / ${privateHtml(limitAmount)}</small></strong><b>${complete ? `${rate.toFixed(1)}%` : '—'}</b></div>
        <div class="position-capacity-track" aria-hidden="true"><span style="width:${fill.toFixed(2)}%;--capacity-color:${escapeHtml(asset.color)}"></span></div>`;
      return asset.link && options.linked !== false
        ? `<a class="position-capacity-row" href="${escapeHtml(asset.link)}" aria-label="${escapeHtml(asset.name)}仓位满度${complete ? ` ${rate.toFixed(1)}%` : '数据待补充'}">${content}</a>`
        : `<div class="position-capacity-row">${content}</div>`;
    }).join('');

    return `<section class="position-capacity ${assets.length === 1 ? 'is-single' : ''}" aria-labelledby="${componentId}">
      <div class="position-capacity-head"><h2 id="${componentId}">${title}</h2><time>${date}</time></div>
      <div class="position-capacity-list">${rows}</div>
    </section>`;
  }

  window.PortfolioSnapshot = { load, calculate, calculateDeposit, formatAmount, formatRate, metrics, summarize, capacity };
})();
