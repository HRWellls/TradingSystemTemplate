"""Listed-security quotes, drawdowns, strategy signals, and durable cache fallback."""

import json
import math
import os
import re
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote
from urllib.request import Request, urlopen


from trading_system.runtime import CACHE_ROOT, DEMO


SECURITY_CACHE_DIR = CACHE_ROOT / "security-history"
SECURITY_CACHE_TTL = timedelta(minutes=15)
_memory_cache = {}
_cache_lock = threading.Lock()
_refresh_pending = set()

INDEX_SECURITIES = {
    "UKX": {"providerSymbol": "^FTSE", "currency": "GBP"},
    "N225": {"providerSymbol": "^N225", "currency": "JPY"},
}


def normalize_security(market, symbol):
    market = str(market or "").upper().strip()
    symbol = str(symbol or "").upper().strip()
    if market == "US":
        if not re.fullmatch(r"[A-Z][A-Z0-9.-]{0,9}", symbol):
            raise ValueError("美股代码格式无效")
        return market, symbol, symbol, "USD"
    if market == "INDEX":
        index = INDEX_SECURITIES.get(symbol)
        if index is None:
            raise ValueError("指数代码仅支持 UKX 或 N225")
        return market, symbol, index["providerSymbol"], index["currency"]
    if market not in {"SH", "SZ"} or not re.fullmatch(r"\d{6}", symbol):
        raise ValueError("人民币股票必须使用 SH/SZ 市场和六位代码")
    expected = "SH" if symbol.startswith(("5", "6", "9")) else "SZ"
    if market != expected:
        raise ValueError(f"代码 {symbol} 应使用 {expected} 市场")
    return market, symbol, f"{symbol}.{'SS' if market == 'SH' else 'SZ'}", "CNY"


def _number(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) and number > 0 else None


def parse_yahoo_chart(payload, market, symbol, currency):
    try:
        result = payload["chart"]["result"][0]
        timestamps = result["timestamp"]
        indicators = result["indicators"]
        adjusted = indicators.get("adjclose", [{}])[0].get("adjclose")
        quote_rows = indicators["quote"][0]
        raw_closes = quote_rows["close"]
        closes = adjusted or raw_closes
    except (KeyError, IndexError, TypeError) as error:
        raise ValueError("上市证券行情格式无法识别") from error
    rows = []
    for index, (timestamp, close) in enumerate(zip(timestamps, closes)):
        value = _number(close)
        if value is None:
            continue
        row = {
            "date": datetime.fromtimestamp(int(timestamp), timezone.utc).date().isoformat(),
            "close": round(value, 6),
        }
        raw_close = _number(raw_closes[index]) if index < len(raw_closes) else None
        if raw_close is not None:
            adjustment = value / raw_close
            adjusted_ohlc = {}
            for field in ("open", "high", "low"):
                source = quote_rows.get(field) or []
                source_value = _number(source[index]) if index < len(source) else None
                if source_value is not None:
                    adjusted_ohlc[field] = round(source_value * adjustment, 6)
            if len(adjusted_ohlc) == 3:
                row.update(adjusted_ohlc)
        rows.append(row)
    rows.sort(key=lambda item: item["date"])
    deduplicated = {item["date"]: item for item in rows}
    rows = list(deduplicated.values())
    if not rows:
        raise ValueError("上市证券没有有效调整收盘价")
    peak_row = max(rows, key=lambda item: item["close"])
    latest = rows[-1]
    drawdown = max(0.0, (1 - latest["close"] / peak_row["close"]) * 100)
    return {
        "market": market,
        "symbol": symbol,
        "currency": currency,
        "asOf": latest["date"],
        "latestPrice": latest["close"],
        "peak": peak_row["close"],
        "peakDate": peak_row["date"],
        "drawdown": round(drawdown, 4),
        "history": rows,
        "source": "Yahoo Finance 调整收盘价",
        "stale": False,
    }


def _load_yahoo(market, symbol):
    market, symbol, provider_symbol, currency = normalize_security(market, symbol)
    url = (
        "https://query1.finance.yahoo.com/v8/finance/chart/"
        f"{quote(provider_symbol)}?period1=0&period2=9999999999&interval=1d&events=div%2Csplits"
    )
    request = Request(url, headers={"User-Agent": "Mozilla/5.0 TradingSystem/1.0"})
    with urlopen(request, timeout=20) as response:
        payload = json.loads(response.read().decode("utf-8"))
    chart_error = payload.get("chart", {}).get("error")
    if chart_error:
        raise ValueError(chart_error.get("description") or "上市证券行情加载失败")
    return parse_yahoo_chart(payload, market, symbol, currency)


def _cache_path(market, symbol, cache_dir=None):
    directory = Path(cache_dir) if cache_dir else SECURITY_CACHE_DIR
    return directory / f"{market.lower()}-{symbol.lower()}.json"


def _read_disk_cache(path):
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        if payload.get("history") and payload.get("latestPrice"):
            return payload
    except (FileNotFoundError, OSError, json.JSONDecodeError):
        return None
    return None


