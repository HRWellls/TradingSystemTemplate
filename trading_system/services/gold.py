"""Gold valuation temperature built from reproducible public macro data."""

import csv
import io
import json
import math
import re
import threading
from datetime import datetime, timedelta, timezone
from urllib.parse import urljoin

import requests
from openpyxl import load_workbook

from trading_system.runtime import CACHE_ROOT, DEMO
from trading_system.configuration import CONFIG
from trading_system.domain.strategies import number_or_none


GOLD_TEMPERATURE_CACHE_PATH = CACHE_ROOT / "gold-temperature.json"
FRED_CSV_URL = "https://fred.stlouisfed.org/graph/fredgraph.csv?id={series}"
WORLD_BANK_COMMODITIES_URL = "https://www.worldbank.org/en/research/commodity-markets"
WORLD_BANK_GDP_URL = (
    "https://api.worldbank.org/v2/country/WLD/indicator/NY.GDP.MKTP.CD"
    "?format=json&per_page=100"
)
REQUEST_TIMEOUT = (5, 30)
_gold_temperature_lock = threading.Lock()


def _clamp(value, lower=0.0, upper=100.0):
    return max(lower, min(upper, float(value)))


def _interpolate(value, anchors):
    value = number_or_none(value)
    if value is None:
        raise ValueError("插值指标缺失")
    if value <= anchors[0][0]:
        return anchors[0][1]
    if value >= anchors[-1][0]:
        return anchors[-1][1]
    for (left_x, left_y), (right_x, right_y) in zip(anchors, anchors[1:]):
        if left_x <= value <= right_x:
            ratio = (value - left_x) / (right_x - left_x)
            return left_y + ratio * (right_y - left_y)
    raise AssertionError("指标插值失败")


def valuation_score(deviation_percent):
    """Score a direct price/fair-value deviation without historical percentiles."""
    return _interpolate(
        deviation_percent,
        [(-40.0, 100.0), (-20.0, 80.0), (0.0, 50.0), (20.0, 25.0), (40.0, 10.0), (60.0, 0.0)],
    )


def drawdown_score(drawdown_percent):
    """Reward a meaningful retreat from the recent real-gold high."""
    return _interpolate(
        drawdown_percent,
        [(-40.0, 100.0), (-30.0, 80.0), (-20.0, 60.0), (-10.0, 30.0), (0.0, 0.0)],
    )


def real_yield_score(level, six_month_change=0):
    """Contrarian entry score: high/rising real yields mean stronger price pressure."""
    level_component = _interpolate(level, [(-1.0, 0.0), (0.0, 15.0), (1.0, 40.0), (2.0, 70.0), (3.0, 100.0)])
    trend_component = _interpolate(
        six_month_change,
        [(-1.0, 0.0), (-0.25, 25.0), (0.0, 50.0), (0.25, 70.0), (1.0, 100.0)],
    )
    return (level_component + trend_component) / 2


def dollar_score(twelve_month_change_percent):
    """Contrarian entry score: a stronger dollar means stronger pressure on gold."""
    return _interpolate(
        twelve_month_change_percent,
        [(-10.0, 0.0), (-3.0, 30.0), (0.0, 50.0), (3.0, 70.0), (10.0, 100.0)],
    )


def central_bank_score(central_bank_tonnes):
    """Follow official-sector demand: stronger quarterly buying earns a higher score."""
    central_bank = number_or_none(central_bank_tonnes)
    if central_bank is None:
        raise ValueError("央行购金观测值缺失")
    return _interpolate(central_bank, [(0.0, 0.0), (100.0, 35.0), (200.0, 70.0), (300.0, 100.0)])


def investment_tier(score):
    score = number_or_none(score)
    if score is None:
        return {"label": "数据不足", "multiple": None, "range": "—"}
    if score <= 50:
        return {"label": "耐心持仓", "multiple": 0, "range": "0–50"}
    multiple = min(5, max(1, math.ceil((score - 50) / 10 - 1e-9)))
    lower = 50 + (multiple - 1) * 10
    upper = min(100, 50 + multiple * 10)
    return {"label": f"{multiple}倍定投", "multiple": multiple, "range": f"{lower}–{upper}"}


def _linear_regression(xs, ys):
    if len(xs) != len(ys) or len(xs) < 10:
        raise ValueError("黄金/GDP趋势样本不足")
    mean_x = sum(xs) / len(xs)
    mean_y = sum(ys) / len(ys)
    denominator = sum((value - mean_x) ** 2 for value in xs)
    if denominator <= 0:
        raise ValueError("黄金/GDP趋势无法回归")
    slope = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys)) / denominator
    intercept = mean_y - slope * mean_x
    return intercept, slope


