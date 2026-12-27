import {buildCashDraft, buildFundDraft, fundEntries, fundGroups, redistributeWeights, sameConfiguration} from './config-funds.js?v=3';

const $ = id => document.getElementById(id);
const form = $('configForm');
const fields = $('configFields');
const editor = $('configText');
const status = $('configStatus');
const saveButton = $('save');
const preview = $('preview');
const currencies = [['CNY', '人民币'], ['USD', '美元']];

let source;
let draft;
let activeMode = 'fund';
let section = 'portfolio';
let rule = '';
let draftPreview;
let requestVersion = 0;
let weightInputs = [];
let strategyInputs = [];

const daily = [['baseAmount', '基础日投金额'], ['dailyCurrency', '日投币种', currencies]];
const cap = ['maxMultiple', '倍率上限', 'integer'];
const topups = ['topups', '补仓档位（回撤 %，金额，每行一档）', 'topups'];
const indexFields = [['indexCode', '执行指数代码', 'text'], ['indexName', '指数名称', 'optionalText'], ['entryLevel', '入场点位']];
const strategies = {
  linearDrawdownDca: {label: '历史回撤定投', fields: [...daily, ['step', '回撤步长 (%)'], cap, topups]},
  entryDrawdownDca: {label: '门槛回撤定投', fields: [...daily, ['entryDrawdown', '启动回撤 (%)'],
    ['drawdownStep', '回撤步长 (%)'], cap, topups]},
  eventBuy: {label: '回撤事件补仓', fields: [['drawdownLookback', '回看净值日数', 'integer'],
    ['entryDrawdown', '首档回撤 (%)'], ['drawdownStep', '回撤步长 (%)'], ['baseBuyAmount', '首档补仓金额 (元)'],
    ['buyAmountMode', '金额递增方式', [['linear', '每档增加'], ['exponential', '每档乘以']]],
    ['amountIncrement', '每档增加金额 (元)'], ['amountMultiplier', '每档金额倍率'],
    ['dcaBaseAmount', '基础日投金额 (元，可选)', 'optional']]},
  smileCurveSwing: {label: '指数点位定投与止盈', fields: [...indexFields, ...daily,
    ['stepMode', '步长单位', [['points', '点'], ['percent', '%']]], ['stepPercent', '下跌步长'],
    ['entryInclusive', '达到入场点位时启动', 'check'], ['maxMultiple', '倍率上限（可选）', 'optionalInteger'],
    ['takeProfitLevels', '止盈档位（点位，比例 %，每行一档）', 'takeProfitLevels']]},
  entryIndexDca: {label: '指数点位建仓', fields: [...indexFields, ...daily, ['stepPoints', '下跌步长（点）']]},
  swingDrawdownDca: {label: '锚点回撤波段定投', fields: [...daily,
    ['drawdownAnchorDate', '回撤锚点日期', 'date'], ['step', '回撤步长 (%)'], cap,
    ['stopDcaReboundFromLow', '停止日投的反弹幅度 (%)'], ['positionRange', '持仓范围（下限，上限）', 'range'],
    ['takeProfitLevels', '收益率止盈（收益率 %，比例 %，每行一档）', 'returnLevels']]},
  drawdownTopupOnly: {label: '上市 ETF 回撤补仓', fields: [topups]},
};

function option(label, value) {
  return new Option(label, value);
}

function setOptions(select, choices, current) {
  select.replaceChildren(...choices.map(([value, label]) => option(label, value)));
  if (choices.some(([value]) => value === current)) select.value = current;
}

function labelField(caption, input) {
  const label = document.createElement('label');
  label.append(caption, input);
  return label;
}

function invalidatePreview() {
  requestVersion++;
  if (draftPreview || status.textContent === '正在验证配置…') status.textContent = '';
  draftPreview = undefined;
  saveButton.disabled = true;
  preview.hidden = true;
}

function setMode() {
  for (const mode of ['fund', 'cash', 'advanced']) {
    $(`${mode}Fields`).hidden = $(`${mode}Fields`).disabled = mode !== activeMode;
  }
}

