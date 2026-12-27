    const {escapeHtml} = TradingUI;

    function renderNextMaturity(snapshot) {
      const output = document.querySelector('#nextMaturity');
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
      const dates = Object.values(snapshot?.cash || {})
        .flatMap(record => Array.isArray(record?.deposits) ? record.deposits : [])
        .map(deposit => deposit?.maturityDate)
        .filter(date => /^\d{4}-\d{2}-\d{2}$/.test(String(date)) && date >= today)
        .sort();
      if (!dates.length) {
        output.innerHTML = '<span>最近到期日期</span><strong>—</strong><small>暂无已录入的未来到期存款</small>';
        return;
      }
      const next = dates[0];
      const [year, month, day] = next.split('-').map(Number);
      const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
      const daysUntil = Math.round((Date.UTC(year, month-1, day) - todayUtc) / 86400000);
      const countdown = daysUntil === 0 ? '今天到期' : `还有 ${daysUntil.toLocaleString('zh-CN')} 天`;
      output.innerHTML = `<span>最近到期日期</span><strong>${next}</strong><small>${countdown}</small>`;
    }

    function renderAllocationDonut(deposits) {
      const container = document.querySelector('#allocationDonut');
      if (!container) return;

      const center = 190;
      const radius = 95;
      const labelRadius = 150;
      const circumference = 2 * Math.PI * radius;
      let offset = 0;

      const segments = deposits.map((deposit, index) => {
        const normalized = deposit.ratio / 100;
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

        const segment = `<circle class="allocation-segment" cx="${center}" cy="${center}" r="${radius}" stroke="${escapeHtml(deposit.color)}" stroke-dasharray="${length.toFixed(3)} ${(circumference - length).toFixed(3)}" stroke-dashoffset="${(-offset).toFixed(3)}" data-cash-link="${index}"><title>${escapeHtml(deposit.name)}定存 ${deposit.ratio}%</title></circle>`;

        const label = `<line class="allocation-label-line" x1="${lineStartX.toFixed(1)}" y1="${lineStartY.toFixed(1)}" x2="${lineEndX.toFixed(1)}" y2="${lineEndY.toFixed(1)}" data-cash-link="${index}"></line><text class="allocation-label" x="${labelX.toFixed(1)}" y="${(labelY - 1).toFixed(1)}" text-anchor="${anchor}" data-cash-link="${index}">${escapeHtml(deposit.name)}</text><text class="allocation-label-value" x="${labelX.toFixed(1)}" y="${(labelY + 11).toFixed(1)}" text-anchor="${anchor}" data-cash-link="${index}">${deposit.ratio}%</text>`;

        offset += length;
        return segment + label;
      }).join('');

      container.innerHTML = `<svg class="allocation-chart" viewBox="0 0 380 380" role="img" aria-label="现金各期限配置占比环形图"><circle class="allocation-track" cx="190" cy="190" r="95"></circle>${segments}</svg>`;

      container.querySelectorAll('[data-cash-link]').forEach(element => {
        element.addEventListener('click', () => {
          const card = document.querySelector(`[data-cash-card="${element.dataset.cashLink}"]`);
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
        const cash = config.cash;
        renderNextMaturity(snapshot);
        document.querySelector('#cashCapacity').innerHTML = PortfolioSnapshot.capacity(config, snapshot, {
          id: 'cashCapacityTitle',
          title: '现金仓位满度',
          ids: ['cash'],
          linked: false
        });
        const money = value => `${AmountPrivacy.html(value.toLocaleString('zh-CN'))} <small>元</small>`;
        document.querySelector('#cashSummary').innerHTML = `<div class="summary-item"><div class="summary-label">现金配置总额</div><div class="summary-value">${money(cash.total)}</div></div>` + cash.deposits.map(deposit => `<div class="summary-item"><div class="summary-label">${escapeHtml(deposit.name)}定存</div><div class="summary-value">${money(cash.total * deposit.ratio / 100)}</div></div>`).join('');
        document.querySelector('#cashGrid').innerHTML = cash.deposits.map((deposit, index) => {
          const targetId = deposit.id;
          const record = snapshot?.cash?.[targetId];
          const termMonths = Math.round(deposit.termYears * 12);
          const duration = termMonths % 12 === 0 ? `${termMonths / 12} 年` : `${termMonths} 个月`;
          const annualRate = Number.isFinite(deposit.annualRate) ? `${deposit.annualRate}%` : '未设定';
          return `<div class="cash-card" data-cash-card="${index}"><div class="cash-card-header"><span class="cash-card-title">${escapeHtml(deposit.name)}定存</span><span class="cash-card-ratio">${deposit.ratio}%</span></div>${PortfolioSnapshot.metrics(record, { unit: 'W', asOf: snapshot?.asOf, label: `${deposit.name}定存持仓快照`, detailHtml: DepositManager.render({scope:'cash',targetId,record,currency:'CNY',termMonths,defaultAnnualRate:deposit.annualRate}) })}<div class="cash-card-meta"><div class="cash-card-meta-row"><span>配置金额</span><b>${AmountPrivacy.html((cash.total * deposit.ratio / 100).toLocaleString('zh-CN'))} 元</b></div><div class="cash-card-meta-row"><span>存款期限</span><b>${duration}</b></div><div class="cash-card-meta-row"><span>默认约定年化</span><b>${annualRate}</b></div><div class="cash-card-meta-row"><span>到期处理</span><b>${escapeHtml(deposit.renewal || '未设置')}</b></div></div></div>`;
        }).join('');
        DepositManager.bind(document.querySelector('#cashGrid'));
        renderAllocationDonut(cash.deposits);
      } catch (error) {
        document.querySelector('#cashGrid').textContent = `${error.message}。请通过本地服务访问并检查 config.json。`;
      }
    }

    initialize();