def _prior_value(rows, months):
    clean = sorted(
        (str(row["date"])[:10], number_or_none(row.get("value")))
        for row in rows
        if number_or_none(row.get("value")) is not None
    )
    if not clean:
        raise ValueError("趋势指标数据缺失")
    latest_date, latest_value = clean[-1]
    latest_month = int(latest_date[:4]) * 12 + int(latest_date[5:7]) - 1
    target_month = latest_month - int(months)
    candidates = [
        value
        for date_text, value in clean
        if int(date_text[:4]) * 12 + int(date_text[5:7]) - 1 <= target_month
    ]
    if not candidates:
        raise ValueError("趋势指标回看期数据不足")
    return latest_value, candidates[-1]


def calculate_gold_temperature(gold_rows, cpi_rows, real_yield_rows, dollar_rows, gdp_rows, settings):
    """Calculate the five-indicator score from already-normalized observations."""
    minimum_years = int(settings.get("minimumHistoryYears", 20))
    gold = {str(row["date"])[:7]: number_or_none(row.get("value")) for row in gold_rows}
    cpi = {str(row["date"])[:7]: number_or_none(row.get("value")) for row in cpi_rows}
    common_months = sorted(month for month in gold if gold[month] and cpi.get(month))
    if len(common_months) < minimum_years * 10:
        raise ValueError("实际金价历史样本不足")
    latest_month = common_months[-1]
    current_real_gold = gold[latest_month] / cpi[latest_month]
    annual_real_gold = {}
    for month in common_months:
        annual_real_gold.setdefault(int(month[:4]), []).append(gold[month] / cpi[month])
    current_year = int(latest_month[:4])
    annual_real_gold = {
        year: sum(values) / len(values)
        for year, values in annual_real_gold.items()
        if len(values) >= 10 and year < current_year and year >= 1971
    }
    real_gold_years = sorted(annual_real_gold)[-int(settings["realGoldTrendYears"]):]
    real_intercept, real_slope = _linear_regression(
        real_gold_years,
        [math.log(annual_real_gold[year]) for year in real_gold_years],
    )
    current_year_fraction = current_year + (int(latest_month[5:7]) - 0.5) / 12
    implied_real_gold = math.exp(real_intercept + real_slope * current_year_fraction)
    real_gold_deviation = (current_real_gold / implied_real_gold - 1) * 100
    real_gold_trend_component = valuation_score(real_gold_deviation)
    latest_month_number = current_year * 12 + int(latest_month[5:7]) - 1
    drawdown_cutoff = latest_month_number - int(settings["drawdownYears"]) * 12
    recent_real_gold = [
        gold[month] / cpi[month]
        for month in common_months
        if int(month[:4]) * 12 + int(month[5:7]) - 1 >= drawdown_cutoff
    ]
    real_gold_drawdown = (current_real_gold / max(recent_real_gold) - 1) * 100
    real_gold_drawdown_component = drawdown_score(real_gold_drawdown)
    real_gold_component = (real_gold_trend_component + real_gold_drawdown_component) / 2

    real_yields = [row for row in real_yield_rows if number_or_none(row.get("value")) is not None]
    dollars = [row for row in dollar_rows if number_or_none(row.get("value")) is not None]
    if not real_yields or not dollars:
        raise ValueError("实际利率或美元指数数据缺失")
    latest_real_yield, prior_real_yield = _prior_value(real_yields, 6)
    real_yield_change = latest_real_yield - prior_real_yield
    real_yield_component = real_yield_score(latest_real_yield, real_yield_change)
    latest_dollar_date = str(dollars[-1]["date"])[:10]
    latest_dollar, prior_dollar = _prior_value(dollars, 12)
    dollar_change = (latest_dollar / prior_dollar - 1) * 100
    dollar_component = dollar_score(dollar_change)

    annual_gold = {}
    for month in common_months:
        annual_gold.setdefault(int(month[:4]), []).append(gold[month])
    annual_gold = {year: sum(values) / len(values) for year, values in annual_gold.items() if len(values) >= 10}
    gdp = {int(row["year"]): number_or_none(row.get("value")) for row in gdp_rows}
    all_common_years = sorted(year for year in annual_gold if gdp.get(year) and year >= 1971 and year < current_year)
    common_years = all_common_years[-int(settings["gdpTrendYears"]):]
    xs = [math.log(gdp[year]) for year in common_years]
    ys = [math.log(annual_gold[year]) for year in common_years]
    intercept, slope = _linear_regression(xs, ys)
    latest_gdp_year = common_years[-1]
    growth_years = [year for year in all_common_years if year >= latest_gdp_year - 3]
    if len(growth_years) >= 2:
        gdp_cagr = (gdp[growth_years[-1]] / gdp[growth_years[0]]) ** (1 / (growth_years[-1] - growth_years[0])) - 1
    else:
        gdp_cagr = 0
    months_after_gdp = max(0, (int(latest_month[:4]) - latest_gdp_year) * 12 + int(latest_month[5:7]) - 12)
    estimated_gdp = gdp[latest_gdp_year] * (1 + gdp_cagr) ** (months_after_gdp / 12)
    current_residual = math.log(gold[latest_month]) - (intercept + slope * math.log(estimated_gdp))
    gdp_deviation = math.expm1(current_residual) * 100
    gdp_component = valuation_score(gdp_deviation)

    demand = settings["demandObservation"]
    central_bank_component = central_bank_score(demand["centralBankDemandTonnes"])
    weights = settings["weights"]
    components = {
        "realGold": real_gold_component,
        "gdpTrend": gdp_component,
        "realYield": real_yield_component,
        "dollar": dollar_component,
        "centralBank": central_bank_component,
    }
    total_weight = sum(float(weights[key]) for key in components)
    score = sum(components[key] * float(weights[key]) for key in components) / total_weight
    tier = investment_tier(score)
    base_daily_amount = float(settings["baseDailyAmount"])
    daily_amount = base_daily_amount * tier["multiple"]
    return {
        "asOf": max(latest_month + "-01", str(real_yields[-1]["date"])[:10], latest_dollar_date),
        "score": round(score, 1),
        "label": tier["label"],
        "multiple": tier["multiple"],
        "baseDailyAmount": base_daily_amount,
        "dailyAmount": daily_amount,
        "tierRange": tier["range"],
        "complete": True,
        "methodVersion": 5,
        "indicators": [
            {"id": "realGold", "name": "实际金价", "group": "valuation", "scored": True, "weight": weights["realGold"], "score": round(real_gold_component, 1), "value": round(current_real_gold, 4), "deviation": round(real_gold_deviation, 1), "drawdown": round(real_gold_drawdown, 1), "asOf": latest_month, "note": f"近{settings['realGoldTrendYears']}年趋势偏离{real_gold_deviation:+.1f}%，近{settings['drawdownYears']}年高点回撤{real_gold_drawdown:.1f}%；两部分各占子分50%"},
            {"id": "gdpTrend", "name": "黄金/GDP趋势", "group": "valuation", "scored": True, "weight": weights["gdpTrend"], "score": round(gdp_component, 1), "value": round(gdp_deviation, 1), "unit": "%偏离", "deviation": round(gdp_deviation, 1), "asOf": f"GDP {latest_gdp_year} / 金价 {latest_month}", "note": f"按最近{settings['gdpTrendYears']}个完整年度回归；GDP按近三年增速外推"},
            {"id": "realYield", "name": "实际利率环境", "group": "environment", "scored": True, "weight": weights["realYield"], "score": round(real_yield_component, 1), "value": round(latest_real_yield, 3), "unit": "%", "change": round(real_yield_change, 3), "asOf": str(real_yields[-1]["date"])[:10], "note": f"近6个月变化 {real_yield_change:+.2f}个百分点；利率越高、升幅越大，逆向建仓分越高"},
            {"id": "dollar", "name": "美元环境", "group": "environment", "scored": True, "weight": weights["dollar"], "score": round(dollar_component, 1), "value": round(latest_dollar, 3), "change": round(dollar_change, 2), "unit": "", "asOf": latest_dollar_date, "note": f"广义美元近12个月 {dollar_change:+.1f}%；美元越强，黄金承压下的逆向建仓分越高"},
            {"id": "centralBank", "name": "央行购金需求", "group": "demand", "scored": True, "weight": weights["centralBank"], "score": round(central_bank_component, 1), "value": demand["centralBankDemandTonnes"], "unit": "吨", "asOf": demand["asOf"], "note": f"{demand['period']}央行净需求；购买量越大，跟随配置分越高，不考虑ETF流量"},
        ],
        "sources": {
            "gold": "World Bank Pink Sheet",
            "macro": "FRED (DFII10, CPIAUCSL, DTWEXBGS)",
            "gdp": "World Bank WDI (NY.GDP.MKTP.CD)",
            "demand": demand["sourceUrl"],
        },
    }