function storeSection() {
  const value = JSON.parse(editor.value);
  if (section === 'strategies' && rule) draft.strategies[rule] = value;
  else draft[section] = value;
}

function displaySection() {
  const inStrategies = section === 'strategies';
  $('ruleLabel').hidden = !inStrategies;
  setOptions($('rule'), [['', '全部策略实例'], ...Object.entries(draft.strategies)
    .map(([id, data]) => [id, `${id} · ${strategies[data.strategy]?.label || data.strategy}`])], rule);
  editor.value = JSON.stringify(inStrategies && rule ? draft.strategies[rule] : draft[section], null, 2);
}

function changeSection(event) {
  try {
    storeSection();
    section = $('section').value;
    rule = event.target === $('rule') ? $('rule').value : '';
    displaySection();
    invalidatePreview();
  } catch (error) {
    status.textContent = `配置 JSON 无效。请先修正当前分区。 ${error.message}`;
    $('section').value = section;
    $('rule').value = rule;
  }
}

function selectedFund() {
  return fundEntries(draft, $('fundGroup').value).find(entry => entry.item.id === $('fundComponent').value);
}

function instrumentName(instrument, fallback) {
  return instrument ? `${instrument.name} · ${instrument.code || instrument.symbol}` : fallback;
}

function displayFundChoices() {
  const entries = fundEntries(draft, $('fundGroup').value);
  setOptions($('fundComponent'), [['', '新增标的'], ...entries.map(({item}) => [
    item.id, `${instrumentName(draft.instruments[item.instrumentId], item.id)}${item.enabled === false ? '（已停用）' : ''}`,
  ])]);
  displayFund();
}

function populateIdentity(identity = {}) {
  $('fundType').value = identity.instrumentType || 'mutualFund';
  $('fundCode').value = identity.symbol || identity.code || '';
  $('fundName').value = identity.name || '';
  $('fundCurrency').value = identity.currency || 'CNY';
}

function syncInstrumentFields() {
  const group = $('fundGroup').value;
  const listedSupported = group === 'stocks' || group === 'strategies';
  $('fundType').querySelector('[value=listedEtf]').disabled = !listedSupported;
  if (!listedSupported) $('fundType').value = 'mutualFund';
  const listed = $('fundType').value === 'listedEtf';
  $('fundCodeLabel').textContent = listed ? '美股 ETF 代码' : '基金代码';
  $('fundCode').pattern = listed ? '[A-Za-z][A-Za-z0-9.\\-]{0,9}' : '[0-9]{6}';
  $('fundCode').inputMode = listed ? 'text' : 'numeric';
  $('fundCurrency').disabled = listed || !listedSupported;
  if ($('fundCurrency').disabled) $('fundCurrency').value = listed ? 'USD' : 'CNY';
  $('currencyLabel').hidden = $('fundCurrency').disabled;
  $('strategySection').hidden = !listedSupported;

  const current = $('strategyType').value;
  const choices = listed ? ['drawdownTopupOnly']
    : group === 'stocks' ? ['linearDrawdownDca', 'entryDrawdownDca']
      : Object.keys(strategies).filter(type => type !== 'drawdownTopupOnly');
  setOptions($('strategyType'), choices.map(type => [type, strategies[type].label]), current);
  if (!listedSupported) $('strategyFields').replaceChildren();
  return current === $('strategyType').value;
}

