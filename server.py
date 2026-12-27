#!/usr/bin/env python3
"""Serve the trading system and cache fund NAV history from AKShare."""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import re
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from trading_system.config_editor import editable_config, preview_config, save_config
from trading_system.runtime import DEMO
from trading_system.configuration import (
    BOND_FUND_CODES,
    BOND_FUNDS,
    CONFIG,
    FUND_CODES,
    GOLD_FUND_CODES,
    GOLD_FUNDS,
    STOCK_FUNDS,
    STRATEGY_FUND_CODES,
    STRATEGY_FUNDS,
    configured_fund_codes,
)
from trading_system.domain.backtest import (
    BACKTEST_PERIODS,
    BACKTEST_STRATEGIES,
    calculate_dca_backtest,
)
from trading_system.domain.strategies import (
    entry_drawdown_dca_multiple,
    entry_index_dca_multiple,
    event_buy_amount,
    hstech_dca_multiple,
    hstech_take_profit_stage,
    number_or_none,
    strategy_fund_drawdown,
    strategy_fund_swing_metrics,
    strategy_holding_return_rate,
    strategy_return_take_profit_stage,
)
from trading_system.repositories.snapshots import (
    _portfolio_snapshot,
    add_deposit,
    add_position,
    add_stock_position,
    delete_deposit,
    delete_position,
    delete_stock_position,
    update_deposit,
    update_position,
    update_stock_position,
    add_long_term_security,
    update_long_term_security,
    delete_long_term_security,
    add_long_term_transaction,
    update_long_term_transaction,
    delete_long_term_transaction,
)
from trading_system.services.bonds import (
    _bond_invested_principal,
    _opportunity_label,
    _opportunity_tier,
    bond_opportunity_metrics,
    get_bond_temperature,
)
from trading_system.services.funds import (
    CACHE_TTL,
    cache_is_fresh,
    call_akshare,
    get_history,
    get_holdings,
    read_cache,
)
from trading_system.services.markets import (
    get_a_share_market_status,
    get_csi500_status,
    get_hstech_status,
    get_index_level_status,
    get_index_quote,
    evaluate_index_status,
    get_livestock_status,
)
from trading_system.services.gold import get_gold_temperature
from trading_system.services.signals import calculate_fund_signal, calculate_multi_strategy_signal
from trading_system.services.portfolio import build_portfolio_summary, long_term_securities
from trading_system.services.securities import (
    dgro_topup_signal,
    get_security_status,
    normalize_security,
)


ROOT = Path(__file__).resolve().parent

# SimpleHTTPRequestHandler delegates MIME detection to Python's mimetypes
# module.  Its first lookup lazily reads system MIME databases, which is not
# permitted when the server is launched by the sandboxed macOS login helper.
# Keep the dashboard's small set of static types self-contained instead.
STATIC_MIME_TYPES = {
    ".css": "text/css",
    ".html": "text/html",
    ".js": "text/javascript",
    ".json": "application/json",
}

# Keep the public URLs stable while the corresponding files live in organized
# frontend directories. The legacy asset entries also protect cached pages and
# external bookmarks that may still request the old root-level paths.
STATIC_ROUTE_ALIASES = {
    "/": "/pages/index.html",
    "/index.html": "/pages/index.html",
    "/stocks.html": "/pages/stocks.html",
    "/bonds.html": "/pages/bonds.html",
    "/cash.html": "/pages/cash.html",
    "/gold.html": "/pages/gold.html",
    "/strategies.html": "/pages/strategies.html",
    "/configuration.html": "/pages/configuration.html",
    "/portfolio-snapshot.css": "/assets/css/portfolio-snapshot.css",
    "/privacy-toggle.js": "/assets/js/privacy-toggle.js",
    "/scroll-restoration.js": "/assets/js/scroll-restoration.js",
    "/portfolio-snapshot.js": "/assets/js/portfolio-snapshot.js",
    "/stock-position-manager.js": "/assets/js/stock-position-manager.js",
    "/deposit-manager.js": "/assets/js/deposit-manager.js",
}