def _fetch_fred(series):
    response = requests.get(FRED_CSV_URL.format(series=series), timeout=REQUEST_TIMEOUT)
    response.raise_for_status()
    rows = []
    for row in csv.DictReader(io.StringIO(response.text)):
        value = number_or_none(row.get(series))
        if value is not None:
            rows.append({"date": row["observation_date"], "value": value})
    if not rows:
        raise ValueError(f"FRED {series} 未返回有效数据")
    return rows


def _fetch_world_bank_gold():
    page = requests.get(WORLD_BANK_COMMODITIES_URL, timeout=REQUEST_TIMEOUT)
    page.raise_for_status()
    match = re.search(r'href=["\']([^"\']+CMO-Historical-Data-Monthly\.xlsx)', page.text, re.I)
    if not match:
        raise ValueError("世界银行页面未找到月度商品价格文件")
    workbook_response = requests.get(urljoin(WORLD_BANK_COMMODITIES_URL, match.group(1)), timeout=REQUEST_TIMEOUT)
    workbook_response.raise_for_status()
    workbook = load_workbook(io.BytesIO(workbook_response.content), read_only=True, data_only=True)
    sheet = workbook["Monthly Prices"]
    all_rows = sheet.iter_rows(values_only=True)
    header = None
    for row_number, row in enumerate(all_rows, start=1):
        if row_number == 5:
            header = row
            break
    gold_column = next(
        (index for index, value in enumerate(header or ()) if str(value).strip().lower() == "gold"),
        None,
    )
    if gold_column is None:
        raise ValueError("世界银行月度商品价格文件缺少 Gold 列")
    rows = []
    for row_number, row in enumerate(all_rows, start=6):
        if row_number < 7:
            continue
        period = str(row[0] or "")
        value = number_or_none(row[gold_column]) if len(row) > gold_column else None
        match = re.fullmatch(r"(\d{4})M(\d{2})", period)
        if match and value is not None:
            rows.append({"date": f"{match.group(1)}-{match.group(2)}-01", "value": value})
    if not rows:
        raise ValueError("世界银行月度黄金价格数据为空")
    return rows


