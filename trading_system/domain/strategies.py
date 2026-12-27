"""Pure calculations shared by strategy pages and reports."""

import math


def number_or_none(value):
    try:
        if isinstance(value, str):
            value = value.replace(",", "").replace("%", "").strip()
        number = float(value)
        return number if math.isfinite(number) else None
    except (TypeError, ValueError):
        return None


def hstech_dca_multiple(level, entry_level=4000, step_percent=5, max_multiple=8, step_mode="percent", entry_inclusive=False):
    """Return a linear daily multiplier; zero means the entry line is not active.

    step_mode can be:
    - "percent": step is percentage (default, for HSTECH)
    - "points": step is absolute points (for CSI500 and similar)

    entry_inclusive activates the base amount exactly at the entry line.
    max_multiple=None leaves the ladder uncapped.
    """
    current = number_or_none(level)
    entry = number_or_none(entry_level)
    step = number_or_none(step_percent)
    if current is None or entry is None or step is None or step <= 0 or current > entry or (current == entry and not entry_inclusive):
        return 0

    distance = entry - current
    if step_mode != "points":
        distance = distance / entry * 100
    multiple = 1 + max(0, math.floor((distance + 1e-9) / step))
    return multiple if max_multiple is None else min(int(max_multiple), multiple)


def hstech_take_profit_stage(level, rules):
    """Return the highest fixed-index-level take-profit stage reached."""
    current = number_or_none(level)
    if current is None:
        return None
    reached = [rule for rule in rules if current >= float(rule["level"])]
    if not reached:
        return None
    rule = reached[-1]
    return {
        "level": float(rule["level"]),
        "portion": float(rule["portion"]),
        "cumulativePortion": sum(float(item["portion"]) for item in reached),
        "label": f'{float(rule["level"]):g}点止盈{float(rule["portion"]):g}%',
    }


def event_buy_tier(drawdown, rule):
    current = number_or_none(drawdown)
    entry = number_or_none(rule.get("entryDrawdown"))
    step = number_or_none(rule.get("drawdownStep"))
    if current is None or entry is None or step is None or step <= 0 or current <= entry + 1e-9:
        return 0
    return max(1, math.ceil((current - entry) / step - 1e-9))


def drawdown_dca_multiple(drawdown, step, entry=None, cap=None):
    multiple = entry_drawdown_dca_multiple(drawdown, entry or 0, step)
    return min(multiple, cap) if cap is not None else multiple


def event_buy_amount(drawdown, rule):
    """Return the strict-threshold buy amount for a fund drawdown ladder."""
    tier = event_buy_tier(drawdown, rule)
    base = number_or_none(rule.get("baseBuyAmount"))
    if not tier or base is None:
        return 0
    if rule.get("buyAmountMode") == "linear":
        return base + (tier - 1) * float(rule["amountIncrement"])
    return base * float(rule.get("amountMultiplier", 2)) ** (tier - 1)


def entry_drawdown_dca_multiple(drawdown, entry_drawdown, step):
    """Return an uncapped multiplier for an inclusive drawdown entry ladder."""
    current = number_or_none(drawdown)
    entry = number_or_none(entry_drawdown)
    increment = number_or_none(step)
    if (
        current is None
        or entry is None
        or increment is None
        or increment <= 0
        or current + 1e-9 < entry
    ):
        return 0
    return 1 + max(0, math.floor((current - entry + 1e-9) / increment))


def entry_index_dca_multiple(level, entry_level, step_points):
    """Return an uncapped multiplier for an inclusive falling-index ladder."""
    current = number_or_none(level)
    entry = number_or_none(entry_level)
    step = number_or_none(step_points)
    if (
        current is None
        or entry is None
        or step is None
        or step <= 0
        or current > entry + 1e-9
    ):
        return 0
    return 1 + max(0, math.floor((entry - current + 1e-9) / step))


def strategy_fund_drawdown(history, lookback=None):
    points = []
    for point in sorted(history.get("points", []), key=lambda row: str(row.get("date") or "")):
        value = number_or_none(point.get("accumulatedNav")) or number_or_none(point.get("nav"))
        if value is not None and value > 0:
            points.append(value)
    if not points:
        raise ValueError("没有可用的历史净值")
    sample = points[-lookback:] if lookback else points
    return max(0.0, (1 - sample[-1] / max(sample)) * 100)


def strategy_fund_swing_metrics(history, anchor_date):
    """Measure drawdown from a configured date and rebound from the low since it."""
    points = []
    for point in history.get("points", []):
        value = number_or_none(point.get("accumulatedNav")) or number_or_none(point.get("nav"))
        date_text = str(point.get("date") or "")[:10]
        if value is not None and value > 0 and date_text:
            points.append((date_text, value))
    points.sort(key=lambda item: item[0])
    if not points:
        raise ValueError("没有可用的历史净值")
    anchor_index = next((index for index, point in enumerate(points) if point[0] == anchor_date), None)
    if anchor_index is None:
        raise ValueError(f"缺少回撤锚点 {anchor_date} 的净值")
    sample = points[anchor_index:]
    anchor_value = sample[0][1]
    trough = min(value for _, value in sample)
    latest = sample[-1][1]
    return {
        "drawdown": max(0.0, (1 - latest / anchor_value) * 100),
        "reboundFromLow": max(0.0, (latest / trough - 1) * 100),
        "anchorDate": anchor_date,
        "anchorValue": anchor_value,
        "trough": trough,
    }


def strategy_holding_return_rate(record):
    """Calculate return using the same holding-snapshot formula as the UI."""
    holding = number_or_none((record or {}).get("holding"))
    total_profit = number_or_none((record or {}).get("totalProfit"))
    if holding is None or total_profit is None:
        return None
    cost = holding - total_profit
    return total_profit / cost * 100 if holding > 0 and cost > 0 else None


def strategy_return_take_profit_stage(return_rate, rules):
    """Return the highest holding-return take-profit stage reached."""
    current = number_or_none(return_rate)
    if current is None:
        return None
    reached = [rule for rule in rules if current >= float(rule["returnRate"])]
    if not reached:
        return None
    rule = reached[-1]
    label = f'收益率{float(rule["returnRate"]):g}%止盈{float(rule["portion"]):g}%'
    if rule.get("closePosition"):
        label += "（清仓）"
    return {
        "returnRate": float(rule["returnRate"]),
        "portion": float(rule["portion"]),
        "cumulativePortion": sum(float(item["portion"]) for item in reached),
        "closePosition": bool(rule.get("closePosition")),
        "label": label,
    }
