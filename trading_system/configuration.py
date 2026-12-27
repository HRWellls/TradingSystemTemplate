"""Load and validate the shared trading-system configuration."""

import json
import math
import re
from copy import deepcopy
from pathlib import Path

from trading_system.runtime import CONFIG_PATH


ASSET_IDS = {"stocks", "bonds", "cash", "gold", "strategies"}
STRATEGY_FIELDS = frozenset("""
    dailyAmount dailyCurrency step maxMultiple topupCurrency topups startDrawdown
    drawdownBenchmark drawdownLookback entryDrawdown drawdownStep baseBuyAmount
    buyAmountMode amountIncrement amountMultiplier oncePerTierPerCycle dcaBaseAmount
    baseAmount entryLevel entryInclusive indexCode indexName stepMode stepPercent
    stepPoints takeProfitLevels drawdownAnchorDate stopDcaReboundFromLow positionRange
    frequency
""".split())
IDENTITY_FIELDS = frozenset({"code", "symbol", "market", "instrumentType", "currency", "name", "shortName"})


def component_lists(config):
    yield "stockFunds.items", config["stockFunds"]["items"]
    yield "multiStrategy.items", config["multiStrategy"]["items"]
    yield "gold.items", config["gold"]["items"]
    for i, category in enumerate(config["bonds"]["categories"]):
        yield f"bonds.categories[{i}].funds", category["funds"]


def resolve_components(config):
    catalog = config["instruments"]
    rules = config["strategies"]
    for path, items in component_lists(config):
        for i, component in enumerate(items):
            field = f"{path}[{i}]"
            ref = component.get("instrumentId")
            if ref not in catalog:
                raise ValueError(f"{field}.instrumentId 引用了不存在的标的 {ref!r}")
            reserved = component.keys() & (IDENTITY_FIELDS | STRATEGY_FIELDS | {"strategy"})
            if reserved:
                raise ValueError(f"{field} 请通过标的或策略引用配置 {sorted(reserved)}")
            instrument = catalog[ref]
            if not isinstance(instrument, dict) or instrument.keys() - IDENTITY_FIELDS:
                raise ValueError(f"instruments.{ref} 标的字段无效")
            rule_ref = component.get("strategyId")
            rule = {}
            if rule_ref is not None:
                if rule_ref not in rules:
                    raise ValueError(f"{field}.strategyId 引用了不存在的策略 {rule_ref!r}")
                rule = rules[rule_ref]
                if not isinstance(rule, dict) or rule.keys() - STRATEGY_FIELDS - {"strategy"} or "strategy" not in rule:
                    raise ValueError(f"strategies.{rule_ref} 策略字段无效")
            elif path in {"stockFunds.items", "multiStrategy.items"}:
                raise ValueError(f"{field}.strategyId 必填")
            items[i] = {**instrument, **component, **rule}


def _number(value, low=0, high=math.inf):
    return type(value) in (int, float) and math.isfinite(value) and low <= value <= high


def _weights(items, field, path):
    if any(not _number(item.get(field), 0, 100) for item in items):
        raise ValueError(f"{path}.{field} 必须是 0 至 100 的数值")
    if not math.isclose(sum(item[field] for item in items), 100, abs_tol=1e-8):
        raise ValueError(f"{path} 占比之和必须为 100")


def validate_topups(topups, path, required=False):
    if not isinstance(topups, list) or (required and not topups):
        raise ValueError(f"{path} 必须是补仓档位列表")
    previous = 0
    for i, rule in enumerate(topups):
        if not isinstance(rule, list) or len(rule) != 2:
            raise ValueError(f"{path}[{i}] 须为 [回撤百分比, 金额]")
        threshold, amount = rule
        if isinstance(amount, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]+)?K", amount):
            amount = float(amount[:-1]) * 1000
            rule[1] = amount
        if not _number(threshold, 0, 100) or threshold <= previous or not _number(amount) or amount <= 0:
            raise ValueError(f"{path}[{i}] 阈值须递增且金额须为正数")
        previous = threshold


