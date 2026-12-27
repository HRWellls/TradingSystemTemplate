export const fundGroups = {
  stocks: {label: '股票基金', key: 'stockFunds', weight: 'weight'},
  bonds: {label: '债券基金', weight: 'ratio'},
  gold: {label: '黄金基金', key: 'gold', weight: 'weight'},
  strategies: {label: '多策略基金', key: 'multiStrategy'},
};

export function fundEntries(config, group) {
  if (group === 'bonds') {
    return config.bonds.categories.flatMap(category =>
      category.funds.map(item => ({item, categoryId: category.id})));
  }
  return config[fundGroups[group].key].items.map(item => ({item}));
}

function uniqueId(base, occupied) {
  let id = base;
  let suffix = 2;
  while (occupied.has(id)) id = `${base}-${suffix++}`;
  return id;
}

export function sameConfiguration(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameConfiguration(left[key], right[key]));
}

function reference(records, value, base, preferredId) {
  if (sameConfiguration(records[preferredId], value)) return preferredId;
  const match = Object.entries(records).find(([, record]) => sameConfiguration(record, value));
  if (match) return match[0];
  const id = uniqueId(base, new Set(Object.keys(records)));
  records[id] = value;
  return id;
}

export function redistributeWeights(values, remaining) {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (remaining < 0 || remaining > 100 || values.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('请输入有效的组内权重。');
  }
  if (remaining === 0) return values.map(() => 0);
  if (total === 0) {
    if (values.length === 1) return [Number(remaining.toFixed(8))];
    throw new Error('请先给至少一个其他启用标的填写权重，再按比例分配。');
  }

  // Use integer units so rounding cannot leave a residual budget.
  const units = Math.round(remaining * 1e8);
  let accumulated = 0;
  let assigned = 0;
  return values.map(value => {
    accumulated += value;
    const next = Math.round(units * accumulated / total);
    const portion = (next - assigned) / 1e8;
    assigned = next;
    return portion;
  });
}

export function buildFundDraft(config, change) {
  const {group, id, identity, instrumentId, strategy, strategyId, categoryId, enabled, weight, otherWeights} = change;
  const candidate = structuredClone(config);
  const entries = fundEntries(candidate, group);
  const metadata = fundGroups[group];
  const previous = entries.find(entry => entry.item.id === id);
  const occupied = new Set(entries.map(entry => entry.item.id));
  if (group === 'strategies') {
    for (const reserve of candidate.multiStrategy.usdReserves || []) occupied.add(reserve.id);
  }
  const slug = `fund-${identity.code.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
  const componentId = previous?.item.id || uniqueId(slug, occupied);
  const item = {
    ...previous?.item,
    id: componentId,
    instrumentId: reference(candidate.instruments, identity, slug, instrumentId),
  };
  if (enabled === false || Object.hasOwn(item, 'enabled')) item.enabled = enabled;
  if (group === 'stocks') item.region = change.region;
  if (group === 'strategies') item.group = change.strategyGroup;
  if (strategy) item.strategyId = reference(candidate.strategies, strategy, `${componentId}-rule`, strategyId);

  if (metadata.weight) {
    item[metadata.weight] = enabled ? weight : 0;
    for (const {item: other} of entries) {
      if (otherWeights.has(other.id)) other[metadata.weight] = otherWeights.get(other.id);
    }
    const total = entries.filter(entry => entry !== previous)
      .reduce((sum, entry) => sum + entry.item[metadata.weight], item[metadata.weight]);
    if (!Number.isFinite(total) || Math.abs(total - 100) > 1e-8) {
      throw new Error(`组内权重当前为 ${Number(total.toFixed(8))}%，请在本页调整至 100%。`);
    }
  }

  const list = category => group === 'bonds'
    ? candidate.bonds.categories.find(entry => entry.id === category).funds
    : candidate[metadata.key].items;
  const destination = list(categoryId);
  const source = previous ? list(previous.categoryId) : null;
  if (source === destination) {
    source.splice(source.indexOf(previous.item), 1, item);
  } else {
    if (source) source.splice(source.indexOf(previous.item), 1);
    destination.push(item);
  }
  return candidate;
}

export function buildCashDraft(config, terms) {
  const candidate = structuredClone(config);
  const current = new Map(candidate.cash.deposits.map(term => [term.id, term]));
  const occupied = new Set(current.keys());
  const colors = ['#1d5c7a', '#2878a5', '#4a9fd8', '#17445c'];
  const total = terms.reduce((sum, term) => sum + term.ratio, 0);
  if (!Number.isFinite(total) || Math.abs(total - 100) > 1e-8) {
    throw new Error(`现金期限合计 ${Number(total.toFixed(8))}%，请调整为 100%。`);
  }
  candidate.cash.deposits = terms.map(({id, months, name, ratio, annualRate, renewal}, index) => {
    if (!name || !Number.isInteger(months) || months < 1 || !Number.isFinite(ratio) || ratio < 0 || ratio > 100) {
      throw new Error(`请填写第 ${index + 1} 项的名称、整月期限和权重。`);
    }
    const key = id || uniqueId(`cash-${months}m`, occupied);
    occupied.add(key);
    return {
      color: colors[index % colors.length],
      ...current.get(id),
      id: key,
      name,
      termYears: months / 12,
      ratio,
      annualRate,
      renewal,
    };
  });
  return candidate;
}