function displayFund() {
  const group = $('fundGroup').value;
  const entry = selectedFund();
  const item = entry?.item;
  const identity = draft.instruments[item?.instrumentId];
  const allowed = ([, instrument]) => group === 'stocks' || group === 'strategies'
    || (instrument.instrumentType !== 'listedEtf' && (instrument.currency || 'CNY') === 'CNY');
  setOptions($('instrumentChoice'), [['', '手动填写'], ...Object.entries(draft.instruments)
    .filter(allowed).map(([id, instrument]) => [id, instrumentName(instrument, id)])], item?.instrumentId);
  populateIdentity(identity);
  $('fundEnabled').checked = item?.enabled !== false;
  $('regionLabel').hidden = group !== 'stocks';
  $('fundRegion').value = item?.region || '';
  $('categoryLabel').hidden = group !== 'bonds';
  setOptions($('fundCategory'), draft.bonds.categories.map(category => [category.id, category.title]), entry?.categoryId);
  $('strategyGroupLabel').hidden = group !== 'strategies';
  $('fundStrategyGroup').value = item?.group || 'longTerm';
  syncInstrumentFields();
  const existingStrategy = draft.strategies[item?.strategyId];
  if (existingStrategy) $('strategyType').value = existingStrategy.strategy;
  displayStrategyChoices(item?.strategyId);
  displayWeights();
}

function displayWeights() {
  const group = $('fundGroup').value;
  const field = fundGroups[group].weight;
  $('weightSection').hidden = !field;
  const selected = selectedFund()?.item;
  const entries = fundEntries(draft, group);
  const other = entries.filter(({item}) => item.id !== selected?.id && item.enabled !== false);
  const ownInput = $('fundWeight');
  ownInput.value = selected?.[field] ?? (other.length ? 0 : 100);
  ownInput.disabled = !$('fundEnabled').checked || !field;
  ownInput.required = Boolean(field);
  weightInputs = field ? other.map(({item}) => {
    const input = document.createElement('input');
    Object.assign(input, {type: 'number', min: 0, max: 100, step: 'any', required: true, value: item[field]});
    const caption = instrumentName(draft.instruments[item.instrumentId], item.id);
    return [item, input, labelField(caption, input)];
  }) : [];
  $('weightRows').replaceChildren(...weightInputs.map(([, , label]) => label));
  $('otherWeights').hidden = !weightInputs.length;
  $('redistribute').hidden = !weightInputs.length;
  updateWeightTotal();
}

function updateWeightTotal() {
  const own = $('fundEnabled').checked ? $('fundWeight').valueAsNumber : 0;
  const total = weightInputs.reduce((sum, [, input]) => sum + input.valueAsNumber, own);
  $('weightTotal').textContent = Number.isFinite(total) ? `合计 ${Number(total.toFixed(8))}% / 100%` : '请填写权重';
  $('weightTotal').classList.toggle('needs-weight', !(Math.abs(total - 100) < 1e-8));
}

function displayStrategyChoices(current) {
  const type = $('strategyType').value;
  const choices = Object.entries(draft.strategies).filter(([, data]) => data.strategy === type);
  setOptions($('strategyChoice'), [['', '自定义参数'], ...choices.map(([id]) => {
    const usedBy = Object.keys(fundGroups).flatMap(group => fundEntries(draft, group))
      .find(({item}) => item.strategyId === id);
    const name = usedBy && draft.instruments[usedBy.item.instrumentId]?.name;
    return [id, name ? `${name} · ${id}` : id];
  })], current);
  displayStrategyFields();
}

function ruleDisplayValue(template, key, type) {
  const alternate = {baseAmount: 'dailyAmount', entryDrawdown: 'startDrawdown', drawdownStep: 'step'};
  const defaults = {dailyCurrency: $('fundCurrency').value, stepMode: 'percent', buyAmountMode: 'linear'};
  const value = template[key] ?? template[alternate[key]] ?? defaults[key] ?? '';
  if (type === 'topups' && Array.isArray(value)) return value.map(row => row.join(', ')).join('\n');
  if (type === 'takeProfitLevels' && Array.isArray(value)) {
    return value.map(({level, portion}) => `${level}, ${portion}`).join('\n');
  }
  if (type === 'returnLevels' && Array.isArray(value)) {
    return value.map(({returnRate, portion}) => `${returnRate}, ${portion}`).join('\n');
  }
  if (type === 'range' && Array.isArray(value)) return value.join(', ');
  return value;
}

