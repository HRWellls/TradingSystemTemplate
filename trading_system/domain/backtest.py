"""Dollar-cost-averaging backtest calculations."""

from bisect import bisect_right
from datetime import datetime, timedelta, timezone

from trading_system.configuration import STOCK_MUTUAL_FUNDS
from trading_system.domain.strategies import drawdown_dca_multiple, number_or_none


BACKTEST_STRATEGIES = {
    item["id"]: {
        "code": item["code"],
        "base_amount": item["dailyAmount"],
        "currency": item["dailyCurrency"],
        "step": item["step"],
        "start_drawdown": item.get("startDrawdown"),
        "max_multiple": item["maxMultiple"],
        "drawdown_benchmark": item.get("drawdownBenchmark"),
    }
    for item in STOCK_MUTUAL_FUNDS if item.get("enabled", True)
}
BACKTEST_PERIODS = {
    "1m": {"months": 1, "label": "过去一个月"},
    "3m": {"months": 3, "label": "过去三个月"},
    "6m": {"months": 6, "label": "过去六个月"},
    "1y": {"months": 12, "label": "过去一年"},
    "3y": {"months": 36, "label": "过去三年"},
    "5y": {"months": 60, "label": "过去五年"},
    "10y": {"months": 120, "label": "过去十年"},
    "all": {"months": None, "label": "成立以来"},
}


def months_earlier(value, months):
    month_index = value.year * 12 + value.month - 1 - months
    year, zero_based_month = divmod(month_index, 12)
    month = zero_based_month + 1
    if month == 12:
        next_month = value.replace(year=year + 1, month=1, day=1)
    else:
        next_month = value.replace(year=year, month=month + 1, day=1)
    last_day = (next_month - timedelta(days=1)).day
    return value.replace(year=year, month=month, day=min(value.day, last_day))


