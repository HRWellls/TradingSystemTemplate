#!/usr/bin/env python3
"""Build the daily investment report and optionally send it to Telegram."""

import argparse
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import os
from pathlib import Path
import sys
import time
from urllib import error as urllib_error
from urllib import parse as urllib_parse
from urllib import request as urllib_request
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from trading_system.runtime import DEMO, SNAPSHOT_PATH
from trading_system.services.demo import AS_OF
from trading_system.services.signals import calculate_fund_signal, calculate_multi_strategy_signal


TELEGRAM_TEXT_LIMIT = 4096
SAFE_MESSAGE_LIMIT = 3900


def load_fund_signals(force_refresh=True, max_workers=2, snapshot=None):
    items = [item for item in server.STOCK_FUNDS
             if item.get("enabled", True) and item.get("instrumentType") != "listedEtf"]
    return load_signals("stocks", items, force_refresh, max_workers, snapshot)


def load_bond_temperature(force_refresh=True):
    try:
        return server.get_bond_temperature(force_refresh=force_refresh)
    except Exception as exc:
        return {"error": str(exc)}


def load_gold_temperature(force_refresh=True):
    try:
        return server.get_gold_temperature(force_refresh=force_refresh)
    except Exception as exc:
        return {"error": str(exc)}


def load_signals(scope, items, force_refresh, max_workers, snapshot):
    if snapshot is None:
        snapshot = server._portfolio_snapshot()

    def load_one(item):
        try:
            return server.component_signal(scope, item, force_refresh, snapshot)
        except Exception as exc:
            return {"id": item["id"], "code": item["code"], "name": item["shortName"],
                    "group": item.get("group"), "error": str(exc)}

    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        return list(executor.map(load_one, items))


def load_multi_strategy_signals(force_refresh=True, max_workers=4, snapshot=None):
    items = [item for item in server.STRATEGY_FUNDS if item.get("enabled", True)]
    return load_signals("strategies", items, force_refresh, max_workers, snapshot)


def format_number(value):
    number = float(value)
    return str(int(number)) if number.is_integer() else f"{number:g}"



def format_amount(value, currency):
    symbol = "$" if currency == "USD" else "¥"
    return f"{symbol}{format_number(value)}"



def build_multi_strategy_section(signals):
    lines = ["【多策略】"]

    order = {item["id"]: item.get("reportOrder", index + 100)
             for index, item in enumerate(server.STRATEGY_FUNDS)}
    long_term_signals = [item for item in signals if item.get("group") == "longTerm"]
    swing_signals = [item for item in signals if item.get("group") == "swingOpportunity"]
    long_term_signals.sort(key=lambda item: order.get(item.get("id"), 1000))
    swing_signals.sort(key=lambda item: order.get(item.get("id"), 1000))

    # 输出长持部分
    if long_term_signals:
        lines.append("·长持")
        for item in long_term_signals:
            lines.append(format_strategy_line(item))

    # 输出波段部分
    if swing_signals:
        lines.append("·波段")
        for item in swing_signals:
            lines.append(format_strategy_line(item))

    return "\n".join(lines)


def format_strategy_line(item):
    name = item.get("name", item.get("code"))
    if item.get("error"):
        return f"{name}/回撤待数据/状态待数据/操作待数据"
    drawdown = f"{item['drawdown']:.2f}%"
    currency = item.get("currency", "CNY")
    amount = f"{format_number(item.get('currentAmount') or 0)}{'美元' if currency == 'USD' else '元'}"
    if item.get("strategy") == "eventBuy":
        stage = item["status"]
        operation = amount
        if item.get("currentDcaAmount"):
            dca_operation = f"定投{format_number(item['currentDcaAmount'])}元/日"
            operation = f"补仓{operation}+{dca_operation}" if item.get("currentAmount") else dca_operation
    elif item.get("takingProfit"):
        if item.get("strategy") == "smileCurveSwing" and item.get("takeProfitLevel") is not None:
            stage = f"{format_number(item['takeProfitLevel'])}点止盈"
        elif item.get("takeProfitReturnRate") is not None:
            stage = f"收益率{format_number(item['takeProfitReturnRate'])}%止盈"
        else:
            stage = "止盈"
        operation = f"{format_number(item['takeProfitPortion'])}%"
        if item.get("cumulativeTakeProfitPortion"):
            operation += f"（累计 {format_number(item['cumulativeTakeProfitPortion'])}%）"
        if item.get("takeProfitNeedsReview"):
            operation += "（持仓待核对）"
        if item.get("closePosition"):
            operation += "（清仓）"
    elif item.get("dcaStopped"):
        stage = "停止定投"
        operation = amount
    else:
        stage = item["status"]
        operation = amount
    if item.get("topup"):
        topup = item["topup"]
        operation += f" + 补仓{format_amount(topup['amount'], topup['currency'])}"
    if item.get("stale"):
        operation += "（缓存数据）"
    return f"{name}/{drawdown}/{stage}/{operation}"