def load_config(path=None):
    path = Path(path) if path is not None else CONFIG_PATH
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return validate_config(raw)
    except (ValueError, KeyError, TypeError, AttributeError, OSError) as exc:
        raise ValueError(f"{path}: {exc}") from exc


def validate_config(raw):
    config = deepcopy(raw)
    version = config.get("schemaVersion", 0)
    if type(version) is not int or version not in {0, 1}:
        raise ValueError("schemaVersion 仅支持旧版 0 和版本 1")
    if version == 1:
        for asset in config["portfolio"]["assets"]:
            if {"positionLimit", "targetBudget"} & asset.keys():
                raise ValueError(f"portfolio.assets.{asset.get('id')} 请使用 ratio 或 independentLimit")
        resolve_components(config)

    def positive(value):
        return _number(value) and value > 0

    def finite(value):
        return type(value) in (int, float) and math.isfinite(value)

    stock_funds = config["stockFunds"]["items"]
    bond_categories = config["bonds"]["categories"]
    bond_funds = [fund for category in bond_categories for fund in category["funds"]]
    strategy_funds = config["multiStrategy"]["items"]
    gold_funds = config["gold"]["items"]
    strategy_reserves = config["multiStrategy"].get("usdReserves", [])
    portfolio_assets = {item.get("id"): item for item in config["portfolio"]["assets"]}
    assets = config["portfolio"]["assets"]
    if len(assets) != len(ASSET_IDS) or set(portfolio_assets) != ASSET_IDS:
        raise ValueError("portfolio.assets 必须配置五类资产且 ID 唯一")
    _weights(assets, "ratio", "portfolio.assets")
    portfolio = config["portfolio"]
    if portfolio.get("currency") != "CNY":
        raise ValueError("portfolio.currency 当前仅支持 CNY")
    total = portfolio.get("totalTarget")
    if total is None and version == 0:
        limits = [asset.get("positionLimit") for asset in assets]
        if not all(_number(limit) for limit in limits):
            raise ValueError("portfolio.assets.positionLimit 旧版预算必须为非负数")
        total = sum(limits)
    if not positive(total):
        raise ValueError("portfolio.totalTarget 必须为正数")
    portfolio["totalTarget"] = total
    for asset in assets:
        asset_id = asset["id"]
        asset["link"] = f"/{asset_id}.html"
        if not isinstance(asset.get("name"), str) or not asset["name"].strip():
            raise ValueError(f"portfolio.assets.{asset_id}.name 必填")
        if not re.fullmatch(r"#[0-9A-Fa-f]{6}", str(asset.get("color", ""))):
            raise ValueError(f"portfolio.assets.{asset_id}.color 须为六位十六进制颜色")
        limit = asset.get("independentLimit")
        if limit is not None and not _number(limit):
            raise ValueError(f"portfolio.assets.{asset['id']}.independentLimit 必须为非负数")
        asset["targetBudget"] = round(total * asset["ratio"] / 100, 2)
        asset["positionLimit"] = asset["targetBudget"] if limit is None else limit
    for group in ("bonds", "cash", "gold"):
        config[group]["total"] = portfolio_assets[group]["targetBudget"]
    config["multiStrategy"]["portfolioRatioCap"] = portfolio_assets["strategies"]["ratio"]
    config["multiStrategy"]["sharedBudget"] = portfolio_assets["strategies"]["positionLimit"]
    for path, items in component_lists(config):
        ids = set()
        for i, item in enumerate(items):
            field = f"{path}[{i}]"
            item_id = item.setdefault("id", item.get("code") if path.startswith("bonds.") else None)
            if not isinstance(item_id, str) or not re.fullmatch(r"[a-z0-9-]+", item_id) or item_id in ids:
                raise ValueError(f"{field}.id 必须存在且唯一")
            ids.add(item_id)
            if "enabled" in item and type(item["enabled"]) is not bool:
                raise ValueError(f"{field}.enabled 必须是布尔值")
            weight = item.get("weight", item.get("ratio", 0))
            if item.get("enabled") is False and weight != 0:
                raise ValueError(f"{field} 停用成分的目标权重须为零")
            item.setdefault("instrumentType", "mutualFund")
            item.setdefault("market", "CN")
            if item["instrumentType"] not in {"mutualFund", "listedEtf"}:
                raise ValueError(f"{field}.instrumentType 不支持")
            if path.startswith(("bonds.", "gold.")) and item["instrumentType"] != "mutualFund":
                raise ValueError(f"{field}.instrumentType 当前仅支持 mutualFund")
            if item.get("instrumentType") != "listedEtf" and not (
                isinstance(item.get("code"), str) and re.fullmatch(r"\d{6}", item["code"])
            ):
                raise ValueError(f"{field}.code 必须是六位数字字符串")
            if not isinstance(item.get("name"), str) or not item["name"].strip():
                raise ValueError(f"{field}.name 必填")
            item.setdefault("shortName", item.get("name"))
            item.setdefault("currency", item.get("dailyCurrency", "CNY"))
            if path.startswith(("bonds.", "gold.")) and item["currency"] != "CNY":
                raise ValueError(f"{field}.currency 当前仅支持 CNY")
            if item["currency"] not in {"CNY", "USD"}:
                raise ValueError(f"{field}.currency 必须为 CNY 或 USD")
            if item.get("positionLimit") is not None and not _number(item["positionLimit"]):
                raise ValueError(f"{field}.positionLimit 必须为非负数")

    _weights(stock_funds, "weight", "stockFunds.items")
    stock_settings = config["stockFunds"]
    if not positive(stock_settings.get("usdCnyBudgetRate")) or type(stock_settings.get("budgetTradingDays")) is not int or stock_settings["budgetTradingDays"] < 1:
        raise ValueError("stockFunds.usdCnyBudgetRate/budgetTradingDays 无效")
    for item in stock_funds:
        if item.get("instrumentType") == "listedEtf":
            if (
                item.get("strategy") != "drawdownTopupOnly"
                or item.get("market") != "US"
                or item.get("currency") != "USD"
                or not re.fullmatch(r"[A-Z][A-Z0-9.-]{0,9}", str(item.get("symbol", "")))
                or "dailyAmount" in item
            ):
                raise ValueError("config.json 中上市 ETF 配置无效")
            topups = item.get("topups", [])
            validate_topups(topups, f"stockFunds.items.{item['id']}.topups", required=True)
            continue
        if not re.fullmatch(r"\d{6}", str(item.get("code", ""))):
            raise ValueError("config.json 中股票基金代码必须为六位数字")
        strategy = item.get("strategy", "entryDrawdownDca" if item.get("startDrawdown") else "linearDrawdownDca")
        if strategy not in {"linearDrawdownDca", "entryDrawdownDca"}:
            raise ValueError(f"stockFunds.items.{item['id']}.strategy 股票定投仅支持两类回撤策略")
        if strategy == "entryDrawdownDca":
            item["startDrawdown"] = item.get("entryDrawdown", item.get("startDrawdown"))
            item["step"] = item.get("drawdownStep", item.get("step"))
            if not _number(item["startDrawdown"], 1e-8, 100):
                raise ValueError(f"stockFunds.items.{item['id']}.entryDrawdown 无效")
        item["dailyAmount"] = item.get("baseAmount", item.get("dailyAmount"))
        if item.get("startDrawdown") is not None and not positive(item.get("startDrawdown")):
            raise ValueError("config.json 中股票基金启动回撤必须大于 0")
        benchmark = item.get("drawdownBenchmark")
        if benchmark is not None and (
            not isinstance(benchmark, dict)
            or benchmark.get("market") != "INDEX"
            or not benchmark.get("symbol")
            or not benchmark.get("name")
        ):
            raise ValueError("config.json 中股票基金回撤基准配置无效")
        topups = item.get("topups", [])
        if not positive(item.get("dailyAmount")) or not _number(item.get("step"), 1e-8, 100):
            raise ValueError(f"stockFunds.items.{item['id']}.dailyAmount/step 无效")
        if item.get("dailyCurrency") not in {"CNY", "USD"} or item.get("topupCurrency", item["dailyCurrency"]) not in {"CNY", "USD"}:
            raise ValueError(f"stockFunds.items.{item['id']}.dailyCurrency/topupCurrency 无效")
        if type(item.get("maxMultiple")) is not int or not 1 <= item["maxMultiple"] <= 1000:
            raise ValueError(f"stockFunds.items.{item['id']}.maxMultiple 无效")
        validate_topups(topups, f"stockFunds.items.{item['id']}.topups")
    _weights(bond_funds, "ratio", "bonds.categories[].funds")
    if len({fund["id"] for fund in bond_funds}) != len(bond_funds):
        raise ValueError("bonds.categories[].funds.id 持仓键不能重复")
    for category in bond_categories:
        category["ratio"] = sum(fund["ratio"] for fund in category["funds"])
    bond_temperature = config["bonds"].get("temperature", {})
    category_ids = [item.get("id") for item in bond_categories]
    if any(not isinstance(item, str) or not re.fullmatch(r"[a-z0-9-]+", item) for item in category_ids) or len(category_ids) != len(set(category_ids)):
        raise ValueError("config.json 中债券类别 id 必须存在且唯一")
    if set(category_ids) != set(bond_temperature.get("benchmarks", {})):
        raise ValueError("config.json 中债市温度计基准必须覆盖全部债券类别")
    if (
        not positive(bond_temperature.get("lookbackDays"))
        or not positive(bond_temperature.get("historyYears"))
        or float(bond_temperature.get("drawdownWeight", 0)) + float(bond_temperature.get("yieldWeight", 0)) != 100
        or not bond_temperature.get("tranches")
    ):
        raise ValueError("config.json 中债市温度计参数无效")
    tranches = bond_temperature["tranches"]
    previous_tier = 0
    previous_opportunity = previous_drawdown = 0
    for i, tranche in enumerate(tranches):
        tier = tranche.get("tier")
        score = tranche.get("opportunityScore")
        threshold = tranche.get("drawdownPercentile")
        if (
            type(tier) is not int or tier <= previous_tier
            or not _number(score, previous_opportunity, 100)
            or not _number(threshold, previous_drawdown, 100)
            or not _number(tranche.get("portion"), 0, 100)
        ):
            raise ValueError(f"bonds.temperature.tranches[{i}] 档位、百分位或比例无效")
        previous_tier, previous_opportunity, previous_drawdown = tier, score, threshold
    for category_id, benchmark in bond_temperature["benchmarks"].items():
        if (not isinstance(benchmark.get("indexCategory"), str) or not benchmark["indexCategory"]
            or not isinstance(benchmark.get("segments"), list) or not benchmark["segments"]
            or any(not isinstance(segment, str) or not segment for segment in benchmark["segments"])):
            raise ValueError(f"config.json 中债市温度计基准 {category_id} 无效")
    deposits = config["cash"]["deposits"]
    _weights(deposits, "ratio", "cash.deposits")
    for i, item in enumerate(deposits):
        if not _number(item.get("termYears"), 1 / 12) or not math.isclose(item["termYears"] * 12, round(item["termYears"] * 12)):
            raise ValueError(f"cash.deposits[{i}].termYears 须对应整数个月")
        if item.get("annualRate") is not None and not _number(item["annualRate"], 0, 100):
            raise ValueError(f"cash.deposits[{i}].annualRate 无效")
        item.setdefault("id", f'term-{item["termYears"]:g}')
        if not isinstance(item["id"], str) or not re.fullmatch(r"[a-z0-9-]+", item["id"]):
            raise ValueError(f"cash.deposits[{i}].id 无效")
    if len({item["id"] for item in deposits}) != len(deposits):
        raise ValueError("cash.deposits.id 必须唯一")
    _weights(gold_funds, "weight", "gold.items")
    gold_temperature = config["gold"].get("temperature", {})
    gold_weights = gold_temperature.get("weights", {})
    expected_gold_weights = {"realGold", "gdpTrend", "realYield", "dollar", "centralBank"}
    gold_demand = gold_temperature.get("demandObservation", {})
    if (
        set(gold_weights) != expected_gold_weights
        or any(not _number(value, 0, 100) for value in gold_weights.values())
        or not math.isclose(sum(gold_weights.values()), 100, abs_tol=1e-8)
        or not positive(gold_temperature.get("minimumHistoryYears"))
        or not positive(gold_temperature.get("cacheHours"))
        or not positive(gold_temperature.get("baseDailyAmount"))
        or int(gold_temperature.get("realGoldTrendYears", 0)) < 10
        or int(gold_temperature.get("gdpTrendYears", 0)) < 10
        or not positive(gold_temperature.get("drawdownYears"))
        or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(gold_demand.get("asOf", "")))
        or not finite(gold_demand.get("centralBankDemandTonnes"))
        or not gold_demand.get("sourceUrl")
    ):
        raise ValueError("config.json 中黄金温度计配置无效")
    reserve_ids = [item.get("id") for item in strategy_reserves]
    if (
        any(not isinstance(item_id, str) or not re.fullmatch(r"[a-z0-9-]+", item_id) for item_id in reserve_ids)
        or len(reserve_ids) != len(set(reserve_ids))
        or any(item_id in {item["id"] for item in strategy_funds} for item_id in reserve_ids)
        or any(
            item.get("currency") != "USD"
            or type(item.get("termMonths")) is not int or item["termMonths"] < 1
            or (item.get("annualRate") is not None and not positive(item.get("annualRate")))
            for item in strategy_reserves
        )
    ):
        raise ValueError("config.json 中多策略美元备用金配置无效")
    for item in strategy_funds:
        if "reportOrder" in item and type(item["reportOrder"]) is not int:
            raise ValueError(f"multiStrategy.items.{item['id']}.reportOrder 必须是整数")
        if item.get("group") not in {"longTerm", "swingOpportunity"}:
            raise ValueError(f"multiStrategy.items.{item['id']}.group 必须为 longTerm 或 swingOpportunity")
        if item.get("instrumentType") == "listedEtf":
            topups = item.get("topups", [])
            if (
                item.get("strategy") != "drawdownTopupOnly"
                or item.get("market") != "US"
                or item.get("currency") != "USD"
                or not re.fullmatch(r"[A-Z][A-Z0-9.-]{0,9}", str(item.get("symbol", "")))
                or item.get("code") != item.get("symbol")
            ):
                raise ValueError("config.json 中多策略上市 ETF 回撤加仓配置无效")
            validate_topups(topups, f"multiStrategy.items.{item['id']}.topups", required=True)
            continue
        if not re.fullmatch(r"\d{6}", str(item.get("code", ""))):
            raise ValueError("config.json 中多策略基金代码必须为六位数字")
        if item.get("strategy") not in {"eventBuy", "linearDrawdownDca", "entryDrawdownDca", "smileCurveSwing", "entryIndexDca", "swingDrawdownDca"}:
            raise ValueError(f"multiStrategy.items.{item['id']}.strategy 不支持")
        if item.get("strategy") == "eventBuy":
            mode = item.get("buyAmountMode")
            amount_rule = item.get("amountIncrement") if mode == "linear" else item.get("amountMultiplier")
            if (
                type(item.get("drawdownLookback")) is not int or item["drawdownLookback"] < 1
                or not _number(item.get("entryDrawdown"), 1e-8, 100)
                or not _number(item.get("drawdownStep"), 1e-8, 100)
                or not positive(item.get("baseBuyAmount"))
                or mode not in {"linear", "exponential"}
                or not positive(amount_rule)
                or (item.get("dcaBaseAmount") is not None and not positive(item.get("dcaBaseAmount")))
            ):
                raise ValueError("config.json 中事件买入回撤阶梯无效")
        if item.get("strategy") in {"linearDrawdownDca", "entryDrawdownDca"}:
            item["baseAmount"] = item.get("baseAmount", item.get("dailyAmount"))
            if item.get("topups"):
                validate_topups(item["topups"], f"multiStrategy.items.{item['id']}.topups")
        if item.get("strategy") == "linearDrawdownDca":
            if (
                not positive(item.get("baseAmount"))
                or item.get("dailyCurrency") not in {"CNY", "USD"}
                or not positive(item.get("step"))
                or type(item.get("maxMultiple")) is not int or item["maxMultiple"] < 1
            ):
                raise ValueError("config.json 中阶梯定投规则无效")
        if item.get("strategy") == "entryDrawdownDca":
            if (
                not positive(item.get("entryDrawdown"))
                or not _number(item.get("drawdownStep"), 1e-8, 100)
                or not positive(item.get("baseAmount"))
                or item.get("dailyCurrency") not in {"CNY", "USD"}
            ):
                raise ValueError("config.json 中建仓回撤阶梯定投规则无效")
        if item.get("strategy") == "swingDrawdownDca":
            take_profit_levels = item.get("takeProfitLevels", [])
            position_range = item.get("positionRange", [])
            if (
                not positive(item.get("baseAmount"))
                or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(item.get("drawdownAnchorDate", "")))
                or not positive(item.get("step"))
                or type(item.get("maxMultiple")) is not int or item["maxMultiple"] < 1
                or not positive(item.get("stopDcaReboundFromLow"))
                or len(position_range) != 2
                or any(not positive(value) for value in position_range)
                or position_range[0] >= position_range[1]
                or not take_profit_levels
                or any(not isinstance(rule, dict) for rule in take_profit_levels)
            ):
                raise ValueError("config.json 中波段阶梯定投规则无效")
            return_rates = [rule.get("returnRate") for rule in take_profit_levels]
            portions = [rule.get("portion") for rule in take_profit_levels]
            if (
                any(not positive(value) for value in return_rates + portions)
                or return_rates != sorted(return_rates)
                or len(return_rates) != len(set(return_rates))
                or sum(portions) != 100
                or not take_profit_levels[-1].get("closePosition")
            ):
                raise ValueError("config.json 中波段收益率止盈规则无效")
        if item.get("strategy") == "smileCurveSwing":
            max_multiple = item.get("maxMultiple")
            take_profit_levels = item.get("takeProfitLevels", [])
            if (
                not positive(item.get("entryLevel"))
                or not positive(item.get("stepPercent"))
                or (max_multiple is not None and (type(max_multiple) is not int or max_multiple < 1))
                or not re.fullmatch(r"[A-Za-z0-9]{6}", str(item.get("indexCode", "")))
                or item.get("stepMode", "percent") not in {"points", "percent"}
                or type(item.get("entryInclusive", False)) is not bool
                or not positive(item.get("baseAmount"))
            ):
                raise ValueError("config.json 中波段指数入口配置无效")
            if take_profit_levels is not None and not isinstance(take_profit_levels, list):
                raise ValueError("config.json 中波段点位止盈规则无效")
            if take_profit_levels and any(not isinstance(rule, dict) for rule in take_profit_levels):
                raise ValueError("config.json 中波段点位止盈规则无效")
            if take_profit_levels:
                levels = [rule.get("level") for rule in take_profit_levels]
                portions = [rule.get("portion") for rule in take_profit_levels]
                if (
                    any(not positive(value) for value in levels + portions)
                    or levels != sorted(levels)
                    or len(levels) != len(set(levels))
                    or levels[0] <= item["entryLevel"]
                    or sum(portions) != 100
                ):
                    raise ValueError("config.json 中波段点位止盈规则无效")
        if item.get("strategy") == "entryIndexDca":
            if (
                not re.fullmatch(r"\d{6}", str(item.get("indexCode", "")))
                or not item.get("indexName")
                or not positive(item.get("entryLevel"))
                or not positive(item.get("stepPoints"))
                or not positive(item.get("baseAmount"))
                or item.get("dailyCurrency") not in {"CNY", "USD"}
            ):
                raise ValueError("config.json 中建仓指数阶梯定投规则无效")
    return config, stock_funds, bond_funds, strategy_funds