function displayStrategyFields() {
  const type = $('strategyType').value;
  const template = draft.strategies[$('strategyChoice').value] || {};
  const definitions = $('strategySection').hidden ? [] : strategies[type]?.fields || [];
  strategyInputs = definitions.map(([key, caption, fieldType = 'number']) => {
    let input;
    if (Array.isArray(fieldType)) {
      input = document.createElement('select');
      setOptions(input, fieldType);
    } else if (['topups', 'takeProfitLevels', 'returnLevels'].includes(fieldType)) {
      input = document.createElement('textarea');
      input.rows = 3;
    } else {
      input = document.createElement('input');
      if (fieldType === 'check') input.type = 'checkbox';
      else if (fieldType === 'date') input.type = 'date';
      else if (['text', 'optionalText', 'range'].includes(fieldType)) input.type = 'text';
      else {
        input.type = 'number';
        input.step = ['integer', 'optionalInteger'].includes(fieldType) ? 1 : 'any';
        input.min = 0.00000001;
        if (input.step === '1') input.min = 1;
      }
    }
    input.name = key;
    const value = ruleDisplayValue(template, key, fieldType);
    if (input.type === 'checkbox') input.checked = Boolean(value);
    else input.value = value;
    const label = labelField(caption, input);
    if (input.tagName === 'TEXTAREA') label.classList.add('wide-field');
    if (input.type === 'checkbox') label.classList.add('config-check');
    let required = !['check', 'optionalText', 'optional', 'optionalInteger', 'topups', 'takeProfitLevels'].includes(fieldType);
    if (key === 'maxMultiple' && type === 'entryDrawdownDca' && $('fundGroup').value !== 'stocks') required = false;
    if (key === 'indexName' && type === 'entryIndexDca') required = true;
    if (key === 'topups' && type === 'drawdownTopupOnly') required = true;
    input.required = required;
    return {key, type: fieldType, input, label, initial: input.type === 'checkbox' ? input.checked : input.value};
  });
  $('strategyFields').replaceChildren(...strategyInputs.map(({label}) => label));
  syncEventAmountFields();
}

function syncEventAmountFields() {
  const mode = strategyInputs.find(({key}) => key === 'buyAmountMode')?.input.value;
  for (const {key, input, label} of strategyInputs) {
    if (key === 'amountIncrement') label.hidden = input.disabled = mode !== 'linear';
    if (key === 'amountMultiplier') label.hidden = input.disabled = mode !== 'exponential';
  }
}

function parsePairs(value, label) {
  return value.split('\n').filter(line => line.trim()).map((line, index) => {
    const columns = line.trim().split(/\s*[,，]\s*|\s+/);
    const pair = columns.map(item => Number(item.replace(/k$/i, '') || NaN) * (/k$/i.test(item) ? 1000 : 1));
    if (pair.length !== 2 || pair.some(number => !Number.isFinite(number))) {
      throw new Error(`${label}的第 ${index + 1} 行应填写两个数字。`);
    }
    return pair;
  });
}

function strategyFieldValue({input, key, type, label}) {
  if (input.type === 'checkbox') return input.checked;
  const value = input.value.trim();
  if (!value) return undefined;
  if (type === 'topups') return parsePairs(value, label.firstChild.textContent);
  if (type === 'takeProfitLevels') return parsePairs(value, '止盈档位').map(([level, portion]) => ({level, portion}));
  if (type === 'returnLevels') return parsePairs(value, '收益率止盈档位').map(([returnRate, portion], index, rows) =>
    ({returnRate, portion, closePosition: index === rows.length - 1}));
  if (type === 'range') return parsePairs(value, '持仓范围')[0];
  if (input.type === 'number') return input.valueAsNumber;
  return key === 'indexCode' ? value.toUpperCase() : value;
}

function readStrategy() {
  const template = draft.strategies[$('strategyChoice').value];
  const strategy = {...template, strategy: $('strategyType').value};
  for (const field of strategyInputs) {
    const current = field.input.type === 'checkbox' ? field.input.checked : field.input.value;
    if (template && current === field.initial && !field.input.disabled) continue;
    const value = field.input.disabled ? undefined : strategyFieldValue(field);
    if (value === undefined) delete strategy[field.key];
    else strategy[field.key] = value;
    if (field.key === 'baseAmount') delete strategy.dailyAmount;
    if (field.key === 'entryDrawdown') delete strategy.startDrawdown;
    if (field.key === 'drawdownStep' && strategy.strategy === 'entryDrawdownDca') delete strategy.step;
  }
  return strategy;
}