def build_bond_temperature_section(temperature):
    lines = ["【债市温度计】"]
    score = server.number_or_none((temperature or {}).get("score"))
    if score is None:
        lines.append("今日债市机会值：数据不可用")
        return "\n".join(lines)
    label = temperature.get("label") or "状态待定"
    lines.append(f"今日债市机会值：{format_number(score)}/100｜{label}")
    for category in temperature.get("categories", []):
        stage = "降级数据" if category.get("degraded") else f"{format_number(category['score'])}/100"
        lines.append(f"{category['title']}｜{stage}｜本金缺口 {format_amount(category['remaining'], 'CNY')}")
    for action in temperature.get("signal", {}).get("actions", []):
        lines.append(f"{action['name']}｜第 {action['tier']} 档｜缺口比例 {format_number(action['portion'])}%")
    if temperature.get("usingCache"):
        lines.append("   ⚠ 更新失败，使用最近缓存")
    return "\n".join(lines)


def build_gold_section(temperature):
    lines = ["【黄金配置】"]
    score = server.number_or_none((temperature or {}).get("score"))
    if score is None:
        lines.append("今日处理：数据不可用")
        return "\n".join(lines)
    label = temperature.get("label") or "状态待定"
    multiple = int(temperature.get("multiple") or 0)
    daily_amount = server.number_or_none(temperature.get("dailyAmount")) or 0
    if multiple:
        action = f"{multiple}倍定投｜{format_number(daily_amount)}元/日"
    else:
        action = "耐心持仓｜今日不定投"
    lines.append(f"今日处理：{action}")
    lines.append(f"配置分数：{format_number(score)}/100｜{label}")
    if temperature.get("cacheStatus") == "stale" or temperature.get("warning"):
        lines.append("   ⚠ 更新失败，使用最近缓存")
    return "\n".join(lines)


def nearest_deposit_maturity(portfolio_snapshot, as_of_date):
    """Return the nearest non-expired cash or configured USD deposit maturity."""
    if not isinstance(portfolio_snapshot, dict):
        return None

    deposit_groups = []
    cash = portfolio_snapshot.get("cash")
    if isinstance(cash, dict):
        deposit_groups.extend(cash.values())

    strategies = portfolio_snapshot.get("strategies")
    if isinstance(strategies, dict):
        usd_reserve_ids = {
            item.get("id") for item in server.CONFIG["multiStrategy"].get("usdReserves", [])
            if item.get("id")
        }
        deposit_groups.extend(
            strategies[reserve_id] for reserve_id in usd_reserve_ids
            if reserve_id in strategies
        )

    maturity_dates = []
    for group in deposit_groups:
        if not isinstance(group, dict):
            continue
        for deposit in group.get("deposits", []):
            try:
                maturity_date = datetime.strptime(
                    str(deposit.get("maturityDate") or "")[:10], "%Y-%m-%d"
                ).date()
            except (AttributeError, TypeError, ValueError):
                continue
            if maturity_date >= as_of_date:
                maturity_dates.append(maturity_date)
    return min(maturity_dates) if maturity_dates else None


