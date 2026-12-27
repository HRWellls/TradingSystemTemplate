"""Shared fund signals for the dashboard, previews, and reports."""

import math

from trading_system.domain.strategies import (
    drawdown_dca_multiple,
    event_buy_amount,
    event_buy_tier,
    number_or_none,
    strategy_fund_drawdown,
    strategy_fund_swing_metrics,
    strategy_holding_return_rate,
    strategy_return_take_profit_stage,
)
from trading_system.services.securities import dgro_topup_signal


def positive_number(value):
    number = number_or_none(value)
    return number if number is not None and number > 0 else None


def calculate_fund_signal(item, history, signal_history=None):
    """Evaluate the configured daily ladder using NAV or benchmark history."""
    valid_points = []
    for point in history.get("points", []):
        nav = positive_number(point.get("nav"))
        accumulated_nav = positive_number(point.get("accumulatedNav"))
        date_text = str(point.get("date") or "")[:10]
        if nav is None or not date_text:
            continue
        valid_points.append({
            "date": date_text,
            "nav": nav,
            "signalNav": accumulated_nav if accumulated_nav is not None else nav,
        })

    if not valid_points:
        raise ValueError("没有可用的历史净值")
    step = positive_number(item.get("step"))
    max_multiple = int(item.get("maxMultiple") or 0)
    if step is None or max_multiple < 1:
        raise ValueError("定投步长或最大倍率配置无效")

    valid_points.sort(key=lambda point: point["date"])
    latest = valid_points[-1]
    fund_peak = max(point["signalNav"] for point in valid_points)
    fund_drawdown = max(0.0, (1 - latest["signalNav"] / fund_peak) * 100)
    benchmark = item.get("drawdownBenchmark")
    signal_points = valid_points
    signal_source = history
    if benchmark:
        signal_points = []
        for point in (signal_history or {}).get("history", []):
            close = positive_number(point.get("close"))
            date_text = str(point.get("date") or "")[:10]
            if close is not None and date_text:
                signal_points.append({"date": date_text, "signalNav": close})
        if not signal_points:
            raise ValueError(f"{benchmark['name']}没有可用的历史行情")
        signal_points.sort(key=lambda point: point["date"])
        signal_source = signal_history
    latest_signal = signal_points[-1]
    historical_peak = max(point["signalNav"] for point in signal_points)
    drawdown = max(0.0, (1 - latest_signal["signalNav"] / historical_peak) * 100)
    start_drawdown = positive_number(item.get("startDrawdown"))
    multiple = drawdown_dca_multiple(drawdown, step, start_drawdown, max_multiple)
    base_amount = positive_number(item.get("dailyAmount"))
    if base_amount is None:
        raise ValueError("基础定投金额配置无效")

    topup = next((rule for rule in reversed(item.get("topups", [])) if drawdown + 1e-9 >= rule[0]), None)
    data = {
        "id": item.get("id"),
        "code": item.get("code"),
        "name": item.get("shortName") or item.get("name") or item.get("code"),
        "fullName": item.get("name"),
        "latestDate": latest["date"],
        "latestNav": latest["nav"],
        "signalDate": latest_signal["date"],
        "signalName": benchmark["name"] if benchmark else "基金累计净值",
        "fundDrawdown": fund_drawdown,
        "topup": {"threshold": topup[0], "amount": topup[1],
                  "currency": item.get("topupCurrency", item.get("dailyCurrency", "CNY"))} if topup else None,
        "drawdown": drawdown,
        "multiple": multiple,
        "baseAmount": base_amount,
        "currentAmount": base_amount * multiple,
        "currency": item.get("dailyCurrency", "CNY"),
        "source": signal_source.get("source"),
        "fetchedAt": signal_source.get("fetchedAt"),
        "warning": signal_source.get("warning") or history.get("warning"),
    }


    data["strategy"] = "entryDrawdownDca" if start_drawdown is not None else "linearDrawdownDca"
    return with_actions(data, history, signal_source)