def versioned_config(raw):
    """Convert the legacy shape to editable groups, instruments and strategy references."""
    validated, *_ = validate_config(raw)
    if raw.get("schemaVersion") == 1:
        return deepcopy(raw)
    result = validated
    result["schemaVersion"] = 1
    catalog, rules = {}, {}
    for path, items in component_lists(result):
        scope = path.split(".")[0]
        for item in items:
            key = f"{scope}-{item['id']}"
            catalog[key] = {field: item.pop(field) for field in IDENTITY_FIELDS if field in item}
            catalog[key].setdefault("market", "CN")
            catalog[key].setdefault("instrumentType", "mutualFund")
            item["instrumentId"] = key
            rule = {field: item.pop(field) for field in STRATEGY_FIELDS if field in item}
            if scope in {"stockFunds", "multiStrategy"}:
                rule["strategy"] = item.pop("strategy", "entryDrawdownDca" if rule.get("startDrawdown") else "linearDrawdownDca")
                rules[key] = rule
                item["strategyId"] = key
    for asset in result["portfolio"]["assets"]:
        asset.pop("targetBudget", None)
        asset.pop("positionLimit", None)
    for key in ("cash", "gold", "bonds"):
        result[key].pop("total", None)
    for category in result["bonds"]["categories"]:
        category.pop("ratio", None)
    result["multiStrategy"].pop("portfolioRatioCap", None)
    result["multiStrategy"].pop("sharedBudget", None)
    result["instruments"] = catalog
    result["strategies"] = rules
    validate_config(result)
    return result