def _fetch_world_gdp():
    response = requests.get(WORLD_BANK_GDP_URL, timeout=REQUEST_TIMEOUT)
    response.raise_for_status()
    payload = response.json()
    records = payload[1] if isinstance(payload, list) and len(payload) > 1 else []
    rows = [
        {"year": int(item["date"]), "value": float(item["value"])}
        for item in records
        if item.get("value") is not None
    ]
    rows.sort(key=lambda row: row["year"])
    if not rows:
        raise ValueError("世界银行全球GDP数据为空")
    return rows


def _read_cache():
    try:
        return json.loads(GOLD_TEMPERATURE_CACHE_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _cache_is_fresh(payload, settings):
    try:
        if payload.get("methodVersion") != 5 or payload.get("settings") != settings:
            return False
        fetched_at = datetime.fromisoformat(payload["fetchedAt"])
        return datetime.now(timezone.utc) - fetched_at < timedelta(hours=float(settings.get("cacheHours", 24)))
    except (KeyError, TypeError, ValueError):
        return False


def _save_cache(payload):
    GOLD_TEMPERATURE_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    temporary = GOLD_TEMPERATURE_CACHE_PATH.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    temporary.replace(GOLD_TEMPERATURE_CACHE_PATH)
    return payload


def _gold_signal(payload, source="World Bank / FRED / WGC"):
    actions = []
    if payload.get("dailyAmount"):
        actions.append({"kind": "dailyBuy", "amount": payload["dailyAmount"], "currency": "CNY",
                        "tier": payload["multiple"], "reason": "黄金组温度计档位"})
    metric = {"date": payload["asOf"], "source": source, "score": payload["score"]}
    return {**payload, "signal": {
        "id": "gold", "monitor": metric, "execution": metric, "actions": actions,
        "stale": payload.get("cacheStatus") == "stale", "degraded": bool(payload.get("warning")),
    }}


def get_gold_temperature(force_refresh=False):
    settings = dict(CONFIG["gold"]["temperature"])
    settings["demandObservation"] = CONFIG["gold"]["temperature"]["demandObservation"]
    if DEMO:
        from trading_system.services.demo import SOURCE, gold_inputs
        payload = calculate_gold_temperature(*gold_inputs(), settings)
        return _gold_signal({**payload, "cacheStatus": "demo", "sources": {key: SOURCE for key in payload["sources"]}}, SOURCE)
    cached = _read_cache()
    if cached and not force_refresh and _cache_is_fresh(cached, settings):
        return _gold_signal({**cached, "cacheStatus": "fresh"})
    with _gold_temperature_lock:
        cached = _read_cache()
        if cached and not force_refresh and _cache_is_fresh(cached, settings):
            return _gold_signal({**cached, "cacheStatus": "fresh"})
        try:
            payload = calculate_gold_temperature(
                _fetch_world_bank_gold(),
                _fetch_fred("CPIAUCSL"),
                _fetch_fred("DFII10"),
                _fetch_fred("DTWEXBGS"),
                _fetch_world_gdp(),
                settings,
            )
            payload["fetchedAt"] = datetime.now(timezone.utc).isoformat()
            payload["settings"] = settings
            return _gold_signal({**_save_cache(payload), "cacheStatus": "refreshed"})
        except Exception as error:
            if cached and cached.get("methodVersion") == 5 and cached.get("settings", settings) == settings:
                return _gold_signal({**cached, "cacheStatus": "stale", "warning": f"刷新失败，使用上次成功数据：{error}"})
            raise