def build_deposit_maturity_line(portfolio_snapshot, as_of_date):
    maturity_date = nearest_deposit_maturity(portfolio_snapshot, as_of_date)
    if maturity_date is None:
        return "存款最近到期日：暂无"
    days_remaining = (maturity_date - as_of_date).days
    return f"存款最近到期日：{maturity_date:%Y-%m-%d} ｜ {days_remaining}日后到期"


def build_report(
    fund_signals,
    now=None,
    timezone_name="Asia/Singapore",
    multi_strategy_signals=None,
    bond_temperature=None,
    gold_temperature=None,
    portfolio_snapshot=None,
):
    try:
        timezone = ZoneInfo(timezone_name)
    except ZoneInfoNotFoundError as exc:
        raise ValueError(f"未知时区：{timezone_name}") from exc
    generated_at = now or datetime.now(timezone)
    if generated_at.tzinfo is None:
        generated_at = generated_at.replace(tzinfo=timezone)
    else:
        generated_at = generated_at.astimezone(timezone)

    lines = [f"望长盈日报｜{generated_at:%Y-%m-%d %H:%M} SGT", "", "【基金与股票】"]
    latest_dates = []
    index_dates = []
    for item in fund_signals:
        if item.get("error"):
            lines.append(f"{item.get('name', item.get('code'))}｜数据不可用")
            lines.append(f"   ⚠ {item['error']}")
            continue
        latest_dates.append(item["latestDate"])
        if item.get("signalName") not in {None, "基金累计净值"} and item.get("signalDate"):
            index_dates.append(item["signalDate"])
        action = "停止定投" if item["multiple"] == 0 else f"{item['multiple']} 倍｜{format_amount(item['currentAmount'], item['currency'])}"
        if item.get("topup"):
            topup = item["topup"]
            action += f"｜补仓 {format_amount(topup['amount'], topup['currency'])}"
        signal_label = item.get("signalName")
        if signal_label and signal_label != "基金累计净值":
            fund_drawdown = item.get("fundDrawdown", item["drawdown"])
            drawdown_text = f"基金回撤 {fund_drawdown:.2f}%｜{signal_label}信号回撤 {item['drawdown']:.2f}%"
        else:
            drawdown_text = f"回撤 {item['drawdown']:.2f}%"
        lines.append(f"{item['name']}｜{drawdown_text}｜{action}")
        if item.get("warning") or item.get("stale"):
            lines.append("   ⚠ 更新失败，使用最近缓存")

    fund_cutoff = max(latest_dates) if latest_dates else "无可用数据"
    report = "\n".join(lines)
    if multi_strategy_signals is not None:
        report += "\n\n" + build_multi_strategy_section(multi_strategy_signals)
        multi_dates = [
            item["latestDate"] for item in multi_strategy_signals
            if not item.get("error") and item.get("latestDate")
        ]
        if multi_dates:
            fund_cutoff = max([fund_cutoff] + multi_dates) if latest_dates else max(multi_dates)
    if bond_temperature is not None:
        report += "\n\n" + build_bond_temperature_section(bond_temperature)
    if gold_temperature is not None:
        report += "\n\n" + build_gold_section(gold_temperature)
    if portfolio_snapshot is not None:
        report += "\n\n" + build_deposit_maturity_line(
            portfolio_snapshot, generated_at.date()
        )
    data_cutoff = f"基金净值 {fund_cutoff}"
    if index_dates:
        data_cutoff += f"｜指数行情 {max(index_dates)}"
    return report + (
        "\n\n"
        f"数据截止：{data_cutoff}\n"
        "仅用于执行纪律与研究，不构成投资建议。"
    )


def split_message(message, limit=SAFE_MESSAGE_LIMIT):
    if limit > TELEGRAM_TEXT_LIMIT:
        raise ValueError(f"单条消息上限不能超过 {TELEGRAM_TEXT_LIMIT}")
    chunks = []
    current = []
    current_length = 0
    for line in message.splitlines():
        while len(line) > limit:
            if current:
                chunks.append("\n".join(current))
                current = []
                current_length = 0
            chunks.append(line[:limit])
            line = line[limit:]
        added_length = len(line) + (1 if current else 0)
        if current and current_length + added_length > limit:
            chunks.append("\n".join(current))
            current = [line]
            current_length = len(line)
        else:
            current.append(line)
            current_length += added_length
    if current:
        chunks.append("\n".join(current))
    return chunks or [""]