CONFIG, STOCK_FUNDS, BOND_FUNDS, STRATEGY_FUNDS = load_config()
STOCK_MUTUAL_FUNDS = [item for item in STOCK_FUNDS if item.get("instrumentType") != "listedEtf"]
BOND_FUND_CODES = {item["code"] for item in BOND_FUNDS}
STRATEGY_MUTUAL_FUNDS = [item for item in STRATEGY_FUNDS if item.get("instrumentType") != "listedEtf"]
STRATEGY_FUND_CODES = {item["code"] for item in STRATEGY_MUTUAL_FUNDS}
GOLD_FUNDS = CONFIG["gold"]["items"]
GOLD_FUND_CODES = {item["code"] for item in GOLD_FUNDS}
FUND_CODES = {item["code"] for item in STOCK_MUTUAL_FUNDS} | BOND_FUND_CODES | STRATEGY_FUND_CODES | GOLD_FUND_CODES


def configured_fund_codes(scope="all"):
    """Return configured fund codes for an API/cache scope."""
    if scope == "stocks":
        return {item["code"] for item in STOCK_MUTUAL_FUNDS}
    if scope == "bonds":
        return BOND_FUND_CODES
    if scope == "strategies":
        return STRATEGY_FUND_CODES
    if scope == "gold":
        return GOLD_FUND_CODES
    return FUND_CODES
