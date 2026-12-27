"""Cached stock-index and market-breadth status services."""

from threading import Lock
from datetime import datetime, timedelta, timezone

from trading_system.runtime import DEMO
from trading_system.configuration import CONFIG, STRATEGY_FUNDS
from trading_system.domain.strategies import (
    entry_index_dca_multiple,
    hstech_dca_multiple,
    hstech_take_profit_stage,
    number_or_none,
)
from trading_system.services.funds import call_akshare


MARKET_CACHE_TTL = timedelta(minutes=15)
_market_cache = {}
_index_quote_locks = {}


def _cached_market_value(key, loader):
    cached = _market_cache.get(key)
    if cached and datetime.now(timezone.utc) - cached["storedAt"] < MARKET_CACHE_TTL:
        return cached["value"]
    value = loader()
    _market_cache[key] = {"storedAt": datetime.now(timezone.utc), "value": value}
    return value


def _index_history(symbol, days=380):
    import akshare as ak

    end = datetime.now().date()
    start = end - timedelta(days=days * 2)
    errors = []
    frame = None
    start_text = start.strftime("%Y%m%d")
    end_text = end.strftime("%Y%m%d")
    source_symbol = {"1B0688": "000688", "1B0905": "000905"}.get(str(symbol), str(symbol))
    tx_prefix = "sz" if source_symbol.startswith("399") else "sh"
    fetchers = (
        ("腾讯财经", ak.stock_zh_index_daily_tx, {"symbol": f"{tx_prefix}{source_symbol}", "start_date": start_text, "end_date": end_text}),
        ("东方财富中证", ak.stock_zh_index_daily_em, {"symbol": f"csi{source_symbol}", "start_date": start_text, "end_date": end_text}),
        ("东方财富", ak.index_zh_a_hist, {"symbol": source_symbol, "period": "daily", "start_date": start_text, "end_date": end_text}),
        ("中证指数", ak.stock_zh_index_hist_csindex, {"symbol": symbol, "start_date": start_text, "end_date": end_text}),
        ("新浪财经", ak.stock_zh_index_daily, {"symbol": f"{tx_prefix}{source_symbol}"}),
    )
    for label, fetcher, kwargs in fetchers:
        try:
            candidate = call_akshare(fetcher, **kwargs)
            recognizable = (
                candidate is not None
                and not candidate.empty
                and any(name in candidate.columns for name in ("日期", "date"))
                and any(name in candidate.columns for name in ("收盘", "close"))
            )
            if recognizable:
                frame = candidate
                break
            errors.append(f"{label}: 未返回可识别行情")
        except Exception as error:
            errors.append(f"{label}: {error}")
    date_column = next((name for name in ("日期", "date") if frame is not None and name in frame.columns), None)
    close_column = next((name for name in ("收盘", "close") if frame is not None and name in frame.columns), None)
    return_column = next((name for name in ("涨跌幅", "changepercent") if frame is not None and name in frame.columns), None)
    if frame is None or frame.empty or not date_column or not close_column:
        raise ValueError(f"指数 {symbol} 未返回可识别行情：{'；'.join(errors)}")
    rows = []
    for _, row in frame.iterrows():
        close = number_or_none(row.get(close_column))
        if close is None:
            continue
        date_value = row.get(date_column)
        rows.append({
            "date": date_value.strftime("%Y-%m-%d") if hasattr(date_value, "strftime") else str(date_value)[:10],
            "close": close,
            "dailyReturn": number_or_none(row.get(return_column)) if return_column else None,
        })
    rows.sort(key=lambda item: item["date"])
    if len(rows) < 60:
        raise ValueError(f"指数 {symbol} 历史行情不足")
    latest_date = datetime.strptime(rows[-1]["date"], "%Y-%m-%d").date()
    if (end - latest_date).days > 10:
        raise ValueError(f"指数 {symbol} 历史行情已过期，最新日期为 {rows[-1]['date']}")
    for index, row in enumerate(rows):
        if row["dailyReturn"] is None and index:
            row["dailyReturn"] = (row["close"] / rows[index - 1]["close"] - 1) * 100
    return rows[-days:]