function readFundDraft() {
  const group = $('fundGroup').value;
  const entry = selectedFund();
  const instrumentId = $('instrumentChoice').value;
  const originalIdentity = draft.instruments[instrumentId];
  const listed = $('fundType').value === 'listedEtf';
  const code = $('fundCode').value.trim().toUpperCase();
  const name = $('fundName').value.trim();
  if (!name) throw new Error('请输入基金名称。');
  const identity = {
    ...originalIdentity,
    code,
    name,
    currency: $('fundCurrency').value,
    market: listed ? 'US' : (originalIdentity?.instrumentType === 'mutualFund' ? originalIdentity.market || 'CN' : 'CN'),
    instrumentType: $('fundType').value,
  };
  if (listed) identity.symbol = code;
  else delete identity.symbol;
  if (name !== originalIdentity?.name || !identity.shortName) identity.shortName = name;
  return buildFundDraft(draft, {
    group, identity, instrumentId,
    id: entry?.item.id,
    categoryId: $('fundCategory').value,
    strategyGroup: $('fundStrategyGroup').value,
    region: $('fundRegion').value.trim() || '其他',
    strategyId: $('strategyChoice').value,
    strategy: $('strategySection').hidden ? null : readStrategy(),
    enabled: $('fundEnabled').checked,
    weight: $('fundWeight').valueAsNumber,
    otherWeights: new Map(weightInputs.map(([item, input]) => [item.id, input.valueAsNumber])),
  });
}