def calculate_dca_backtest(code, history, period="1y", signal_history=None, component_id=None):
    matches = [item for item in BACKTEST_STRATEGIES.values() if item["code"] == code]
    strategy = BACKTEST_STRATEGIES.get(component_id) if component_id else matches[0] if len(matches) == 1 else None
    if strategy and strategy["code"] != code:
        strategy = None
    if strategy is None:
        raise ValueError("该基金暂未配置回测程序")
    period_config = BACKTEST_PERIODS.get(period)
    if period_config is None:
        raise ValueError("不支持的回测周期")

    valid_points = []
    for point in history.get("points", []):
        nav = number_or_none(point.get("nav"))
        accumulated_nav = number_or_none(point.get("accumulatedNav"))
        try:
            point_date = datetime.strptime(point.get("date", ""), "%Y-%m-%d").date()
        except (TypeError, ValueError):
            continue
        if nav is not None and nav > 0:
            signal_nav = accumulated_nav if accumulated_nav is not None and accumulated_nav > 0 else nav
            valid_points.append({
                "date": point_date,
                "dateText": point_date.isoformat(),
                "nav": nav,
                "signalNav": signal_nav,
                "dividendGap": signal_nav - nav if accumulated_nav is not None else None,
            })

    if len(valid_points) < 2:
        raise ValueError("没有足够的历史净值用于回测")
    valid_points.sort(key=lambda point: point["date"])
    benchmark = strategy.get("drawdown_benchmark")
    if benchmark:
        benchmark_points = []
        for point in (signal_history or {}).get("history", []):
            value = number_or_none(point.get("close"))
            try:
                point_date = datetime.strptime(point.get("date", ""), "%Y-%m-%d").date()
            except (TypeError, ValueError):
                continue
            if value is not None and value > 0:
                benchmark_points.append((point_date, value))
        benchmark_points.sort()
        if not benchmark_points:
            raise ValueError(f"{benchmark['name']}没有足够的历史行情用于回测")
        benchmark_dates = [point[0] for point in benchmark_points]
        aligned_points = []
        for point in valid_points:
            benchmark_index = bisect_right(benchmark_dates, point["date"]) - 1
            if benchmark_index >= 0:
                aligned_points.append({**point, "signalNav": benchmark_points[benchmark_index][1]})
        valid_points = aligned_points
    if len(valid_points) < 2:
        raise ValueError("没有足够的对齐行情用于回测")
    months = period_config["months"]
    if months is None:
        points = valid_points
    else:
        cutoff = months_earlier(valid_points[-1]["date"], months)
        points = [point for point in valid_points if point["date"] >= cutoff]
    if len(points) < 2:
        raise ValueError(f"{period_config['label']}没有足够的历史净值用于回测")

    known_peak = points[0]["signalNav"]
    known_drawdown = 0.0
    strategy_shares = 0.0
    strategy_invested = 0.0
    fixed_shares = 0.0
    fixed_invested = 0.0
    highest_multiple = 0 if strategy.get("start_drawdown") is not None else 1
    multiple_days = [0] * (strategy["max_multiple"] + 1)
    known_dividend_gap = points[0]["dividendGap"]
    strategy_dividends_reinvested = 0.0
    fixed_dividends_reinvested = 0.0
    series = []

    for point in points:
        dividend_per_share = 0.0
        dividend_gap = point["dividendGap"]
        if dividend_gap is not None and known_dividend_gap is None:
            known_dividend_gap = dividend_gap
        elif dividend_gap is not None:
            gap_increase = dividend_gap - known_dividend_gap
            if gap_increase > 0.0005:
                dividend_per_share = gap_increase
                known_dividend_gap = dividend_gap
        if dividend_per_share:
            strategy_dividend = strategy_shares * dividend_per_share
            fixed_dividend = fixed_shares * dividend_per_share
            strategy_shares += strategy_dividend / point["nav"]
            fixed_shares += fixed_dividend / point["nav"]
            strategy_dividends_reinvested += strategy_dividend
            fixed_dividends_reinvested += fixed_dividend

        drawdown = max(0.0, -known_drawdown)
        start_drawdown = strategy.get("start_drawdown")
        multiple = drawdown_dca_multiple(drawdown, strategy["step"], start_drawdown, strategy["max_multiple"])
        strategy_amount = strategy["base_amount"] * multiple
        strategy_invested += strategy_amount
        strategy_shares += strategy_amount / point["nav"]
        fixed_invested += strategy["base_amount"]
        fixed_shares += strategy["base_amount"] / point["nav"]
        highest_multiple = max(highest_multiple, multiple)
        multiple_days[multiple] += 1

        strategy_value = strategy_shares * point["nav"]
        fixed_value = fixed_shares * point["nav"]
        series.append({
            "date": point["dateText"],
            "multiple": multiple,
            "signalDrawdown": known_drawdown,
            "strategyInvested": strategy_invested,
            "strategyValue": strategy_value,
            "strategyProfit": strategy_value - strategy_invested,
            "strategyReturn": (strategy_value / strategy_invested - 1) * 100 if strategy_invested > 0 else None,
            "fixedInvested": fixed_invested,
            "fixedValue": fixed_value,
            "fixedProfit": fixed_value - fixed_invested,
            "dividendPerShare": dividend_per_share,
        })

        known_peak = max(known_peak, point["signalNav"])
        known_drawdown = (point["signalNav"] / known_peak - 1) * 100

    final = series[-1]
    return {
        "fundCode": code,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "period": {
            "key": period,
            "label": period_config["label"],
            "start": points[0]["dateText"],
            "end": points[-1]["dateText"],
            "navDays": len(points),
        },
        "strategy": {
            "baseAmount": strategy["base_amount"],
            "currency": strategy["currency"],
            "step": strategy["step"],
            "startDrawdown": strategy.get("start_drawdown"),
            "maxMultiple": strategy["max_multiple"],
            "signal": "previous-benchmark-close-day-drawdown" if benchmark else "previous-nav-day-drawdown",
            "signalName": benchmark["name"] if benchmark else "基金累计净值",
            "drawdownBasis": "rolling-period-high-benchmark-close" if benchmark else "rolling-period-high-accumulated-nav",
            "dividendMode": "reinvested",
            "feesIncluded": False,
            "topupsIncluded": False,
        },
        "metrics": {
            "strategyInvested": final["strategyInvested"],
            "strategyValue": final["strategyValue"],
            "strategyProfit": final["strategyProfit"],
            "strategyReturn": final["strategyReturn"],
            "fixedProfit": final["fixedProfit"],
            "excessProfit": final["strategyProfit"] - final["fixedProfit"],
            "strategyDividendsReinvested": strategy_dividends_reinvested,
            "fixedDividendsReinvested": fixed_dividends_reinvested,
            "highestMultiple": highest_multiple,
            "multipleDays": multiple_days,
        },
        "series": series,
    }

