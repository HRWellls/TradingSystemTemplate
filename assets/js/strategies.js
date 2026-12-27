    let config;
    let items = [];
    let usdReserves = [];
    let portfolioSnapshot = null;
    const signals = new Map();
    const { escapeHtml, historyRanges } = TradingUI;
    const histories = new Map();
    const listedSecurityStates = new Map();
    const historyStates = new Map();
    const historyRefreshPolls = new Map();
    const holdingsState = new Map();
    const selectedRanges = new Map();
    const expandedDetails = new Set();
    const REQUEST_TIMEOUT_MS = 30000;
    const HISTORY_REFRESH_POLL_MS = 5000;
    const HISTORY_REFRESH_MAX_POLLS = 120;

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

    function historyFreshness(item) {
      if (item.instrumentType === 'listedEtf') {
        const state = listedSecurityStates.get(item.id);
        if (!state) return { label: '读取行情', className: 'refreshing', title: '正在读取上市 ETF 行情' };
        if (state.error) return { label: '行情不可用', className: 'stale', title: state.error };
        const title = `行情日期 ${state.asOf || '未知'} · ${formatSyncTime(state.fetchedAt)}`;
        return state.stale
          ? { label: '缓存行情', className: 'stale', title: state.warning || title }
          : { label: '数据已更新', className: 'fresh', title };
      }
      const state = historyStates.get(item.code);
      const history = histories.get(item.code);
      if (state?.status === 'error') return history
        ? { label: '缓存数据 · 更新失败', className: 'stale', title: state.error }
        : { label: '数据不可用', className: 'stale', title: state.error };
      if (!history) return { label: '读取中', className: 'refreshing', title: '正在读取基金净值数据' };
      const title = `净值日期 ${history.latestDate || history.points?.at(-1)?.date || '未知'} · ${formatSyncTime(history.fetchedAt)}`;
      if (history.cacheStatus === 'demo') return { label: '离线样本', className: 'fresh', title };
      if (history.cacheStatus === 'queued') return { label: '缓存数据 · 等待更新', className: 'refreshing', title };
      if (history.cacheStatus === 'refreshing') return { label: '缓存数据 · 正在更新', className: 'refreshing', title };
      if (history.cacheStatus === 'stale' || history.warning) return { label: '缓存数据 · 更新失败', className: 'stale', title: history.refreshError || history.warning || title };
      return { label: '数据已是最新', className: 'fresh', title };
    }

    function percent(value) { return Number.isFinite(value) ? `${value.toFixed(2)}%` : '待数据'; }
    function money(value) { return `¥${Number(value).toLocaleString('zh-CN',{maximumFractionDigits:0})}`; }
    function privateMoney(value) { return AmountPrivacy.html(money(value)); }
    function dailyUnit(item) { return item.dailyCurrency === 'USD' ? '美元/日' : '元/日'; }
    function reserveCard(item) {
      const record=portfolioSnapshot?.strategies?.[item.id];
      const holding=PortfolioSnapshot.calculate(record).holding;
      const rate=Number(portfolioSnapshot?.exchangeRates?.USD_CNY);
      const converted=typeof holding==='number'&&Number.isFinite(holding)&&Number.isFinite(rate)?PortfolioSnapshot.formatAmount(holding*rate,'W'): '—';
      const annualRate=typeof item.annualRate==='number'&&Number.isFinite(item.annualRate)?`${item.annualRate}%`:'—';
      return `<article class="reserve-card"><div class="title-row"><span class="fund-name">${escapeHtml(item.name)}</span><span class="tag">策略备用金</span><span class="tag risk">美元</span></div><p class="rule">${escapeHtml(item.purpose)}；本金到期前不参与定投，${escapeHtml(item.maturityAction)}。</p>${PortfolioSnapshot.metrics(record,{unit:'K',currency:item.currency,asOf:portfolioSnapshot?.asOf,label:`${item.name}持仓快照`,detailHtml:DepositManager.render({scope:'strategies',targetId:item.id,record,currency:item.currency,termMonths:item.termMonths,defaultAnnualRate:item.annualRate})})}<div class="reserve-facts"><div class="reserve-fact"><span>存款期限</span><b>${item.termMonths}个月</b></div><div class="reserve-fact"><span>默认约定年化</span><b>${annualRate}</b></div><div class="reserve-fact"><span>折合人民币</span><b>${AmountPrivacy.html(converted)}</b></div><div class="reserve-fact"><span>归属额度</span><b>多策略 ${config.portfolioRatioCap}% 上限</b></div></div></article>`;
    }
    function signalFor(item) {
      if (item.enabled === false) return {label: '已停用 · 保留持仓', className: 'watch', disabled: true};
      if (item.instrumentType === 'listedEtf') {
        const status = listedSecurityStates.get(item.id);
        if (!status || status.error) return {label:status?.error||'行情待加载',className:'',pending:true,all:null,currentAmount:0};
        const signal=status.signal||{amount:0,threshold:null,status:'waiting'};
        return {
          label:signal.amount?`${signal.threshold}%档补仓`:`等待 ${item.topups[0][0]}% 回撤`,
          className:signal.amount?'ready':'watch',
          all:Number(status.drawdown),
          currentAmount:Number(signal.amount||0),
          threshold:signal.threshold,
          latestPrice:Number(status.latestPrice),
          peak:Number(status.peak),
          latestDate:status.asOf,
        };
      }
      const signal = signals.get(item.id);
      if (!signal || signal.error) {
        return { label: signal?.error || '行情待加载', className: signal?.error ? 'stale' : '', pending: true };
      }
      return {
        ...signal,
        label: signal.status,
        className: signal.stale ? 'stale' : signal.actions.length ? 'ready' : 'watch',
        dd60: signal.drawdown60,
        dd250: signal.drawdown250,
        all: signal.drawdown,
        rebound: signal.reboundFromLow,
        dcaAmount: signal.currentDcaAmount,
      };
    }

    function ruleText(item) {
      if (item.instrumentType === 'listedEtf') return `按调整收盘价相对历史高点计算回撤；不执行每日或阶梯定投，按配置的回撤档位，单档补仓金额为${item.topups.map(([,amount])=>AmountPrivacy.html(Number(amount).toLocaleString('zh-CN'))).join(' / ')}美元。`;
      if (item.strategy === 'eventBuy') {
        const increase = item.buyAmountMode === 'linear'
          ? `增加 ${privateMoney(item.amountIncrement)}`
          : `乘以 ${item.amountMultiplier}`;
        const daily = item.dcaBaseAmount ? `基础定投 ${privateMoney(item.dcaBaseAmount)} 元/日，随档位增加。` : '';
        return `使用近 ${item.drawdownLookback} 个净值日。回撤超过 ${item.entryDrawdown}% 时提示补仓 ${privateMoney(item.baseBuyAmount)}，每多回撤 ${item.drawdownStep} 个百分点，当前档金额${increase}。${daily}请核对本轮成交记录。`;
      }
      if (item.strategy === 'linearDrawdownDca') return `长期每日定投，基础${AmountPrivacy.html(item.baseAmount)}${dailyUnit(item)}；按累计净值相对历史高点的回撤，每回撤${item.step}%线性增加一档，最高${item.maxMultiple}倍。`;
      if (item.strategy === 'entryDrawdownDca') return `按累计净值相对历史最高点计算：回撤达到${item.entryDrawdown}%开始建仓，基础${AmountPrivacy.html(item.baseAmount)}元/日；此后回撤每增加${item.drawdownStep}个百分点，日投线性增加1倍。`;
      if (item.strategy === 'entryIndexDca') return `以${escapeHtml(item.indexName)}（${item.indexCode}）收盘点位为准：达到${item.entryLevel}点开始建仓，基础${AmountPrivacy.html(item.baseAmount)}元/日；此后指数每下跌${item.stepPoints}点，日投线性增加1倍。`;
      if (item.strategy === 'smileCurveSwing') {
        const rules=item.takeProfitLevels||[];
        const firstRule=rules[0];
        const step=rules.length>1?rules[1].level-rules[0].level:null;
        const regularLadder=rules.length>1&&rules.every((rule,index)=>rule.portion===firstRule.portion&&(index===0||rule.level-rules[index-1].level===step));
        const takeProfitText=regularLadder?'从'+firstRule.level+'点开始，每涨'+step+'点止盈'+firstRule.portion+'%，共'+rules.length+'档，累计'+(rules.reduce((sum,rule)=>sum+rule.portion,0))+'%': '按配置的固定点位分批止盈';
        const indexName=escapeHtml(item.indexName || item.shortName);
        const capText=item.maxMultiple==null?'':'，最高'+item.maxMultiple+'倍';
        return '以'+indexName+'收盘点位为准：'+(item.entryInclusive?'达到或低于':'低于')+item.entryLevel+'点启动，基础'+AmountPrivacy.html(item.baseAmount)+'元/日；相对'+item.entryLevel+'点每下跌'+item.stepPercent+(item.stepMode==='points'?'点':'%')+'，日投线性增加'+AmountPrivacy.html(item.baseAmount)+'元'+capText+'。'+takeProfitText+'。';
      }
      return '策略规则待配置。';
    }

    function card(item) {
      const s=signalFor(item); const history=histories.get(item.code); const latest=history?.points?.at(-1);
      const freshness=historyFreshness(item);
      const currentAmount = s.currentAmount || 0;
      const decisionAmount=s.disabled?'已停用':s.pending?'计算中…':item.instrumentType==='listedEtf'?(currentAmount?`补仓 ${AmountPrivacy.html(Number(currentAmount).toLocaleString('zh-CN'))} 美元`:'暂不补仓'):s.uninvested?'等待回撤':item.strategy==='eventBuy'?(item.dcaBaseAmount?`定投 ${AmountPrivacy.html(Number(s.dcaAmount).toLocaleString('zh-CN'))} 元/日 · 补仓 ${AmountPrivacy.html(Number(currentAmount).toLocaleString('zh-CN'))} 元`:`补仓 ${AmountPrivacy.html(Number(currentAmount).toLocaleString('zh-CN'))} 元`):s.takingProfit?`止盈档位 ${s.takeProfitPortion}%${s.cumulativeTakeProfitPortion ? ` · 累计 ${s.cumulativeTakeProfitPortion}%` : ''}${s.takeProfitNeedsReview ? ' · 持仓待核对' : ''}`:s.dcaStopped?'暂停定投':s.topup?`定投 ${AmountPrivacy.html(currentAmount)} ${dailyUnit(item)} · 补仓 ${AmountPrivacy.html(s.topup.amount)} ${s.topup.currency === 'USD' ? '美元' : '元'}`:currentAmount===0?'等待回撤':`定投 ${AmountPrivacy.html(Number(currentAmount).toLocaleString('zh-CN'))} ${dailyUnit(item)}`;
      const decisionNote=s.disabled?'保留持仓估值':s.pending?escapeHtml(s.label):item.instrumentType==='listedEtf'?`距历史高点回撤 ${percent(s.all)} · ${escapeHtml(s.label)}`:s.uninvested?'当前持仓为 0 · 等待回撤':item.strategy==='eventBuy'?escapeHtml(s.label):s.takingProfit?(item.strategy==='smileCurveSwing'?`${escapeHtml(item.indexCode==='HSTECH'?'HSTECH':item.shortName)} ${Number(s.indexClose).toLocaleString('zh-CN',{maximumFractionDigits:2})} 点 · ${escapeHtml(s.label)}`:escapeHtml(s.label)):s.dcaStopped?`距最低点反弹 ${percent(s.rebound)} · ${escapeHtml(s.label)}`:item.strategy==='entryIndexDca'?`${escapeHtml(item.indexName)} ${Number(s.indexClose).toLocaleString('zh-CN',{maximumFractionDigits:2})} 点 · ${escapeHtml(s.label)}`:item.strategy==='entryDrawdownDca'?`距历史最高点回撤 ${percent(s.all)} · ${escapeHtml(s.label)}`:`基础 ${AmountPrivacy.html(item.baseAmount)} ${dailyUnit(item)} · ${escapeHtml(s.label)}`;
      const expanded=expandedDetails.has(item.id);
      const historyPanel=`<div id="history-${item.id}"></div>`;
      const listedPlan=item.instrumentType==='listedEtf'?`<div class="topup-list">${item.topups.map(([drawdown,amount])=>`<div class="topup-row ${s.threshold===drawdown?'is-active':''}"><span>回撤 ${drawdown}%</span><b>补仓 ${AmountPrivacy.html(Number(amount).toLocaleString('zh-CN'))} 美元</b></div>`).join('')}</div>`:'';
      const listedQuote=item.instrumentType==='listedEtf'?`<div class="details-matrix"><section class="holdings"><h3 class="holdings-title">${escapeHtml(item.shortName)}回撤加仓阶梯</h3>${listedPlan}</section><section class="holdings"><h3 class="holdings-title">${escapeHtml(item.shortName)}行情</h3><div class="detail-meta"><span>现价 ${Number.isFinite(s.latestPrice)?AmountPrivacy.html(`$${s.latestPrice.toFixed(2)}`):'待数据'}</span><span>历史峰值 ${Number.isFinite(s.peak)?AmountPrivacy.html(`$${s.peak.toFixed(2)}`):'待数据'}</span></div></section></div>`:'';
      const detailContent=item.instrumentType==='listedEtf'?listedQuote:item.showHoldings === false?historyPanel:`<div class="details-matrix"><section class="holdings" id="holdings-${item.id}" aria-label="${escapeHtml(item.name)}最新公开持仓"></section>${historyPanel}</div>`;
      const swingFacts=item.instrumentType==='listedEtf'?`<div class="fact"><span>距历史高点回撤</span><b>${percent(s.all)}</b></div><div class="fact"><span>股票现价</span><b>${Number.isFinite(s.latestPrice)?AmountPrivacy.html(`$${s.latestPrice.toFixed(2)}`):'待数据'}</b></div>`:item.strategy==='entryIndexDca'?`<div class="fact"><span>${escapeHtml(item.indexName)}点位</span><b>${Number.isFinite(s.indexClose)?s.indexClose.toLocaleString('zh-CN',{maximumFractionDigits:2}):'待数据'}</b></div><div class="fact"><span>指数代码</span><b>${item.indexCode}</b></div>`:item.strategy==='entryDrawdownDca'?`<div class="fact"><span>距历史最高点回撤</span><b>${percent(s.all)}</b></div><div class="fact"><span>近250净值日回撤</span><b>${percent(s.dd250)}</b></div>`:`<div class="fact"><span>近60净值日回撤</span><b>${percent(s.dd60)}</b></div><div class="fact"><span>近250净值日回撤</span><b>${percent(s.dd250)}</b></div>`;
      const dateLabel=item.instrumentType==='listedEtf'?'行情日期':'最新净值日期';
      const limit = Number.isFinite(item.positionLimit)
        ? `<div class="fact"><span>成分仓位上限</span><b>${AmountPrivacy.html(PortfolioSnapshot.formatAmount(item.positionLimit, 'K'))} 元</b></div>` : '';
      return `<article class="card" data-card="${item.id}"><div class="card-main"><div class="card-head"><div><div class="title-row"><span class="fund-name">${escapeHtml(item.name)}</span><span class="code">${item.code}</span><span class="tag">${escapeHtml(item.type)}</span>${(item.riskTags||[]).map(t=>`<span class="tag risk">${escapeHtml(t)}</span>`).join('')}<span class="strategy-data-status ${freshness.className}" title="${escapeHtml(freshness.title)}">${freshness.label}</span></div><p class="rule">${ruleText(item)}</p></div><div class="card-side"><button class="view-button" type="button" data-toggle="${item.id}" aria-controls="details-${item.id}" aria-expanded="${expanded}">${expanded?'收起':'详情'}</button><div class="decision"><strong>${decisionAmount}</strong><span>${decisionNote}</span></div></div></div>${PortfolioSnapshot.metrics(portfolioSnapshot?.strategies?.[item.id], { unit: 'K', currency: item.currency||item.dailyCurrency, asOf: portfolioSnapshot?.asOf, label: `${item.name}持仓快照`, detailHtml: PositionManager.render({scope:'strategies',targetId:item.id,record:portfolioSnapshot?.strategies?.[item.id],currency:item.currency||item.dailyCurrency,outerExpanded:expanded}) })}<div class="facts">${swingFacts}${limit}<div class="fact"><span>${dateLabel}</span><b>${s.latestDate||latest?.date||'待数据'}</b></div>${s.execution?.indexClose != null ? `<div class="fact"><span>指数行情日期</span><b>${s.execution.date || "待数据"}</b></div>` : ""}<div class="fact"><span>执行状态</span><b>${escapeHtml(s.label)}${s.stale ? " · 缓存信号" : ""}</b></div></div></div><div class="details" id="details-${item.id}" ${expanded?'':'hidden'}>${detailContent}</div></article>`;
    }

    function render() {
      const long=items.filter(i=>i.group==='longTerm'); const swing=items.filter(i=>i.group==='swingOpportunity');
      document.querySelector('#app').innerHTML=`<section class="section"><div class="section-head"><h2>长期配置</h2></div><div class="list">${long.map(card).join('')}</div></section><section class="section"><div class="section-head"><h2>波段机会</h2></div><div class="list">${swing.map(card).join('')}</div></section>`;
      document.querySelectorAll('[data-toggle]').forEach(b=>b.addEventListener('click',()=>toggleDetails(b.dataset.toggle)));
      PositionManager.bind(document.querySelector('#app'));
      expandedDetails.forEach(id=>{renderHistoryDetails(id);renderHoldingsDetails(id);});
    }

    function renderReserves() {
      const target=document.querySelector('#reserveApp');
      const now=new Date();
      const today=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
      const dates=usdReserves.flatMap(item=>portfolioSnapshot?.strategies?.[item.id]?.deposits||[]).map(deposit=>deposit?.maturityDate).filter(date=>/^\d{4}-\d{2}-\d{2}$/.test(String(date))&&date>=today).sort();
      let nextMaturity='<span>最近到期日期</span><strong>—</strong><small>暂无已录入的未来到期存款</small>';
      if(dates.length){const next=dates[0];const [year,month,day]=next.split('-').map(Number);const todayUtc=Date.UTC(now.getFullYear(),now.getMonth(),now.getDate());const daysUntil=Math.round((Date.UTC(year,month-1,day)-todayUtc)/86400000);const countdown=daysUntil===0?'今天到期':`还有 ${daysUntil.toLocaleString('zh-CN')} 天`;nextMaturity=`<span>最近到期日期</span><strong>${next}</strong><small>${countdown}</small>`;}
      target.innerHTML=`<section class="section"><div class="section-head"><div><h2>美元策略备用金</h2><div class="reserve-next-maturity">${nextMaturity}</div></div><p>按3、6、9、12个月分期限暂存；每笔按约定年化和名义期限估算收益及到期金额。</p></div><div class="reserve-grid">${usdReserves.map(reserveCard).join('')}</div></section>`;
      DepositManager.bind(target);
    }

    function subtractMonths(dateText,months) { const [y,m,d]=dateText.split('-').map(Number);const index=y*12+m-1-months;const year=Math.floor(index/12),month=index-year*12;const last=new Date(Date.UTC(year,month+1,0)).getUTCDate();return `${year}-${String(month+1).padStart(2,'0')}-${String(Math.min(d,last)).padStart(2,'0')}`; }
    function validHistoryPoints(history) { return (history?.points||[]).filter(p=>p.date&&Number.isFinite(Number(p.accumulatedNav??p.nav))).map(p=>({...p,chartValue:Number(p.accumulatedNav??p.nav)})).sort((a,b)=>a.date.localeCompare(b.date)); }
    function availableRanges(points) { if(!points.length)return [];const first=points[0].date,last=points.at(-1).date;return historyRanges.filter(([, ,months])=>months===null||first<=subtractMonths(last,months)); }
    function filteredPoints(points,range) { const found=historyRanges.find(([key])=>key===range);if(!found||found[2]===null)return points;const cutoff=subtractMonths(points.at(-1).date,found[2]);return points.filter(p=>p.date>=cutoff); }
    function maximumDrawdown(points) { let peak=0,drawdownPeak=0,trough=0,rate=0;points.forEach((p,i)=>{if(p.chartValue>points[peak].chartValue)peak=i;const current=(p.chartValue/points[peak].chartValue-1)*100;if(current<rate){rate=current;drawdownPeak=peak;trough=i;}});if(rate===0)return {rate:0,recovery:'0 天',peakIndex:0,troughIndex:0};const recovery=points.findIndex((p,i)=>i>trough&&p.chartValue>=points[drawdownPeak].chartValue);if(recovery<0)return {rate,recovery:'修复中',peakIndex:drawdownPeak,troughIndex:trough};const days=Math.round((new Date(`${points[recovery].date}T00:00:00`)-new Date(`${points[trough].date}T00:00:00`))/86400000);return {rate,recovery:`${days} 天`,peakIndex:drawdownPeak,troughIndex:trough}; }
    function chartSvg(points) {
      if(points.length<2) return '<p class="error">该时间范围内没有足够的历史净值。</p>';
      const base=points[0].chartValue;const values=points.map(p=>(p.chartValue/base-1)*100);let min=Math.min(...values),max=Math.max(...values);const margin=Math.max((max-min)*.08,.25);min-=margin;max+=margin;const w=720,h=250,left=52,right=706,top=16,bottom=216;
      const coords=values.map((v,i)=>[left+i/(values.length-1)*(right-left),top+(max-v)/(max-min)*(bottom-top)]);const line=coords.map((p,i)=>`${i?'L':'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');const zeroY=top+(max-0)/(max-min)*(bottom-top);const area=`${line} L${right},${Math.min(bottom,Math.max(top,zeroY)).toFixed(1)} L${left},${Math.min(bottom,Math.max(top,zeroY)).toFixed(1)} Z`;const dd=maximumDrawdown(points);const drawdownLine=dd.troughIndex>dd.peakIndex?coords.slice(dd.peakIndex,dd.troughIndex+1).map((p,i)=>`${i?'L':'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' '):'';
      return `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="基金区间累计收益走势，最大回撤区段以深紫色标记"><line class="chart-axis" x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}"/><path class="chart-area" d="${area}"/><path class="chart-line" d="${line}"/>${drawdownLine?`<path class="chart-drawdown" d="${drawdownLine}"/>`:''}<text x="${left}" y="240" fill="#68716c" font-size="9">${points[0].date}</text><text x="${right}" y="240" text-anchor="end" fill="#68716c" font-size="9">${points.at(-1).date}</text></svg>`;
    }
    function renderHistoryDetails(id) {
      const item=items.find(i=>i.id===id),history=histories.get(item.code),panel=document.querySelector(`#history-${id}`);if(!panel)return;
      if(!history){panel.innerHTML='<p class="error">历史净值尚不可用，请预热后重试。</p>';return;}
      const all=validHistoryPoints(history),ranges=availableRanges(all);let range=selectedRanges.get(id)||'1y';if(!ranges.some(([key])=>key===range))range='all';selectedRanges.set(id,range);const points=filteredPoints(all,range);if(points.length<2){panel.innerHTML='<p class="error">该时间范围内没有足够的历史净值。</p>';return;}
      const values=points.map(p=>p.chartValue),first=values[0],last=values.at(-1),returnRate=(last/first-1)*100,low=values.indexOf(Math.min(...values)),high=values.indexOf(Math.max(...values)),dd=maximumDrawdown(points),returnClass=returnRate>0?'positive':returnRate<0?'negative':'';
      const freshness=historyFreshness(item);
      panel.innerHTML=`<div class="history-head"><div class="history-title-row"><h3 class="history-title">历史净值走势</h3><div class="range-control" aria-label="走势图时间范围">${ranges.map(([key,label])=>`<button type="button" class="range-button ${key===range?'active':''}" data-range="${key}" aria-pressed="${key===range}">${label}</button>`).join('')}</div></div></div><div class="history-body">${chartSvg(points)}<div class="history-stats"><div class="history-stat"><span>区间收益</span><strong class="${returnClass}">${percent(returnRate)}</strong></div><div class="history-stat"><span>最大回撤</span><strong class="negative">${percent(dd.rate)}</strong></div><div class="history-stat"><span>最大回撤修复时间</span><strong>${dd.recovery}</strong></div><div class="history-stat"><span>区间最高点日期</span><strong>${points[high].date}</strong></div><div class="history-stat"><span>区间最低点日期</span><strong>${points[low].date}</strong></div></div></div><div class="history-source">净值日期 ${points.at(-1).date} · ${formatSyncTime(history.fetchedAt)} · <span class="history-freshness ${freshness.className}">${freshness.label}</span> · 数据来源 ${escapeHtml(history.source)}</div>`;
      panel.querySelectorAll('[data-range]').forEach(button=>button.addEventListener('click',()=>{selectedRanges.set(id,button.dataset.range);renderHistoryDetails(id);}));
    }
    function toggleDetails(id) {
      if(expandedDetails.has(id))expandedDetails.delete(id);else expandedDetails.add(id);
      render();
      const item=items.find(i=>i.id===id);
      if(expandedDetails.has(id)&&item.instrumentType!=='listedEtf'&&item.showHoldings !== false&&!holdingsState.has(id))loadHoldings(item);
    }

    function renderHoldingsDetails(id) {
      const target=document.querySelector(`#holdings-${id}`);if(!target)return;
      const state=holdingsState.get(id);
      if(!state){target.innerHTML='<h3 class="holdings-title">最新公开持仓</h3><p>等待加载最新公开持仓…</p>';return;}
      if(state.status==='loading'){target.innerHTML='<h3 class="holdings-title">最新公开持仓</h3><p>正在加载最新公开持仓…</p>';return;}
      if(state.status==='error'){target.innerHTML=`<h3 class="holdings-title">最新公开持仓</h3><p class="error">${escapeHtml(state.error)}</p>`;return;}
      const d=state.data,rows=d.rows||[];
      target.innerHTML=`<h3 class="holdings-title">最新公开持仓</h3><div class="detail-meta"><span>${escapeHtml(d.reportPeriod)}</span><span>${escapeHtml(d.source)}</span></div>${rows.length?`<table><thead><tr><th>持仓名称</th><th>占净值</th></tr></thead><tbody>${rows.map(x=>`<tr><td>${escapeHtml(x.name)}</td><td>${Number(x.ratio).toFixed(2)}%</td></tr>`).join('')}</tbody></table>`:'<p>该基金暂无可展示的公开持仓。</p>'}`;
    }

    async function loadHoldings(item) {
      holdingsState.set(item.id,{status:'loading'});renderHoldingsDetails(item.id);
      try{const r=await fetch(`/api/funds/${item.code}/holdings`);const d=await r.json();if(!r.ok)throw new Error(d.detail||d.error);holdingsState.set(item.id,{status:'ready',data:d});}
      catch(e){holdingsState.set(item.id,{status:'error',error:e.message||'公开持仓加载失败'});}
      renderHoldingsDetails(item.id);
    }

    function scheduleHistoryRefreshPoll(item, payload) {
      if (!['queued','refreshing'].includes(payload.cacheStatus)) {
        historyRefreshPolls.delete(item.id);
        return;
      }
      const attempts=(historyRefreshPolls.get(item.id)||0)+1;
      historyRefreshPolls.set(item.id,attempts);
      if(attempts>HISTORY_REFRESH_MAX_POLLS){
        historyRefreshPolls.delete(item.id);
        histories.set(item.code,{...payload,cacheStatus:'stale',refreshError:'后台更新等待超过 10 分钟，请重新加载后重试'});
        render();
        return;
      }
      setTimeout(async()=>{
        try{
          const r=await fetchWithTimeout(`/api/funds/${item.code}/history?scope=strategies&component=${item.id}`);const d=await r.json();
          if(!r.ok)throw new Error(d.detail||d.error||'基金净值加载失败');
          signals.set(item.id,d.signal);
          histories.set(item.code,d);historyStates.set(item.code,{status:'ready'});render();scheduleHistoryRefreshPoll(item,d);
        }catch(error){historyRefreshPolls.delete(item.id);historyStates.set(item.code,{status:'error',error:error.message||'基金净值加载失败'});render();}
      },HISTORY_REFRESH_POLL_MS);
    }

    async function loadHistory(item) {
      historyStates.set(item.code,{status:'loading'});render();
      try{
        const r=await fetchWithTimeout(`/api/funds/${item.code}/history?scope=strategies&component=${item.id}`);const d=await r.json();
        if(!r.ok)throw new Error(d.detail||d.error||'基金净值加载失败');
        signals.set(item.id,d.signal);
        histories.set(item.code,d);historyStates.set(item.code,{status:'ready'});render();scheduleHistoryRefreshPoll(item,d);
      }catch(error){historyStates.set(item.code,{status:'error',error:error.message||'基金净值加载失败'});render();}
    }
    async function loadListedSecurityStatus(item) {
      try {
        const r=await fetch(`/api/securities/${item.market.toLowerCase()}/${item.symbol}/status?scope=strategies&component=${item.id}`,{cache:'no-store'});
        const d=await r.json();
        if(!r.ok)throw new Error(d.detail||d.error||'上市 ETF 行情加载失败');
        listedSecurityStates.set(item.id,d);
      } catch(error) {
        listedSecurityStates.set(item.id,{error:error.message||'上市 ETF 行情加载失败'});
      }
      render();
    }
    async function initialize() {
      const [response,snapshot]=await Promise.all([fetch('/api/config',{cache:'no-store'}),PortfolioSnapshot.load()]); if(!response.ok)throw new Error('统一配置加载失败'); const fullConfig=await response.json(); config=fullConfig.multiStrategy; items=config.items; document.querySelector('#strategyAllocation').textContent = `共享额度占总组合 ${config.portfolioRatioCap}%`; usdReserves=config.usdReserves||[]; portfolioSnapshot=snapshot;
      const restoredPositionTarget=PositionManager.pendingTarget('strategies');if(restoredPositionTarget)expandedDetails.add(restoredPositionTarget);
      document.querySelector('#strategyCapacity').innerHTML=PortfolioSnapshot.capacity(fullConfig,snapshot,{id:'strategyCapacityTitle',title:'多策略仓位满度',ids:['strategies'],linked:false});
      render();renderReserves();items.filter(item=>item.instrumentType==='listedEtf').forEach(loadListedSecurityStatus);items.filter(item=>item.instrumentType!=='listedEtf').forEach(loadHistory);
    }
    initialize().catch(e=>{document.querySelector('#app').innerHTML=`<p class="error">${escapeHtml(e.message)}。请通过本地服务访问并检查 config.json。</p>`;});