function makeCashTerm(term = {}) {
  const row = document.createElement('div');
  row.className = 'config-grid cash-term';
  row.dataset.termId = term.id || '';
  const inputs = [
    ['name', '名称', 'text', term.name],
    ['months', '期限（月）', 'number', term.termYears == null ? '' : Math.round(term.termYears * 12), 1, '', 1],
    ['ratio', '权重 (%)', 'number', term.ratio ?? 0, 0, 100, 'any'],
    ['annualRate', '默认年化 (%)', 'number', term.annualRate, 0, 100, 'any'],
    ['renewal', '到期处理', 'text', term.renewal],
  ];
  for (const [name, caption, type, value, min, max, step] of inputs) {
    const input = document.createElement('input');
    Object.assign(input, {name, type, value: value ?? '', required: ['name', 'months', 'ratio'].includes(name)});
    if (type === 'number') Object.assign(input, {min, max, step});
    row.append(labelField(caption, input));
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '移除此期限';
  remove.addEventListener('click', () => {
    row.remove();
    updateCashWeight();
    invalidatePreview();
  });
  row.append(remove);
  return row;
}

function updateCashWeight() {
  const total = [...$('cashTermRows').querySelectorAll('[name=ratio]')]
    .reduce((sum, input) => sum + input.valueAsNumber, 0);
  const output = $('cashWeightTotal');
  output.textContent = Number.isFinite(total) ? `合计 ${Number(total.toFixed(8))}% / 100%` : '请填写权重';
  output.classList.toggle('needs-weight', !(Math.abs(total - 100) < 1e-8));
}

function readCashDraft() {
  const terms = [...$('cashTermRows').children].map(row => {
    const term = name => row.querySelector(`[name=${name}]`);
    return {
      id: row.dataset.termId,
      name: term('name').value.trim(),
      months: term('months').valueAsNumber,
      ratio: term('ratio').valueAsNumber,
      annualRate: term('annualRate').value === '' ? null : term('annualRate').valueAsNumber,
      renewal: term('renewal').value.trim(),
    };
  });
  return buildCashDraft(draft, terms);
}

function previewCashChanges(candidate) {
  const previous = new Map(draft.cash.deposits.map(term => [term.id, term]));
  const changed = candidate.cash.deposits.filter(term => !sameConfiguration(previous.get(term.id), term));
  const describe = term => term
    ? `${Math.round(term.termYears * 12)} 个月 · 权重 ${term.ratio}% · 年化 ${term.annualRate == null ? '未设定' : `${term.annualRate}%`} · ${term.renewal || '未设置到期处理'}`
    : '新增';
  return [
    ...changed.map(term => `${term.name} · ${describe(previous.get(term.id))} → ${describe(term)}`),
    ...[...previous.values()].filter(term => !candidate.cash.deposits.some(next => next.id === term.id))
      .map(term => `移除期限 · ${term.name}`),
  ];
}

async function request(path, payload) {
  const response = await fetch(path, {
    cache: 'no-store',
    ...(payload && {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Trading-Config': '1'},
                    body: JSON.stringify(payload)}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '配置请求失败');
  return result;
}

function previewFundChanges(candidate) {
  const group = $('fundGroup').value;
  const field = fundGroups[group].weight;
  const previous = new Map(fundEntries(draft, group).map(({item}) => [item.id, item]));
  return fundEntries(candidate, group).flatMap(({item}) => {
    const before = previous.get(item.id);
    const name = candidate.instruments[item.instrumentId].name;
    const lines = [];
    if (!before) lines.push(`新增标的 · ${name}`);
    if (before && (before.enabled === false) !== (item.enabled === false)) {
      lines.push(`${item.enabled === false ? '停用并保留持仓' : '启用'} · ${name}`);
    }
    if (field && (before?.[field] || 0) !== item[field]) lines.push(`${name} · ${before?.[field] || 0}% → ${item[field]}%`);
    return lines;
  });
}

function describeSignal(signal) {
  if (!signal) return '无信号';
  const unit = currency => currency === 'USD' ? '美元' : '元';
  const parts = [];
  if (signal.dailyAmount != null) parts.push(`日投 ${signal.dailyAmount} ${unit(signal.currency)}`);
  if (signal.topupAmount != null) parts.push(`补仓 ${signal.topupAmount} ${unit(signal.topupCurrency || signal.currency)}`);
  if (signal.takeProfitPortion) parts.push(`本档止盈 ${signal.takeProfitPortion}%`);
  return parts.join('，') || '无动作';
}

function showPreview(result, changes) {
  const money = value => value.toLocaleString('zh-CN', {style: 'currency', currency: 'CNY'});
  const lines = [...changes];
  for (const item of result.budgets) {
    if (item.before !== item.after) lines.push(`${item.name}预算 ${money(item.before)} → ${money(item.after)}`);
    if (item.limitBefore !== item.limitAfter) lines.push(`${item.name}限额 ${money(item.limitBefore)} → ${money(item.limitAfter)}`);
  }
  for (const item of result.positions) lines.push(`${item.name || item.id} · ${item.status} · 持仓 ${item.holding ?? '待核对'}`);
  for (const signal of result.signals) {
    lines.push(`${signal.name || signal.id} · ${describeSignal(signal.before)} → ${describeSignal(signal.after)}`);
  }
  lines.push(...result.blockers);
  $('previewText').textContent = lines.join('\n') || '预算、持仓和模拟档位没有变化。';
  preview.hidden = false;
}

$('editorMode').addEventListener('change', () => {
  const next = $('editorMode').value;
  if (activeMode === 'advanced') {
    try {
      storeSection();
    } catch (error) {
      $('editorMode').value = 'advanced';
      status.textContent = `请先修正并预览当前配置。 ${error.message}`;
      return;
    }
  }
  activeMode = next;
  if (next === 'fund') displayFundChoices();
  if (next === 'cash') {
    $('cashTermRows').replaceChildren(...draft.cash.deposits.map(makeCashTerm));
    updateCashWeight();
  }
  if (next === 'advanced') displaySection();
  setMode();
  invalidatePreview();
});
$('addCashTerm').addEventListener('click', () => {
  const row = makeCashTerm();
  $('cashTermRows').append(row);
  updateCashWeight();
  invalidatePreview();
  row.querySelector('input').focus();
});
$('section').addEventListener('change', changeSection);
$('rule').addEventListener('change', changeSection);
$('fundGroup').addEventListener('change', displayFundChoices);
$('fundComponent').addEventListener('change', displayFund);
$('instrumentChoice').addEventListener('change', () => {
  const id = $('instrumentChoice').value;
  if (id) populateIdentity(draft.instruments[id]);
  if (!syncInstrumentFields()) displayStrategyChoices();
});
$('fundType').addEventListener('change', () => {
  if (!syncInstrumentFields()) displayStrategyChoices();
});
$('fundEnabled').addEventListener('change', () => {
  $('fundWeight').disabled = !$('fundEnabled').checked;
  updateWeightTotal();
});
$('strategyType').addEventListener('change', () => displayStrategyChoices());
$('strategyChoice').addEventListener('change', displayStrategyFields);
$('strategyFields').addEventListener('change', syncEventAmountFields);
$('redistribute').addEventListener('click', () => {
  try {
    const remaining = 100 - ($('fundEnabled').checked ? $('fundWeight').valueAsNumber : 0);
    if (!Number.isFinite(remaining)) throw new Error('请先填写当前标的权重。');
    const assigned = redistributeWeights(weightInputs.map(([, input]) => input.valueAsNumber), remaining);
    weightInputs.forEach(([, input], index) => {input.value = assigned[index];});
    $('otherWeights').open = true;
    updateWeightTotal();
    invalidatePreview();
    status.textContent = '已按比例填入其他标的权重，请核对后预览。';
  } catch (error) {
    status.textContent = error.message;
  }
});

form.addEventListener('input', event => {
  if (event.target === $('fundWeight') || $('weightRows').contains(event.target)) updateWeightTotal();
  if ($('cashTermRows').contains(event.target)) updateCashWeight();
  invalidatePreview();
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  invalidatePreview();
  const version = requestVersion;
  try {
    if (activeMode === 'advanced') storeSection();
    const candidate = activeMode === 'fund' ? readFundDraft()
      : activeMode === 'cash' ? readCashDraft() : structuredClone(draft);
    const changes = activeMode === 'fund' ? previewFundChanges(candidate)
      : activeMode === 'cash' ? previewCashChanges(candidate) : [];
    status.textContent = '正在验证配置…';
    const result = await request('/api/config/preview', {
      config: candidate,
      drawdown: $('drawdown').valueAsNumber,
      indexLevel: $('indexLevel').valueAsNumber,
    });
    if (version !== requestVersion) return;
    showPreview(result, changes);
    const changed = !sameConfiguration(source.config, candidate);
    draftPreview = candidate;
    saveButton.disabled = !source.editable || !changed || result.blockers.length > 0;
    status.textContent = result.blockers.length ? '请先处理预览中的持仓冲突。'
      : !changed ? '没有待保存的变更。' : source.editable ? '预览完成，可以保存配置。' : '当前为只读演示。';
    preview.scrollIntoView({block: 'nearest'});
  } catch (error) {
    if (version === requestVersion) status.textContent = error.message;
  }
});

saveButton.addEventListener('click', async () => {
  const candidate = draftPreview;
  if (!candidate) return;
  fields.disabled = true;
  try {
    await request('/api/config/save', {config: candidate, revision: source.revision});
    status.textContent = '已保存。重启服务后生效。上一版保存在 config.previous.json。';
  } catch (error) {
    fields.disabled = false;
    status.textContent = error.message;
  }
});

request('/api/config/editor').then(response => {
  source = response;
  draft = structuredClone(source.config);
  setOptions($('fundGroup'), Object.entries(fundGroups).map(([id, group]) => [id, group.label]));
  displayFundChoices();
  displaySection();
  setMode();
  fields.disabled = false;
  if (!source.editable) status.textContent = '当前为只读演示，可预览配置变更。';
}).catch(error => {status.textContent = error.message;});