def send_telegram_message(token, chat_id, message, attempts=3, timeout=20):
    url = f"https://api.telegram.org/bot{token}/sendMessage"
    chunks = split_message(message)
    for index, chunk in enumerate(chunks):
        data = urllib_parse.urlencode({"chat_id": chat_id, "text": chunk}).encode("utf-8")
        last_error = None
        for attempt in range(1, attempts + 1):
            try:
                request = urllib_request.Request(url, data=data, method="POST")
                with urllib_request.urlopen(request, timeout=timeout) as response:
                    payload = json.loads(response.read().decode("utf-8"))
                if not payload.get("ok"):
                    raise RuntimeError(payload.get("description") or "Telegram 返回未知错误")
                last_error = None
                break
            except urllib_error.HTTPError as exc:
                retry_after = exc.headers.get("Retry-After")
                last_error = RuntimeError(f"Telegram HTTP {exc.code} {exc.reason}")
                if attempt < attempts:
                    time.sleep(min(int(retry_after or attempt * 2), 30))
            except (urllib_error.URLError, TimeoutError, json.JSONDecodeError, RuntimeError) as exc:
                reason = getattr(exc, "reason", None) or str(exc)
                last_error = RuntimeError(f"Telegram 请求失败：{reason}")
                if attempt < attempts:
                    time.sleep(attempt * 2)
        if last_error is not None:
            raise last_error
        print(f"Telegram 消息已发送（{index + 1}/{len(chunks)}）")


def parse_args():
    parser = argparse.ArgumentParser(description="生成并发送望长盈 Telegram 日报")
    parser.add_argument("--dry-run", action="store_true", help="只生成并打印报告，不发送 Telegram")
    parser.add_argument("--no-refresh", action="store_true", help="优先使用本地缓存，不强制刷新数据")
    return parser.parse_args()


def main():
    args = parse_args()
    if DEMO and not args.dry_run:
        raise ValueError("离线示例仅支持 --dry-run，请为发送任务指定个人运行目录")
    timezone_name = os.environ.get("REPORT_TIMEZONE", "Asia/Singapore")
    force_refresh = not args.no_refresh
    token = os.environ.get("TELEGRAM_BOT_TOKEN")
    chat_id = os.environ.get("TELEGRAM_CHAT_ID")
    if not args.dry_run and (not token or not chat_id):
        print("缺少 TELEGRAM_BOT_TOKEN 或 TELEGRAM_CHAT_ID", file=sys.stderr)
        return 2

    if not args.dry_run and not SNAPSHOT_PATH.is_file():
        raise ValueError(f"个人持仓快照不存在：{SNAPSHOT_PATH}")
    snapshot = server._portfolio_snapshot()
    print(f"正在生成日报（刷新数据：{'是' if force_refresh else '否'}）")
    fund_signals = load_fund_signals(force_refresh=force_refresh, snapshot=snapshot)
    multi_strategy_signals = load_multi_strategy_signals(force_refresh=force_refresh, snapshot=snapshot)
    bond_temperature = load_bond_temperature(force_refresh=force_refresh)
    gold_temperature = load_gold_temperature(force_refresh=force_refresh)
    report = build_report(
        fund_signals,
        timezone_name=timezone_name,
        now=datetime.combine(AS_OF, datetime.min.time()) if DEMO else None,
        multi_strategy_signals=multi_strategy_signals,
        bond_temperature=bond_temperature,
        gold_temperature=gold_temperature,
        portfolio_snapshot=snapshot,
    )

    if args.dry_run:
        print(report)
        return 0

    send_telegram_message(token, chat_id, report)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130)
    except Exception as error:
        print(f"日报任务失败：{error}", file=sys.stderr)
        raise SystemExit(1)