def _write_disk_cache(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def _fetched_at(payload):
    try:
        fetched_at = datetime.fromisoformat(str(payload.get("fetchedAt") or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    if fetched_at.tzinfo is None:
        fetched_at = fetched_at.replace(tzinfo=timezone.utc)
    return fetched_at.astimezone(timezone.utc)


def _cache_is_fresh(payload, now):
    fetched_at = _fetched_at(payload)
    return fetched_at is not None and now - fetched_at < SECURITY_CACHE_TTL


def _refresh_and_store(key, market, symbol, load, path):
    payload = load(market, symbol)
    stored_at = datetime.now(timezone.utc)
    payload = {
        **payload,
        "fetchedAt": stored_at.isoformat(),
        "stale": False,
        "cacheStatus": "fresh",
    }
    payload.pop("warning", None)
    _write_disk_cache(path, payload)
    with _cache_lock:
        _memory_cache[key] = {"storedAt": stored_at, "value": payload}
    return dict(payload)


def _run_security_refresh(key, market, symbol, load, path):
    try:
        _refresh_and_store(key, market, symbol, load, path)
    except Exception as error:
        cached = _read_disk_cache(path)
        if cached:
            cached = {
                **cached,
                "stale": True,
                "cacheStatus": "stale",
                "warning": f"在线行情刷新失败，使用最近缓存：{error}",
            }
            with _cache_lock:
                _memory_cache[key] = {
                    "storedAt": datetime.now(timezone.utc),
                    "value": cached,
                }
    finally:
        with _cache_lock:
            _refresh_pending.discard(key)


def _schedule_security_refresh(key, market, symbol, load, path, cached=None):
    now = datetime.now(timezone.utc)
    with _cache_lock:
        already_pending = key in _refresh_pending
        status = "refreshing" if already_pending else "queued"
        if cached:
            cached = {
                **cached,
                "stale": True,
                "cacheStatus": status,
                "warning": "行情缓存已过期，正在后台刷新",
            }
            _memory_cache[key] = {"storedAt": now, "value": cached}
        if already_pending:
            return status
        _refresh_pending.add(key)
    thread = threading.Thread(
        target=_run_security_refresh,
        args=(key, market, symbol, load, path),
        name=f"security-refresh-{market.lower()}-{symbol.lower()}",
        daemon=True,
    )
    thread.start()
    return status


def get_security_status(market, symbol, force_refresh=False, loader=None, cache_dir=None):
    if DEMO and loader is None:
        from trading_system.services.demo import AS_OF, SOURCE, fund_history
        _, _, _, currency = normalize_security(market, symbol)
        points = fund_history("990000")["points"]
        history = [{"date": row["date"], "close": round(row["nav"] * 100, 4)} for row in points]
        close = history[-1]["close"]
        peak = max(row["close"] for row in history)
        return {"latestPrice": close, "peak": peak, "drawdown": (1 - close / peak) * 100,
                "asOf": AS_OF.isoformat(), "fetchedAt": f"{AS_OF}T12:00:00+00:00",
                "source": SOURCE, "history": history, "stale": False, "currency": currency}
    market, symbol, _, _ = normalize_security(market, symbol)
    key = f"{market}:{symbol}"
    now = datetime.now(timezone.utc)
    with _cache_lock:
        memory = _memory_cache.get(key)
        if not force_refresh and memory and now - memory["storedAt"] < SECURITY_CACHE_TTL:
            return dict(memory["value"])
    path = _cache_path(market, symbol, cache_dir)
    load = loader or _load_yahoo
    if not force_refresh:
        cached = _read_disk_cache(path)
        if cached and _cache_is_fresh(cached, now):
            value = {**cached, "stale": False, "cacheStatus": "fresh"}
            value.pop("warning", None)
            with _cache_lock:
                _memory_cache[key] = {
                    "storedAt": _fetched_at(cached) or now,
                    "value": value,
                }
            return dict(value)
        status = _schedule_security_refresh(key, market, symbol, load, path, cached)
        if cached:
            return {
                **cached,
                "stale": True,
                "cacheStatus": status,
                "warning": "行情缓存已过期，正在后台刷新",
            }
        raise ValueError(f"{symbol} 行情正在后台加载（{status}），请稍后刷新")
    try:
        return _refresh_and_store(key, market, symbol, load, path)
    except Exception as error:
        cached = _read_disk_cache(path)
        if not cached:
            raise ValueError(f"{symbol} 行情不可用：{error}") from error
        cached = {
            **cached,
            "stale": True,
            "cacheStatus": "stale",
            "warning": f"在线行情失败，使用最近缓存：{error}",
        }
        with _cache_lock:
            _memory_cache[key] = {"storedAt": now, "value": cached}
        return cached


def dgro_topup_signal(drawdown, topups):
    value = max(0.0, float(drawdown or 0))
    reached = [rule for rule in topups if value + 1e-9 >= float(rule[0])]
    if not reached:
        return {"tier": 0, "threshold": None, "amount": 0, "currency": "USD", "status": "waiting"}
    threshold, amount = reached[-1]
    return {
        "tier": len(reached),
        "threshold": float(threshold),
        "amount": float(amount),
        "currency": "USD",
        "status": "topup",
    }