def _configured_security(market, symbol):
    market, symbol, _, _ = normalize_security(market, symbol)
    configured = [
        item for item in CONFIG["stockFunds"]["items"]
        if item.get("instrumentType") == "listedEtf"
    ] + [
        item for item in CONFIG["multiStrategy"]["items"]
        if item.get("instrumentType") == "listedEtf"
    ]
    for item in configured:
        if item["market"] == market and item["symbol"] == symbol:
            return item
    for item in CONFIG["stockFunds"]["items"]:
        benchmark = item.get("drawdownBenchmark") or {}
        if benchmark.get("market") == market and benchmark.get("symbol") == symbol:
            return benchmark
    for item in _portfolio_snapshot().get("stocks", {}).get("longTerm", {}).get("securities", []):
        if item.get("market") == market and item.get("symbol") == symbol:
            return item
    raise KeyError("该上市证券未配置")


def listed_security_status(market, symbol, force_refresh=False, component=None):
    item = component if component is not None else _configured_security(market, symbol)
    if component is not None and (
        item.get("instrumentType") != "listedEtf" or item.get("market") != market or item.get("symbol") != symbol
    ):
        raise KeyError("证券与组合成分不匹配")
    status = get_security_status(market, symbol, force_refresh=force_refresh)
    if item.get("strategy") == "drawdownTopupOnly":
        signal = dgro_topup_signal(status["drawdown"], item["topups"]) if item.get("enabled", True) else None
        status = {**status, "signal": signal}
    return status


def configured_component(scope, component_id):
    items = STOCK_FUNDS if scope == "stocks" else STRATEGY_FUNDS
    return next((item for item in items if item["id"] == component_id), None)


def component_signal(scope, item, force_refresh=False, snapshot=None, history=None):
    if not item.get("enabled", True):
        return {"id": item["id"], "status": "已停用", "actions": []}
    if item.get("instrumentType") == "listedEtf":
        quote = get_security_status(item["market"], item["symbol"], force_refresh=force_refresh)
        return calculate_multi_strategy_signal(item, security_status=quote)
    history = history if history is not None else get_history(item["code"], force_refresh=force_refresh)
    if scope == "stocks":
        benchmark = item.get("drawdownBenchmark")
        quote = get_security_status(benchmark["market"], benchmark["symbol"], force_refresh=force_refresh) if benchmark else None
        return calculate_fund_signal(item, history, quote)
    if snapshot is None:
        snapshot = _portfolio_snapshot()
    record = snapshot.get("strategies", {}).get(item["id"])
    market_status = None
    if item.get("strategy") in {"smileCurveSwing", "entryIndexDca"}:
        market_status = evaluate_index_status(item, get_index_quote(item["indexCode"]))
    return calculate_multi_strategy_signal(item, history=history, index_level_status=market_status, portfolio_record=record)


def run_dca_backtest(code, period="1y", component_id=None):
    matches = [item for item in STOCK_FUNDS if item.get("code") == code and item["id"] in BACKTEST_STRATEGIES]
    item = next((item for item in matches if item["id"] == component_id), None) if component_id else (
        matches[0] if len(matches) == 1 else None
    )
    if item is None:
        raise ValueError("请选择可回测的股票组合成分")
    benchmark = item.get("drawdownBenchmark")
    benchmark_status = None
    if benchmark:
        benchmark_status = get_security_status(
            benchmark["market"], benchmark["symbol"], force_refresh=False
        )
    return calculate_dca_backtest(code, get_history(code), period, benchmark_status, item["id"])


def fund_cache_status(codes):
    items = []
    for code in sorted(codes):
        payload = read_cache(code)
        items.append({
            "code": code,
            "cached": payload is not None,
            "fresh": cache_is_fresh(payload) if payload else False,
            "latestDate": payload.get("latestDate") if payload else None,
            "fetchedAt": payload.get("fetchedAt") if payload else None,
            "source": payload.get("source") if payload else None,
        })
    cached_count = sum(item["cached"] for item in items)
    return {
        "total": len(items),
        "cached": cached_count,
        "fresh": sum(item["fresh"] for item in items),
        "ttlHours": CACHE_TTL.total_seconds() / 3600,
        "coverage": round(cached_count / len(items) * 100, 1) if items else 100.0,
        "items": items,
    }