def get_a_share_market_status():
    if DEMO:
        raise ValueError("离线演示不包含市场广度样本")
    def load():
        import akshare as ak

        broad = _index_history("000985")
        shanghai = _index_history("000001")
        spot = None
        spot_source = None
        spot_errors = []
        for source, fetcher in (
            ("AKShare / 腾讯财经", ak.stock_zh_a_spot_tx),
            ("AKShare / 东方财富", ak.stock_zh_a_spot_em),
            ("AKShare / 新浪财经", ak.stock_zh_a_spot),
        ):
            try:
                candidate = call_akshare(fetcher)
                if candidate is not None and not candidate.empty:
                    spot = candidate
                    spot_source = source
                    break
            except Exception as error:
                spot_errors.append(f"{source}: {error}")
        change_column = next((name for name in ("涨跌幅", "changepercent", "zdf") if spot is not None and name in spot.columns), None)
        if spot is None or spot.empty or not change_column:
            detail = "；".join(spot_errors)
            raise ValueError(f"A 股涨跌家数数据不可用{f'：{detail}' if detail else ''}")
        changes = [number_or_none(value) for value in spot[change_column].tolist()]
        changes = [value for value in changes if value is not None]
        if not changes:
            raise ValueError("A 股正常交易样本为空")
        decliners = sum(value < 0 for value in changes)
        advancers = sum(value > 0 for value in changes)
        decliner_ratio = decliners / len(changes) * 100
        recent = broad[-250:]
        latest = recent[-1]
        high = max(item["close"] for item in recent)
        drawdown = max(0.0, (1 - latest["close"] / high) * 100)
        ma20 = sum(item["close"] for item in recent[-20:]) / 20
        ma60 = sum(item["close"] for item in recent[-60:]) / 60
        ma250 = sum(item["close"] for item in recent) / len(recent)
        three_day_return = (recent[-1]["close"] / recent[-4]["close"] - 1) * 100
        rules = CONFIG["multiStrategy"]["marketRules"]
        relative_low = drawdown >= rules["lowDrawdown"] or (
            drawdown >= rules["trendLowDrawdown"] and latest["close"] < ma250 and ma20 < ma60
        )
        broad_drop = latest["dailyReturn"]
        shanghai_drop = shanghai[-1]["dailyReturn"]
        panic = (
            broad_drop is not None and broad_drop <= -rules["panicIndexDrop"]
            and decliner_ratio >= rules["panicDeclinerRatio"]
        ) or (
            shanghai_drop is not None and shanghai_drop <= -rules["panicShanghaiDrop"]
            and decliner_ratio >= rules["panicDeclinerRatio"]
        ) or decliner_ratio >= rules["extremeDeclinerRatio"]
        return {
            "asOf": latest["date"],
            "source": f"指数：AKShare；涨跌家数：{spot_source}",
            "relativeLow": relative_low,
            "panic": panic,
            "actionable": relative_low and panic,
            "broadIndex": {**latest, "symbol": "000985", "drawdown250": drawdown, "ma20": ma20, "ma60": ma60, "ma250": ma250, "threeDayReturn": three_day_return},
            "shanghai": {**shanghai[-1], "symbol": "000001"},
            "breadth": {"total": len(changes), "decliners": decliners, "advancers": advancers, "declinerRatio": decliner_ratio},
            "note": "三日平均下跌家数需要历史广度数据，当前接口仅自动计算单日恐慌条件。",
        }

    return _cached_market_value("a-share-status", load)


def _hstech_quote():
    import akshare as ak

    errors = []
    frame = None
    source = None
    for label, fetcher in (
        ("AKShare / 东方财富", ak.stock_hk_index_daily_em),
        ("AKShare / 新浪财经", ak.stock_hk_index_daily_sina),
    ):
        try:
            frame = call_akshare(fetcher, symbol="HSTECH")
            if frame is not None and not frame.empty:
                source = label
                break
        except Exception as error:
            errors.append(f"{label}: {error}")
    if frame is None or frame.empty:
        raise ValueError("恒生科技指数未返回行情：" + "；".join(errors))
    date_column = next((name for name in ("date", "日期") if name in frame.columns), None)
    close_column = next((name for name in ("latest", "close", "收盘") if name in frame.columns), None)
    if not date_column or not close_column:
        raise ValueError("恒生科技指数行情格式无法识别")
    rows = []
    for _, row in frame.iterrows():
        close = number_or_none(row.get(close_column))
        if close is None:
            continue
        date_value = row.get(date_column)
        rows.append({"date": date_value.strftime("%Y-%m-%d") if hasattr(date_value, "strftime") else str(date_value)[:10], "close": close})
    rows.sort(key=lambda item: item["date"])
    if not rows:
        raise ValueError("恒生科技指数没有有效收盘数据")
    return {**rows[-1], "source": source}


def get_index_quote(index_code):
    """Cache prices by index identity; strategy parameters are applied separately."""
    def load():
        if DEMO:
            from trading_system.services.demo import index_quote
            return index_quote(index_code)
        if index_code == "HSTECH":
            return _hstech_quote()
        symbol = "000905" if index_code == "1B0905" else index_code
        return {**_index_history(symbol, days=60)[-1], "source": "AKShare"}

    with _index_quote_locks.setdefault(index_code, Lock()):
        return _cached_market_value(f"index-quote:{index_code}", load)


def evaluate_index_status(item, quote):
    latest = {**quote, "indexCode": item["indexCode"], "indexName": item.get("indexName", item["indexCode"])}
    level = number_or_none(latest.get("close"))
    if level is None or level <= 0:
        raise ValueError("指数没有可用的收盘点位")
    entry = item["entryLevel"]
    latest["entryLevel"] = entry
    latest["distanceToEntry"] = (level / entry - 1) * 100
    if item["strategy"] == "entryIndexDca":
        multiple = entry_index_dca_multiple(level, entry, item["stepPoints"])
        take_profit = None
    else:
        multiple = hstech_dca_multiple(
            level, entry, item["stepPercent"], item.get("maxMultiple"),
            item.get("stepMode", "percent"), item.get("entryInclusive", False),
        )
        take_profit = hstech_take_profit_stage(level, item.get("takeProfitLevels") or [])
    latest.update({
        "multiple": multiple,
        "status": "building" if multiple else "watching",
        "phaseLabel": f"{multiple}倍定投" if multiple else "等待回撤",
    })
    if take_profit:
        latest.update({
            "status": "takingProfit", "phaseLabel": take_profit["label"],
            "takeProfitLevel": take_profit["level"], "takeProfitPortion": take_profit["portion"],
            "cumulativeTakeProfitPortion": take_profit["cumulativePortion"],
        })
    return latest


def get_index_level_status(index_code):
    """Compatibility route for a uniquely configured index strategy."""
    items = [item for item in STRATEGY_FUNDS if item.get("indexCode") == index_code
             and item.get("enabled", True) and item.get("strategy") in {"smileCurveSwing", "entryIndexDca"}]
    if len(items) != 1:
        raise ValueError(f"指数 {index_code} 需要唯一策略，请按组合成分查询")
    return evaluate_index_status(items[0], get_index_quote(index_code))


def get_hstech_status():
    return get_index_level_status("HSTECH")


def get_csi500_status():
    return get_index_level_status("1B0905")


def get_livestock_status():
    return get_index_level_status("930707")
