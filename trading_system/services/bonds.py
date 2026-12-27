"""Bond-market opportunity scoring and cached temperature service."""

import json
import threading
from collections import deque
from datetime import datetime, timedelta, timezone

from trading_system.runtime import CACHE_ROOT, DEMO
from trading_system.configuration import CONFIG
from trading_system.domain.strategies import number_or_none
from trading_system.repositories.snapshots import _portfolio_snapshot
from trading_system.services.funds import call_akshare, read_cache


BOND_TEMPERATURE_CACHE_PATH = CACHE_ROOT / "bond-temperature.json"
BOND_TEMPERATURE_CACHE_TTL = timedelta(hours=12)
_bond_temperature_lock = threading.Lock()


def read_bond_temperature_cache():
    try:
        return json.loads(BOND_TEMPERATURE_CACHE_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return None


def save_bond_temperature_cache(payload):
    BOND_TEMPERATURE_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    temporary = BOND_TEMPERATURE_CACHE_PATH.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    temporary.replace(BOND_TEMPERATURE_CACHE_PATH)
    return payload


def bond_temperature_cache_is_fresh(payload):
    try:
        fetched_at = datetime.fromisoformat(payload["fetchedAt"])
        return datetime.now(timezone.utc) - fetched_at < BOND_TEMPERATURE_CACHE_TTL
    except (KeyError, TypeError, ValueError):
        return False




def _percentile_rank(values, current, inclusive=False):
    """Return a 0-100 empirical percentile with explicit tie behavior."""
    clean = [number_or_none(value) for value in values]
    clean = [value for value in clean if value is not None]
    current = number_or_none(current)
    if not clean or current is None:
        raise ValueError("计算历史分位的数据不足")
    count = sum(value <= current if inclusive else value < current for value in clean)
    return min(100.0, max(0.0, count / len(clean) * 100))


def _rolling_drawdown_rows(rows, lookback=250):
    """Calculate rolling peak drawdowns in O(n) time."""
    maxima = deque()
    output = []
    for index, row in enumerate(rows):
        value = number_or_none(row.get("value"))
        if value is None or value <= 0:
            continue
        while maxima and maxima[0][0] <= index - lookback:
            maxima.popleft()
        while maxima and maxima[-1][1] <= value:
            maxima.pop()
        maxima.append((index, value))
        output.append({"date": row["date"], "value": max(0.0, (1 - value / maxima[0][1]) * 100)})
    return output


def _history_cutoff(date_text, years):
    latest = datetime.strptime(str(date_text)[:10], "%Y-%m-%d").date()
    try:
        return latest.replace(year=latest.year - int(years))
    except ValueError:
        return latest.replace(year=latest.year - int(years), day=28)


def bond_opportunity_metrics(wealth_rows, yield_rows, settings):
    """Calculate the documented 70/30 category opportunity score."""
    lookback = int(settings["lookbackDays"])
    years = int(settings["historyYears"])
    wealth = sorted(
        ({"date": str(row["date"])[:10], "value": number_or_none(row.get("value"))} for row in wealth_rows),
        key=lambda row: row["date"],
    )
    wealth = [row for row in wealth if row["value"] is not None and row["value"] > 0]
    yields = sorted(
        ({"date": str(row["date"])[:10], "value": number_or_none(row.get("value"))} for row in yield_rows),
        key=lambda row: row["date"],
    )
    yields = [row for row in yields if row["value"] is not None]
    if len(wealth) < lookback or len(yields) < 500:
        raise ValueError("债券指数历史样本不足")
    drawdowns = _rolling_drawdown_rows(wealth, lookback)
    cutoff = _history_cutoff(min(wealth[-1]["date"], yields[-1]["date"]), years)
    drawdown_history = [row["value"] for row in drawdowns if datetime.strptime(row["date"], "%Y-%m-%d").date() >= cutoff]
    yield_history = [row["value"] for row in yields if datetime.strptime(row["date"], "%Y-%m-%d").date() >= cutoff]
    if len(drawdown_history) < 500 or len(yield_history) < 500:
        raise ValueError("近五年债券指数有效样本不足 500 个")
    current_drawdown = drawdowns[-1]["value"]
    current_yield = yields[-1]["value"]
    drawdown_percentile = _percentile_rank(drawdown_history, current_drawdown, inclusive=False)
    yield_percentile = _percentile_rank(yield_history, current_yield, inclusive=True)
    score = (
        drawdown_percentile * float(settings["drawdownWeight"])
        + yield_percentile * float(settings["yieldWeight"])
    ) / 100
    return {
        "asOf": min(wealth[-1]["date"], yields[-1]["date"]),
        "score": round(score, 1),
        "drawdown": round(current_drawdown, 4),
        "drawdownPercentile": round(drawdown_percentile, 1),
        "yield": round(current_yield, 4),
        "yieldPercentile": round(yield_percentile, 1),
        "return20": round((wealth[-1]["value"] / wealth[-21]["value"] - 1) * 100, 4) if len(wealth) > 20 else None,
        "sampleSize": min(len(drawdown_history), len(yield_history)),
    }


def _bond_index_rows(frame):
    if frame is None or frame.empty or not {"date", "value"}.issubset(frame.columns):
        raise ValueError("中债指数未返回 date/value 数据")
    rows = []
    for _, row in frame.iterrows():
        value = number_or_none(row.get("value"))
        date_value = row.get("date")
        if value is None or date_value is None:
            continue
        rows.append({
            "date": date_value.strftime("%Y-%m-%d") if hasattr(date_value, "strftime") else str(date_value)[:10],
            "value": value,
        })
    rows.sort(key=lambda row: row["date"])
    return rows


def fetch_bond_benchmark_segment(index_category, period):
    if DEMO:
        from trading_system.services.demo import bond_segment
        return bond_segment(index_category, period)
    import akshare as ak

    wealth = call_akshare(
        ak.bond_index_general_cbond,
        index_category=index_category,
        indicator="财富",
        period=period,
    )
    average_yield = call_akshare(
        ak.bond_index_general_cbond,
        index_category=index_category,
        indicator="平均市值法到期收益率",
        period=period,
    )
    return _bond_index_rows(wealth), _bond_index_rows(average_yield)


def _fund_temperature_metrics(fund, settings):
    history = read_cache(fund["code"])
    if not history:
        return {"code": fund["code"], "name": fund["name"], "status": "missing", "message": "暂无本地净值缓存"}
    rows = []
    for point in history.get("points", []):
        value = number_or_none(point.get("accumulatedNav")) or number_or_none(point.get("nav"))
        if value is not None and value > 0 and point.get("date"):
            rows.append({"date": str(point["date"])[:10], "value": value})
    rows.sort(key=lambda row: row["date"])
    if len(rows) < int(settings["lookbackDays"]):
        return {"code": fund["code"], "name": fund["name"], "status": "insufficient", "message": "历史净值样本不足"}
    drawdowns = _rolling_drawdown_rows(rows, int(settings["lookbackDays"]))
    cutoff = _history_cutoff(rows[-1]["date"], settings["historyYears"])
    samples = [row["value"] for row in drawdowns if datetime.strptime(row["date"], "%Y-%m-%d").date() >= cutoff]
    current = drawdowns[-1]["value"]
    percentile = _percentile_rank(samples, current, inclusive=False)
    daily_losses = [max(0.0, (1 - rows[index]["value"] / rows[index - 1]["value"]) * 100) for index in range(1, len(rows))]
    current_loss = daily_losses[-1] if daily_losses else 0
    loss_percentile = _percentile_rank(daily_losses, current_loss, inclusive=False) if daily_losses else 0
    latest_date = datetime.strptime(rows[-1]["date"], "%Y-%m-%d").date()
    stale = not DEMO and (datetime.now().date() - latest_date).days > 10
    anomalous = current_loss > 0 and loss_percentile >= 99
    return {
        "code": fund["code"],
        "name": fund["name"],
        "status": "ready",
        "asOf": rows[-1]["date"],
        "drawdown": round(current, 4),
        "drawdownPercentile": round(percentile, 1),
        "confirmed": percentile >= float(settings["fundConfirmationPercentile"]) and not stale and not anomalous,
        "stale": stale,
        "anomalous": anomalous,
    }


def _opportunity_label(score):
    if score is None:
        return "数据不足"
    if score < 40:
        return "偏热"
    if score < 60:
        return "温和"
    if score < 75:
        return "转凉"
    if score < 80:
        return "较冷"
    if score < 90:
        return "冷"
    return "极冷"


def _opportunity_tier(score, drawdown_percentile, tranches):
    reached = [
        item for item in tranches
        if score >= float(item["opportunityScore"])
        and drawdown_percentile >= float(item["drawdownPercentile"])
    ]
    return reached[-1] if reached else None


def _bond_temperature_formula(settings):
    drawdown_weight = float(settings["drawdownWeight"])
    yield_weight = float(settings["yieldWeight"])
    return f"{drawdown_weight:g}% × 回撤分位 + {yield_weight:g}% × 到期收益率分位"



def _bond_invested_principal(record):
    """Return contributed principal so market gains/losses do not change the planned gap."""
    holding = number_or_none((record or {}).get("holding"))
    if holding is None:
        return None
    total_profit = number_or_none((record or {}).get("totalProfit"))
    return max(holding - total_profit, 0.0) if total_profit is not None else max(holding, 0.0)


def _category_fund_proxy(funds, settings):
    ready = []
    for fund in funds:
        metrics = _fund_temperature_metrics(fund, settings)
        if metrics.get("status") == "ready":
            ready.append((metrics, float(fund["ratio"])))
    if not ready:
        raise ValueError("类别内没有可用的基金净值缓存")
    weight = sum(item[1] for item in ready)
    score = sum(item[0]["drawdownPercentile"] * item[1] for item in ready) / weight
    drawdown = sum(item[0]["drawdown"] * item[1] for item in ready) / weight
    return {
        "score": round(score, 1),
        "drawdown": round(drawdown, 4),
        "drawdownPercentile": round(score, 1),
        "yield": None,
        "yieldPercentile": None,
        "return20": None,
        "sampleSize": None,
        "asOf": min(item[0]["asOf"] for item in ready),
    }


def _active_bond_categories():
    return {category["id"]: category for category in CONFIG["bonds"]["categories"] if category["ratio"] > 0}


def _active_bond_funds(category):
    return [fund for fund in category["funds"] if fund["ratio"] > 0]


def calculate_bond_temperature():
    settings = CONFIG["bonds"]["temperature"]
    snapshot = _portfolio_snapshot()
    categories = []
    for category in _active_bond_categories().values():
        funds = _active_bond_funds(category)
        benchmark = settings["benchmarks"][category["id"]]
        segment_metrics = []
        errors = []
        for period in benchmark["segments"]:
            try:
                wealth, average_yield = fetch_bond_benchmark_segment(benchmark["indexCategory"], period)
                segment_metrics.append({
                    "period": period,
                    **bond_opportunity_metrics(wealth, average_yield, settings),
                })
            except Exception as error:
                errors.append(f"{period}: {error}")
        degraded = len(segment_metrics) != len(benchmark["segments"])
        if degraded:
            market = _category_fund_proxy(funds, settings)
            segment_metrics = []
        else:
            numeric_fields = ("score", "drawdown", "drawdownPercentile", "yield", "yieldPercentile", "return20")
            market = {
                field: round(sum(item[field] for item in segment_metrics if item[field] is not None) / sum(item[field] is not None for item in segment_metrics), 4 if field in {"drawdown", "yield", "return20"} else 1)
                for field in numeric_fields
            }
            market["asOf"] = min(item["asOf"] for item in segment_metrics)
            market["sampleSize"] = min(item["sampleSize"] for item in segment_metrics)
        fund_items = []
        remaining = 0.0
        for fund in funds:
            metrics = _fund_temperature_metrics(fund, settings)
            target = float(CONFIG["bonds"]["total"]) * float(fund["ratio"]) / 100
            position = snapshot.get("bonds", {}).get(fund.get("id", fund["code"])) or {}
            holding = number_or_none(position.get("holding"))
            invested_principal = _bond_invested_principal(position)
            gap = max(target - invested_principal, 0.0) if invested_principal is not None else None
            if gap is not None:
                remaining += gap
            fund_items.append({
                **metrics,
                "id": fund.get("id", fund["code"]),
                "name": fund["name"],
                "target": target,
                "holding": holding,
                "investedPrincipal": invested_principal,
                "remaining": gap,
            })
        tier = None if degraded else _opportunity_tier(market["score"], market["drawdownPercentile"], settings["tranches"])
        risk_review = any(item.get("anomalous") for item in fund_items)
        for fund_item in fund_items:
            fund_item["eligible"] = bool(
                tier and fund_item.get("confirmed") and (fund_item.get("remaining") or 0) > 0 and not risk_review
            )
        categories.append({
            "id": category["id"],
            "title": category["title"],
            "riskType": category["riskType"],
            "duration": category["duration"],
            "color": category["color"],
            "benchmark": benchmark["indexCategory"],
            "segments": segment_metrics,
            **market,
            "label": _opportunity_label(market["score"]),
            "remaining": round(remaining, 2),
            "degraded": degraded,
            "errors": errors,
            "riskReviewRequired": risk_review,
            "tier": tier["tier"] if tier else 0,
            "tranchePortion": tier["portion"] if tier else 0,
            "actionable": any(item["eligible"] for item in fund_items),
            "funds": fund_items,
        })
    weighted = [item for item in categories if item["remaining"] > 0]
    denominator = sum(item["remaining"] for item in weighted)
    score = sum(item["score"] * item["remaining"] for item in weighted) / denominator if denominator else None
    as_of_dates = [item["asOf"] for item in categories if item.get("asOf")]
    return {
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "asOf": min(as_of_dates) if as_of_dates else None,
        "snapshotAsOf": snapshot.get("asOf"),
        "source": "中债指数（AKShare）",
        "formula": _bond_temperature_formula(settings),
        "score": round(score, 1) if score is not None else None,
        "label": _opportunity_label(score),
        "remaining": round(denominator, 2),
        "available": round(denominator, 2),
        "degraded": any(item["degraded"] for item in categories),
        "actionable": any(item["actionable"] for item in categories),
        "categories": categories,
    }


def refresh_bond_temperature_context(payload):
    """Refresh holdings and fund confirmation without re-downloading market history."""
    result = json.loads(json.dumps(payload, ensure_ascii=False))
    settings = CONFIG["bonds"]["temperature"]
    snapshot = _portfolio_snapshot()
    categories_by_id = _active_bond_categories()
    result["categories"] = [
        category for category in result.get("categories", []) if category.get("id") in categories_by_id
    ]
    for category_payload in result["categories"]:
        category = categories_by_id[category_payload["id"]]
        if not category_payload.get("degraded"):
            drawdown_percentile = number_or_none(category_payload.get("drawdownPercentile"))
            yield_percentile = number_or_none(category_payload.get("yieldPercentile"))
            if drawdown_percentile is not None and yield_percentile is not None:
                category_payload["score"] = round((
                    drawdown_percentile * float(settings["drawdownWeight"])
                    + yield_percentile * float(settings["yieldWeight"])
                ) / 100, 1)
                category_payload["label"] = _opportunity_label(category_payload["score"])
        remaining = 0.0
        fund_items = []
        for fund in _active_bond_funds(category):
            metrics = _fund_temperature_metrics(fund, settings)
            target = float(CONFIG["bonds"]["total"]) * float(fund["ratio"]) / 100
            position = snapshot.get("bonds", {}).get(fund.get("id", fund["code"])) or {}
            holding = number_or_none(position.get("holding"))
            invested_principal = _bond_invested_principal(position)
            gap = max(target - invested_principal, 0.0) if invested_principal is not None else None
            if gap is not None:
                remaining += gap
            fund_items.append({
                **metrics,
                "id": fund.get("id", fund["code"]),
                "name": fund["name"],
                "target": target,
                "holding": holding,
                "investedPrincipal": invested_principal,
                "remaining": gap,
            })
        tier = None if category_payload.get("degraded") else _opportunity_tier(
            category_payload["score"], category_payload["drawdownPercentile"], settings["tranches"]
        )
        risk_review = any(item.get("anomalous") for item in fund_items)
        for fund_item in fund_items:
            fund_item["eligible"] = bool(
                tier and fund_item.get("confirmed") and (fund_item.get("remaining") or 0) > 0 and not risk_review
            )
        category_payload.update({
            "remaining": round(remaining, 2),
            "riskReviewRequired": risk_review,
            "tier": tier["tier"] if tier else 0,
            "tranchePortion": tier["portion"] if tier else 0,
            "actionable": any(item["eligible"] for item in fund_items),
            "funds": fund_items,
        })
    categories = result["categories"]
    weighted = [item for item in categories if item.get("remaining", 0) > 0]
    denominator = sum(item["remaining"] for item in weighted)
    score = sum(item["score"] * item["remaining"] for item in weighted) / denominator if denominator else None
    result.update({
        "asOf": min((item["asOf"] for item in categories if item.get("asOf")), default=None),
        "degraded": any(item.get("degraded") for item in categories),
        "snapshotAsOf": snapshot.get("asOf"),
        "formula": _bond_temperature_formula(settings),
        "score": round(score, 1) if score is not None else None,
        "label": _opportunity_label(score),
        "remaining": round(denominator, 2),
        "available": round(denominator, 2),
        "actionable": any(item.get("actionable") for item in categories),
    })
    actions = [
        {"kind": "topup", "id": fund["id"], "name": fund["name"], "tier": category["tier"],
         "portion": category["tranchePortion"], "currency": "CNY", "budgetGap": fund["remaining"],
         "reason": "类别机会值与基金确认达到阈值"}
        for category in categories for fund in category["funds"] if fund.get("eligible")
    ]
    result["signal"] = {
        "id": "bonds", "monitor": {"date": result["asOf"], "score": result["score"]},
        "execution": {"date": result["asOf"], "source": "虚构离线样本" if DEMO else "中债指数"},
        "stale": bool(result.get("usingCache")), "degraded": result["degraded"], "actions": actions,
    }
    return result


def _read_usable_bond_temperature_cache():
    cached = read_bond_temperature_cache()
    if cached is None:
        return None
    active_ids = _active_bond_categories().keys()
    cached_categories = [item for item in cached.get("categories", []) if item.get("id") in active_ids]
    if active_ids != {item["id"] for item in cached_categories}:
        return None
    return {
        **cached,
        "categories": cached_categories,
        "degraded": any(item.get("degraded") for item in cached_categories),
    }


def get_bond_temperature(force_refresh=False):
    if DEMO:
        return refresh_bond_temperature_context(calculate_bond_temperature())
    cached = _read_usable_bond_temperature_cache()
    if cached and not force_refresh and bond_temperature_cache_is_fresh(cached):
        return refresh_bond_temperature_context(cached)
    with _bond_temperature_lock:
        cached = _read_usable_bond_temperature_cache()
        if cached and not force_refresh and bond_temperature_cache_is_fresh(cached):
            return refresh_bond_temperature_context(cached)
        try:
            payload = calculate_bond_temperature()
            # A transient upstream failure must not replace the last complete
            # market snapshot with a partially degraded result.
            if payload.get("degraded") and cached and not cached.get("degraded"):
                fallback = dict(cached)
                fallback["usingCache"] = True
                fallback["warning"] = "债券指数接口部分不可用，已保留上一次完整市场数据。"
                return refresh_bond_temperature_context(fallback)
            return refresh_bond_temperature_context(save_bond_temperature_cache(payload))
        except Exception as error:
            if not cached:
                raise
            fallback = dict(cached)
            fallback["usingCache"] = True
            fallback["warning"] = f"市场数据更新失败，正在使用上次缓存：{error}"
            return refresh_bond_temperature_context(fallback)