def warm_fund_histories(codes):
    results = []
    with ThreadPoolExecutor(max_workers=3) as executor:
        futures = {executor.submit(get_history, code, True): code for code in codes}
        for future in as_completed(futures):
            code = futures[future]
            try:
                payload = future.result()
                warning = payload.get("warning")
                results.append({
                    "code": code,
                    "ok": not warning,
                    "cachedFallback": bool(warning),
                    "latestDate": payload.get("latestDate"),
                    "error": warning,
                })
            except Exception as error:
                results.append({"code": code, "ok": False, "error": str(error)})
    results.sort(key=lambda item: item["code"])
    status = fund_cache_status(codes)
    status["results"] = results
    status["updated"] = sum(item["ok"] for item in results)
    status["failed"] = sum(not item["ok"] for item in results)
    return status



class TradingSystemHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def send_head(self):
        path = urlparse(self.path).path
        static_path = STATIC_ROUTE_ALIASES.get(path, path)
        subdir = static_path.split("/")[1] if static_path.startswith("/") else ""
        if subdir not in {"pages", "assets"}:
            self.send_error(404)
            return None
        directory = ROOT / subdir
        target = Path(super().translate_path(static_path)).resolve()
        if not target.is_relative_to(directory) or not target.is_file():
            self.send_error(404)
            return None
        if target.suffix not in {".css", ".html", ".js"}:
            self.send_error(404)
            return None
        original_path = self.path
        self.path = "/" + target.relative_to(ROOT).as_posix()
        try:
            return super().send_head()
        finally:
            self.path = original_path

    def guess_type(self, path):
        suffix = Path(urlparse(path).path).suffix.lower()
        return STATIC_MIME_TYPES.get(suffix, "application/octet-stream")

    def end_headers(self):
        if self.path.startswith(("/pages/", "/assets/")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/config/editor":
            try:
                self.send_json(200, editable_config())
            except (OSError, ValueError) as error:
                self.send_json(500, {"error": str(error)})
            return
        if parsed.path == "/api/config":
            self.send_json(200, CONFIG)
            return
        if parsed.path == "/api/portfolio/snapshot":
            try:
                self.send_json(200, _portfolio_snapshot())
            except (ValueError, OSError) as error:
                self.send_json(500, {"error": "持仓快照加载失败", "detail": str(error)})
            return
        signal_match = re.fullmatch(r"/api/signals/(stocks|strategies)/([a-z0-9-]+)", parsed.path)
        if signal_match:
            scope, component_id = signal_match.groups()
            item = configured_component(scope, component_id)
            if not item:
                self.send_json(404, {"error": "组合成分未配置"})
                return
            try:
                force = parse_qs(parsed.query).get("refresh") == ["1"]
                self.send_json(200, component_signal(scope, item, force))
            except Exception as error:
                self.send_json(502, {"error": "策略信号不可用", "detail": str(error)})
            return
        if parsed.path == "/api/portfolio/summary":
            try:
                self.send_json(200, build_portfolio_summary(_portfolio_snapshot()))
            except Exception as error:
                self.send_json(500, {"error": "组合汇总加载失败", "detail": str(error)})
            return
        if parsed.path == "/api/long-term-stocks":
            force_refresh = parse_qs(parsed.query).get("refresh") == ["1"]
            try:
                snapshot = _portfolio_snapshot()
                self.send_json(200, {"asOf": snapshot.get("asOf", ""), "securities": long_term_securities(snapshot, force_refresh=force_refresh)})
            except Exception as error:
                self.send_json(500, {"error": "长持个股加载失败", "detail": str(error)})
            return
        security_match = re.fullmatch(r"/api/securities/(us|sh|sz|index)/([A-Za-z0-9.-]+)/status", parsed.path)
        if security_match:
            query = parse_qs(parsed.query)
            force_refresh = query.get("refresh") == ["1"]
            try:
                scope = query.get("scope", [None])[0]
                component_id = query.get("component", [None])[0]
                item = None
                if component_id:
                    if scope not in {"stocks", "strategies"}:
                        raise KeyError("需要有效的组合所属组")
                    item = configured_component(scope, component_id)
                    if item is None:
                        raise KeyError("该组合成分未配置")
                self.send_json(200, listed_security_status(
                    security_match.group(1).upper(), security_match.group(2).upper(), force_refresh, item,
                ))
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except (ValueError, OSError) as error:
                self.send_json(502, {"error": "上市证券行情加载失败", "detail": str(error)})
            return
        if parsed.path == "/api/markets/a-share/status":
            try:
                self.send_json(200, get_a_share_market_status())
            except Exception as error:
                self.send_json(502, {"error": "A 股市场状态加载失败", "detail": str(error)})
            return
        if parsed.path == "/api/markets/hstech/status":
            try:
                self.send_json(200, get_hstech_status())
            except Exception as error:
                self.send_json(502, {"error": "恒生科技指数状态加载失败", "detail": str(error)})
            return
        if parsed.path == "/api/markets/csi500/status":
            try:
                self.send_json(200, get_csi500_status())
            except Exception as error:
                self.send_json(502, {"error": "中证500指数状态加载失败", "detail": str(error)})
            return
        if parsed.path == "/api/markets/livestock/status":
            try:
                self.send_json(200, get_livestock_status())
            except Exception as error:
                self.send_json(502, {"error": "中证畜牧指数状态加载失败", "detail": str(error)})
            return
        index_level_match = re.fullmatch(r"/api/markets/index-level/([A-Za-z0-9]{6})/status", parsed.path)
        if index_level_match:
            index_code = index_level_match.group(1)
            try:
                self.send_json(200, get_index_level_status(index_code))
            except Exception as error:
                self.send_json(502, {"error": "指数点位策略状态加载失败", "detail": str(error)})
            return
        if parsed.path == "/api/markets/bonds/temperature":
            force_refresh = parse_qs(parsed.query).get("refresh") == ["1"]
            try:
                self.send_json(200, get_bond_temperature(force_refresh))
            except Exception as error:
                self.send_json(502, {"error": "债市温度计加载失败", "detail": str(error)})
            return
        if parsed.path == "/api/markets/gold/temperature":
            force_refresh = parse_qs(parsed.query).get("refresh") == ["1"]
            try:
                self.send_json(200, get_gold_temperature(force_refresh))
            except Exception as error:
                self.send_json(502, {"error": "黄金温度计加载失败", "detail": str(error)})
            return
        if parsed.path == "/api/funds/cache-status":
            scope = parse_qs(parsed.query).get("scope", ["all"])[0]
            codes = configured_fund_codes(scope)
            self.send_json(200, fund_cache_status(codes))
            return
        match = re.fullmatch(r"/api/funds/(\d{6})/history", parsed.path)
        if match:
            code = match.group(1)
            if code not in FUND_CODES:
                self.send_json(404, {"error": "该基金未配置"})
                return
            force_refresh = parse_qs(parsed.query).get("refresh") == ["1"]
            try:
                history = get_history(code, force_refresh)
                query = parse_qs(parsed.query)
                scope = query.get("scope", [None])[0]
                component_id = query.get("component", [None])[0]
                if scope in {"stocks", "strategies"} and component_id:
                    item = configured_component(scope, component_id)
                    if not item or item.get("code") != code:
                        self.send_json(404, {"error": "组合成分与基金行情不匹配"})
                        return
                    try:
                        # NAV refresh and benchmark refresh have separate lifetimes.
                        signal = component_signal(scope, item, history=history)
                    except Exception as error:
                        signal = {"id": item["id"], "error": str(error), "actions": []}
                    history = {**history, "signal": signal}
                self.send_json(200, history)
            except Exception as error:
                self.send_json(502, {"error": "历史净值获取失败", "detail": str(error)})
            return
        match = re.fullmatch(r"/api/funds/(\d{6})/holdings", parsed.path)
        if match:
            code = match.group(1)
            if code not in FUND_CODES:
                self.send_json(404, {"error": "该基金未配置"})
                return
            force_refresh = parse_qs(parsed.query).get("refresh") == ["1"]
            try:
                self.send_json(200, get_holdings(code, force_refresh))
            except Exception as error:
                self.send_json(502, {"error": "基金持仓获取失败", "detail": str(error)})
            return
        super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path in {"/api/config/preview", "/api/config/save"}:
            if self.headers.get("X-Trading-Config") != "1" or self.headers.get("Sec-Fetch-Site") == "cross-site":
                self.send_json(403, {"error": "请从本地配置页发起请求"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 1_000_000:
                    raise ValueError("配置请求为空或过大")
                payload = json.loads(self.rfile.read(length))
                if parsed.path == "/api/config/save":
                    result = save_config(payload["config"], payload["revision"])
                else:
                    result = preview_config(payload["config"], payload.get("drawdown", 10), payload.get("indexLevel", 1000))
                self.send_json(200, result)
            except (AttributeError, KeyError, TypeError, ValueError) as error:
                self.send_json(400, {"error": str(error)})
            except OSError as error:
                self.send_json(500, {"error": str(error)})
            return
        if DEMO and not (parsed.path.endswith("/backtest") or parsed.path == "/api/funds/warmup"):
            self.send_json(403, {"error": "演示持仓为只读"})
            return
        long_term_transaction_match = re.fullmatch(r"/api/long-term-stocks/([a-z0-9-]+)/transactions", parsed.path)
        if parsed.path == "/api/long-term-stocks" or long_term_transaction_match:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length <= 0 or content_length > 10000:
                self.send_json(400, {"error": "长持个股数据为空或过大"})
                return
            try:
                payload = json.loads(self.rfile.read(content_length))
                result = add_long_term_transaction(long_term_transaction_match.group(1), payload) if long_term_transaction_match else add_long_term_security(payload)
                self.send_json(201, result)
            except (json.JSONDecodeError, ValueError) as error:
                self.send_json(400, {"error": str(error) or "长持个股数据格式错误"})
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except OSError as error:
                self.send_json(500, {"error": "长持个股保存失败", "detail": str(error)})
            return
        position_match = re.fullmatch(r"/api/positions/(stocks|bonds|gold|strategies)/([a-z0-9-]+)", parsed.path)
        if position_match:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length <= 0 or content_length > 10000:
                self.send_json(400, {"error": "持仓明细数据为空或过大"})
                return
            try:
                payload = json.loads(self.rfile.read(content_length))
                result = add_position(position_match.group(1), position_match.group(2), payload)
                self.send_json(201, result)
            except (json.JSONDecodeError, ValueError) as error:
                self.send_json(400, {"error": str(error) or "持仓明细数据格式错误"})
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except OSError as error:
                self.send_json(500, {"error": "持仓明细保存失败", "detail": str(error)})
            return
        stock_position_match = re.fullmatch(r"/api/stock-positions/([a-z0-9-]+)", parsed.path)
        if stock_position_match:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length <= 0 or content_length > 10000:
                self.send_json(400, {"error": "基金持仓数据为空或过大"})
                return
            try:
                payload = json.loads(self.rfile.read(content_length))
                result = add_stock_position(stock_position_match.group(1), payload)
                self.send_json(201, result)
            except (json.JSONDecodeError, ValueError) as error:
                self.send_json(400, {"error": str(error) or "基金持仓数据格式错误"})
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except OSError as error:
                self.send_json(500, {"error": "基金持仓数据保存失败", "detail": str(error)})
            return
        deposit_match = re.fullmatch(r"/api/deposits/(cash|strategies)/([a-z0-9-]+)", parsed.path)
        if deposit_match:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length <= 0 or content_length > 10000:
                self.send_json(400, {"error": "存款数据为空或过大"})
                return
            try:
                payload = json.loads(self.rfile.read(content_length))
                result = add_deposit(deposit_match.group(1), deposit_match.group(2), payload)
                self.send_json(201, result)
            except (json.JSONDecodeError, ValueError) as error:
                self.send_json(400, {"error": str(error) or "存款数据格式错误"})
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except OSError as error:
                self.send_json(500, {"error": "存款数据保存失败", "detail": str(error)})
            return
        if parsed.path == "/api/funds/warmup":
            scope = parse_qs(parsed.query).get("scope", ["all"])[0]
            codes = configured_fund_codes(scope)
            try:
                self.send_json(200, warm_fund_histories(codes))
            except Exception as error:
                self.send_json(502, {"error": "基金历史数据预热失败", "detail": str(error)})
            return
        match = re.fullmatch(r"/api/funds/(\d{6})/backtest", parsed.path)
        if not match:
            self.send_json(404, {"error": "接口不存在"})
            return

        content_length = int(self.headers.get("Content-Length", "0"))
        if content_length:
            self.rfile.read(content_length)
        code = match.group(1)
        if not any(item["code"] == code for item in BACKTEST_STRATEGIES.values()):
            self.send_json(404, {"error": "该基金暂未配置回测程序"})
            return
        period = parse_qs(parsed.query).get("period", ["1y"])[0]
        if period not in BACKTEST_PERIODS:
            self.send_json(400, {"error": "不支持的回测周期"})
            return
        try:
            self.send_json(200, run_dca_backtest(code, period, parse_qs(parsed.query).get("component", [None])[0]))
        except Exception as error:
            self.send_json(502, {"error": "策略回测失败", "detail": str(error)})

    def do_DELETE(self):
        if DEMO:
            self.send_json(403, {"error": "演示持仓为只读"})
            return
        parsed = urlparse(self.path)
        long_term_transaction_match = re.fullmatch(r"/api/long-term-stocks/([a-z0-9-]+)/transactions/([a-z0-9-]+)", parsed.path)
        long_term_security_match = re.fullmatch(r"/api/long-term-stocks/([a-z0-9-]+)", parsed.path)
        if long_term_transaction_match or long_term_security_match:
            try:
                if long_term_transaction_match:
                    result = delete_long_term_transaction(long_term_transaction_match.group(1), long_term_transaction_match.group(2))
                else:
                    confirmed = parse_qs(parsed.query).get("confirm") == ["1"]
                    result = delete_long_term_security(long_term_security_match.group(1), confirmed=confirmed)
                self.send_json(200, result)
            except ValueError as error:
                self.send_json(400, {"error": str(error)})
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except OSError as error:
                self.send_json(500, {"error": "长持个股删除失败", "detail": str(error)})
            return
        position_match = re.fullmatch(r"/api/positions/(stocks|bonds|gold|strategies)/([a-z0-9-]+)/([a-z0-9-]+)", parsed.path)
        if position_match:
            try:
                self.send_json(200, delete_position(position_match.group(1), position_match.group(2), position_match.group(3)))
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except (OSError, ValueError) as error:
                self.send_json(500, {"error": "持仓明细删除失败", "detail": str(error)})
            return
        stock_position_match = re.fullmatch(r"/api/stock-positions/([a-z0-9-]+)/([a-z0-9-]+)", parsed.path)
        if stock_position_match:
            try:
                self.send_json(200, delete_stock_position(stock_position_match.group(1), stock_position_match.group(2)))
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except OSError as error:
                self.send_json(500, {"error": "基金持仓数据删除失败", "detail": str(error)})
            return
        match = re.fullmatch(r"/api/deposits/(cash|strategies)/([a-z0-9-]+)/([a-z0-9-]+)", parsed.path)
        if not match:
            self.send_json(404, {"error": "接口不存在"})
            return
        try:
            self.send_json(200, delete_deposit(match.group(1), match.group(2), match.group(3)))
        except KeyError as error:
            self.send_json(404, {"error": str(error).strip("'")})
        except OSError as error:
            self.send_json(500, {"error": "存款数据删除失败", "detail": str(error)})

    def do_PUT(self):
        if DEMO:
            self.send_json(403, {"error": "演示持仓为只读"})
            return
        parsed = urlparse(self.path)
        long_term_transaction_match = re.fullmatch(r"/api/long-term-stocks/([a-z0-9-]+)/transactions/([a-z0-9-]+)", parsed.path)
        long_term_security_match = re.fullmatch(r"/api/long-term-stocks/([a-z0-9-]+)", parsed.path)
        if long_term_transaction_match or long_term_security_match:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length <= 0 or content_length > 10000:
                self.send_json(400, {"error": "长持个股数据为空或过大"})
                return
            try:
                payload = json.loads(self.rfile.read(content_length))
                if long_term_transaction_match:
                    result = update_long_term_transaction(
                        long_term_transaction_match.group(1), long_term_transaction_match.group(2), payload
                    )
                else:
                    result = update_long_term_security(long_term_security_match.group(1), payload)
                self.send_json(200, result)
            except (json.JSONDecodeError, ValueError) as error:
                self.send_json(400, {"error": str(error) or "长持个股数据格式错误"})
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except OSError as error:
                self.send_json(500, {"error": "长持个股更新失败", "detail": str(error)})
            return
        position_match = re.fullmatch(r"/api/positions/(stocks|bonds|gold|strategies)/([a-z0-9-]+)/([a-z0-9-]+)", parsed.path)
        if position_match:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length <= 0 or content_length > 10000:
                self.send_json(400, {"error": "持仓明细数据为空或过大"})
                return
            try:
                payload = json.loads(self.rfile.read(content_length))
                result = update_position(
                    position_match.group(1), position_match.group(2), position_match.group(3), payload
                )
                self.send_json(200, result)
            except (json.JSONDecodeError, ValueError) as error:
                self.send_json(400, {"error": str(error) or "持仓明细数据格式错误"})
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except OSError as error:
                self.send_json(500, {"error": "持仓明细更新失败", "detail": str(error)})
            return
        stock_position_match = re.fullmatch(r"/api/stock-positions/([a-z0-9-]+)/([a-z0-9-]+)", parsed.path)
        if stock_position_match:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length <= 0 or content_length > 10000:
                self.send_json(400, {"error": "基金持仓数据为空或过大"})
                return
            try:
                payload = json.loads(self.rfile.read(content_length))
                result = update_stock_position(
                    stock_position_match.group(1), stock_position_match.group(2), payload
                )
                self.send_json(200, result)
            except (json.JSONDecodeError, ValueError) as error:
                self.send_json(400, {"error": str(error) or "基金持仓数据格式错误"})
            except KeyError as error:
                self.send_json(404, {"error": str(error).strip("'")})
            except OSError as error:
                self.send_json(500, {"error": "基金持仓数据更新失败", "detail": str(error)})
            return
        match = re.fullmatch(r"/api/deposits/(cash|strategies)/([a-z0-9-]+)/([a-z0-9-]+)", parsed.path)
        if not match:
            self.send_json(404, {"error": "接口不存在"})
            return
        content_length = int(self.headers.get("Content-Length", "0"))
        if content_length <= 0 or content_length > 10000:
            self.send_json(400, {"error": "存款数据为空或过大"})
            return
        try:
            payload = json.loads(self.rfile.read(content_length))
            result = update_deposit(match.group(1), match.group(2), match.group(3), payload)
            self.send_json(200, result)
        except (json.JSONDecodeError, ValueError) as error:
            self.send_json(400, {"error": str(error) or "存款数据格式错误"})
        except KeyError as error:
            self.send_json(404, {"error": str(error).strip("'")})
        except OSError as error:
            self.send_json(500, {"error": "存款数据更新失败", "detail": str(error)})


def main():
    parser = argparse.ArgumentParser(description="Run the trading system web server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), TradingSystemHandler)
    print(f"Trading system available at http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