def _multi_strategy_signal(
    item, history=None, hstech_status=None,
    index_level_status=None, portfolio_record=None, security_status=None, csi500_status=None
):
    strategy = item.get("strategy")
    signal = {
        "id": item.get("id"),
        "code": item.get("code"),
        "name": item.get("shortName") or item.get("name") or item.get("code"),
        "group": item.get("group"),
        "strategy": strategy,
    }

    if item.get("instrumentType") == "listedEtf":
        if not security_status:
            raise ValueError("上市 ETF 行情不可用")
        topup = dgro_topup_signal(security_status.get("drawdown"), item["topups"])
        amount = float(topup.get("amount") or 0)
        signal.update({
            "status": f'{float(topup["threshold"]):g}%档补仓' if amount else f'等待 {float(item["topups"][0][0]):g}% 回撤',
            "drawdown": float(security_status.get("drawdown") or 0),
            "tier": int(topup.get("tier") or 0),
            "currentAmount": amount,
            "currency": item.get("currency", "USD"),
            "latestPrice": float(security_status["latestPrice"]),
            "latestDate": security_status.get("asOf"),
        })
        return signal

    if strategy == "smileCurveSwing":
        # Determine which index status to use
        index_code = item.get("indexCode")
        if index_level_status:
            market_status = index_level_status
        elif index_code == "HSTECH":
            market_status = hstech_status
            if not market_status:
                raise ValueError("恒生科技指数行情不可用")
        elif index_code == "1B0905":
            market_status = csi500_status
            if not market_status:
                raise ValueError("中证500指数行情不可用")
        else:
            market_status = index_level_status
            if not market_status:
                raise ValueError(f"指数 {index_code} 行情不可用")
        if history is None:
            raise ValueError("基金历史净值不可用")
        multiple = int(market_status.get("multiple") or 0)
        phase_label = market_status.get("phaseLabel")
        index_close = float(market_status["close"])
        market_taking_profit = market_status.get("status") == "takingProfit"
        holding = number_or_none((portfolio_record or {}).get("holding"))
        uninvested = holding == 0 and (market_taking_profit or not multiple)
        taking_profit = market_taking_profit and not uninvested
        latest_date = max(
            (str(point.get("date"))[:10] for point in history.get("points", []) if point.get("date")),
            default=None,
        )
        signal.update({
            "status": item.get("uninvestedLabel", "等待回撤") if uninvested else phase_label or (f"{multiple}倍定投" if multiple else "等待回撤"),
            "multiple": 0 if uninvested else multiple,
            "currentAmount": 0 if uninvested else float(item["baseAmount"]) * multiple,
            "currency": item.get("dailyCurrency", "CNY"),
            "drawdown": strategy_fund_drawdown(history, 250),
            "indexClose": index_close,
            "signalDate": market_status.get("date"),
            "indexTakeProfitLevel": market_status.get("takeProfitLevel"),
            "indexTakeProfitPortion": market_status.get("takeProfitPortion"),
            "cumulativeTakeProfitPortion": market_status.get("cumulativeTakeProfitPortion"),
            "holdingStatus": "unknown" if holding is None else "zero" if holding == 0 else "held",
            "takeProfitNeedsReview": market_taking_profit and holding is None,
            "takingProfit": taking_profit,
            "uninvested": uninvested,
            "takeProfitLevel": market_status.get("takeProfitLevel") if taking_profit else None,
            "takeProfitPortion": float(market_status.get("takeProfitPortion") or 0) if taking_profit else 0,
            "latestDate": latest_date,
        })
        return signal

    if strategy == "entryIndexDca":
        if not index_level_status:
            raise ValueError(f'{item.get("indexName", item.get("indexCode", "指数"))}行情不可用')
        multiple = int(index_level_status.get("multiple") or 0)
        index_close = float(index_level_status["close"])
        signal.update({
            "status": f"{multiple}倍定投" if multiple else "等待回撤",
            "multiple": multiple,
            "currentAmount": float(item["baseAmount"]) * multiple,
            "currency": item.get("dailyCurrency", "CNY"),
            "drawdown": max(0.0, (1 - index_close / float(item["entryLevel"])) * 100),
            "indexClose": index_close,
            "latestDate": index_level_status.get("date"),
        })
        return signal

    if history is None:
        raise ValueError("基金历史净值不可用")
    latest_date = max(
        (str(point.get("date"))[:10] for point in history.get("points", []) if point.get("date")),
        default=None,
    )
    if strategy == "eventBuy":
        drawdown = strategy_fund_drawdown(history, item.get("drawdownLookback", 250))
        tier = event_buy_tier(drawdown, item)
        amount = event_buy_amount(drawdown, item)
        dca_base_amount = number_or_none(item.get("dcaBaseAmount"))
        dca_multiple = tier + 1 if dca_base_amount is not None else 0
        status = f"{tier}档补仓" if tier else "等待回撤"
        if dca_base_amount is not None:
            status = f"{dca_multiple}档定投 · {f'{tier}档补仓' if tier else '等待补仓'}"
        signal.update({
            "status": status,
            "drawdown": drawdown,
            "tier": tier,
            "currentAmount": amount,
            "dcaMultiple": dca_multiple,
            "currentDcaAmount": dca_base_amount * dca_multiple if dca_base_amount is not None else 0,
            "currency": "CNY",
            "latestDate": latest_date,
        })
        return signal
    if strategy == "linearDrawdownDca":
        drawdown = strategy_fund_drawdown(history)
        multiple = drawdown_dca_multiple(drawdown, item["step"], cap=item["maxMultiple"])
        topup = next((rule for rule in reversed(item.get("topups", [])) if drawdown + 1e-9 >= rule[0]), None)
        if topup:
            signal["topup"] = {"threshold": topup[0], "amount": topup[1],
                               "currency": item.get("topupCurrency", item["dailyCurrency"])}
        signal.update({
            "status": f"{multiple}倍定投",
            "drawdown": drawdown,
            "multiple": multiple,
            "currentAmount": float(item["baseAmount"]) * multiple,
            "currency": item.get("dailyCurrency", "CNY"),
            "latestDate": latest_date,
        })
        return signal
    if strategy == "entryDrawdownDca":
        drawdown = strategy_fund_drawdown(history)
        multiple = drawdown_dca_multiple(drawdown, item["drawdownStep"], item["entryDrawdown"], item.get("maxMultiple"))
        signal.update({
            "status": f"{multiple}倍定投" if multiple else "等待回撤",
            "drawdown": drawdown,
            "multiple": multiple,
            "currentAmount": float(item["baseAmount"]) * multiple,
            "currency": item.get("dailyCurrency", "CNY"),
            "latestDate": latest_date,
        })
        return signal
    if strategy == "swingDrawdownDca":
        swing = strategy_fund_swing_metrics(history, item["drawdownAnchorDate"])
        drawdown = swing["drawdown"]
        rebound = swing["reboundFromLow"]
        return_rate = strategy_holding_return_rate(portfolio_record)
        take_profit = strategy_return_take_profit_stage(return_rate, item["takeProfitLevels"])
        stopped = not take_profit and rebound + 1e-8 >= float(item["stopDcaReboundFromLow"])
        multiple = 0 if take_profit or stopped else min(
            int(item["maxMultiple"]),
            1 + math.floor(drawdown / float(item["step"]) + 1e-9),
        )
        signal.update({
            "status": take_profit["label"] if take_profit else (
                f"反弹{float(item['stopDcaReboundFromLow']):g}%停止定投" if stopped else f"{multiple}倍定投"
            ),
            "drawdown": drawdown,
            "reboundFromLow": rebound,
            "returnRate": return_rate,
            "multiple": multiple,
            "currentAmount": float(item["baseAmount"]) * multiple,
            "currency": item.get("dailyCurrency", "CNY"),
            "takingProfit": bool(take_profit),
            "takeProfitReturnRate": take_profit["returnRate"] if take_profit else None,
            "takeProfitPortion": take_profit["portion"] if take_profit else 0,
            "closePosition": take_profit["closePosition"] if take_profit else False,
            "dcaStopped": stopped,
            "latestDate": latest_date,
        })
        return signal
    raise ValueError(f"不支持的多策略类型：{strategy}")


def with_actions(signal, monitoring_data, execution_data):
    """Attach market provenance and presentation-independent actions."""
    sources = [data for data in (monitoring_data, execution_data) if data]
    stale = any(
        data.get("stale") or data.get("warning") or data.get("cacheStatus") in {"stale", "queued", "refreshing", "error"}
        for data in sources
    )
    execution_data = execution_data or {}
    monitoring_data = monitoring_data or {}
    actions = []
    currency = signal.get("currency", "CNY")
    if signal.get("multiple") and signal.get("currentAmount"):
        actions.append({"kind": "dailyBuy", "amount": signal["currentAmount"], "currency": currency,
                        "tier": signal["multiple"], "reason": "配置的定投档位"})
    if signal.get("currentDcaAmount"):
        actions.append({"kind": "dailyBuy", "amount": signal["currentDcaAmount"], "currency": currency,
                        "tier": signal["dcaMultiple"], "reason": "事件回撤定投档位"})
    if signal.get("topup"):
        actions.append({"kind": "topup", **signal["topup"], "reason": "达到补仓阈值"})
    if signal.get("tier") and signal.get("currentAmount"):
        actions.append({"kind": "topup", "amount": signal["currentAmount"], "currency": currency,
                        "tier": signal["tier"], "reason": "达到补仓档位，请核对成交记录"})
    if signal.get("takingProfit"):
        actions.append({"kind": "takeProfit", "portion": signal["takeProfitPortion"],
                        "cumulativePortion": signal.get("cumulativeTakeProfitPortion"),
                        "tier": signal.get("takeProfitLevel") or signal.get("takeProfitReturnRate"),
                        "requiresReview": signal.get("takeProfitNeedsReview", False),
                        "reason": "达到止盈档位，请核对持仓与成交记录"})
    return {
        **signal,
        "stale": stale,
        "degraded": any(bool(data.get("warning") or data.get("degraded")) for data in sources),
        "monitor": {"date": signal.get("latestDate"), "source": monitoring_data.get("source"),
                    "drawdown": signal.get("fundDrawdown", signal.get("drawdown"))},
        "execution": {"date": signal.get("signalDate") or execution_data.get("date") or signal.get("latestDate"),
                      "source": execution_data.get("source"), "indexClose": signal.get("indexClose"),
                      "drawdown": signal.get("drawdown") if signal.get("indexClose") is None else None},
        "actions": actions,
    }


def calculate_multi_strategy_signal(item, history=None, hstech_status=None, index_level_status=None,
                                    portfolio_record=None, security_status=None, csi500_status=None):
    signal = _multi_strategy_signal(item, history, hstech_status, index_level_status,
                                    portfolio_record, security_status, csi500_status)
    if item.get("strategy") == "entryDrawdownDca" and item.get("topups"):
        topup = next((rule for rule in reversed(item["topups"]) if signal["drawdown"] + 1e-9 >= rule[0]), None)
        if topup:
            signal["topup"] = {"threshold": topup[0], "amount": topup[1],
                               "currency": item.get("topupCurrency", item["dailyCurrency"])}
    if history:
        signal["drawdown60"] = strategy_fund_drawdown(history, 60)
        signal["drawdown250"] = strategy_fund_drawdown(history, 250)
    execution = index_level_status or hstech_status or csi500_status or security_status or history
    return with_actions(signal, history or security_status, execution)
