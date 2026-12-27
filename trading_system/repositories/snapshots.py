"""Portfolio snapshot persistence and deposit mutations."""

import calendar
import json
import math
import re
import threading
import uuid
from datetime import datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path

from trading_system.configuration import CONFIG


from trading_system.runtime import SNAPSHOT_PATH
_snapshot_lock = threading.Lock()


def _portfolio_snapshot():
    try:
        return migrate_snapshot_schema(json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8")))
    except FileNotFoundError:
        return migrate_snapshot_schema({"schemaVersion": 1, "asOf": ""})


def migrate_snapshot_schema(snapshot, config=CONFIG):
    """Return an idempotently upgraded snapshot without discarding user data."""
    stocks = snapshot.setdefault("stocks", {})
    funds = stocks.setdefault("funds", {})
    stocks.setdefault("longTerm", {}).setdefault("securities", [])
    strategies = snapshot.setdefault("strategies", {})
    version = snapshot.get("schemaVersion", 0)
    if type(version) is not int or version not in {0, 1}:
        raise ValueError("持仓快照 schemaVersion 不受支持")
    for items, records in (
        (config["stockFunds"]["items"], funds),
        (config["multiStrategy"]["items"], strategies),
    ):
        for item in items:
            record = records.get(item["id"])
            if isinstance(record, dict):
                record.setdefault("currency", item.get("currency", item.get("dailyCurrency", "CNY")))
    for item in config["multiStrategy"].get("usdReserves", []):
        record = strategies.get(item["id"])
        if isinstance(record, dict):
            record.setdefault("currency", item["currency"])
    return snapshot


def _deposit_target(scope, target_id):
    if scope == "cash":
        targets = {
            item["id"]: {
                "termMonths": round(item["termYears"] * 12),
                "currency": "CNY",
            }
            for item in CONFIG["cash"]["deposits"]
        }
    elif scope == "strategies":
        targets = {
            item["id"]: {
                "termMonths": int(item["termMonths"]),
                "currency": item["currency"],
            }
            for item in CONFIG["multiStrategy"].get("usdReserves", [])
        }
    else:
        raise ValueError("不支持的存款模块")
    if target_id not in targets:
        raise KeyError("该存款期限未配置")
    return targets[target_id]


def _add_calendar_months(value, months):
    index = value.year * 12 + value.month - 1 + int(months)
    year, month_index = divmod(index, 12)
    month = month_index + 1
    day = min(value.day, calendar.monthrange(year, month)[1])
    return value.replace(year=year, month=month, day=day)


def _validated_deposit(payload, term_months):
    try:
        principal = float(payload.get("principal"))
        annual_rate = float(payload.get("annualRate"))
    except (AttributeError, TypeError, ValueError):
        raise ValueError("本金和约定年化必须为数字") from None
    if not math.isfinite(principal) or principal <= 0:
        raise ValueError("存入本金必须大于 0")
    if not math.isfinite(annual_rate) or annual_rate < 0:
        raise ValueError("约定年化不能小于 0")
    location = str(payload.get("location", "")).strip()
    if not location:
        raise ValueError("持仓来源不能为空")
    if len(location) > 80:
        raise ValueError("持仓来源不能超过 80 个字符")

    start_date = str(payload.get("startDate", ""))
    maturity_date = str(payload.get("maturityDate", ""))
    try:
        start = datetime.strptime(start_date, "%Y-%m-%d")
        maturity = datetime.strptime(maturity_date, "%Y-%m-%d")
    except ValueError:
        raise ValueError("起息日和到期日必须是有效日期") from None
    if maturity <= start:
        raise ValueError("到期日必须晚于起息日")
    expected_maturity = _add_calendar_months(start, term_months)
    if maturity != expected_maturity:
        raise ValueError(f"该期限对应的到期日应为 {expected_maturity:%Y-%m-%d}")

    return {
        "id": uuid.uuid4().hex[:12],
        "principal": principal,
        "annualRate": annual_rate,
        "startDate": start_date,
        "maturityDate": maturity_date,
        "termMonths": int(term_months),
        "location": location,
    }


def _write_snapshot(snapshot, path=None):
    destination = Path(path) if path else SNAPSHOT_PATH
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_suffix(f"{destination.suffix}.tmp")
    temporary.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(destination)


def _position_target(scope, target_id):
    if scope == "stocks":
        targets = {item["id"] for item in CONFIG["stockFunds"]["items"]}
    elif scope == "bonds":
        targets = {
            fund["id"]
            for category in CONFIG["bonds"]["categories"]
            for fund in category["funds"]
        }
    elif scope == "strategies":
        targets = {item["id"] for item in CONFIG["multiStrategy"]["items"]}
    elif scope == "gold":
        targets = {item["id"] for item in CONFIG["gold"]["items"]}
    else:
        raise ValueError("不支持的持仓明细模块")
    if target_id not in targets:
        raise KeyError("该标的未配置持仓明细")


def _validated_position(payload):
    try:
        holding = float(payload.get("holding"))
        total_profit = float(payload.get("totalProfit"))
    except (AttributeError, TypeError, ValueError):
        raise ValueError("当前持仓和累计收益必须为数字") from None
    if not math.isfinite(holding) or holding < 0:
        raise ValueError("当前持仓不能小于 0")
    if not math.isfinite(total_profit):
        raise ValueError("累计收益必须为有限数字")
    if holding == 0 and total_profit != 0:
        raise ValueError("零持仓的累计收益必须为 0")
    if holding > 0 and holding - total_profit <= 0:
        raise ValueError("累计收益必须小于当前持仓")
    name = str(payload.get("name", "")).strip()
    if not name:
        raise ValueError("持仓名称不能为空")
    if len(name) > 80:
        raise ValueError("持仓名称不能超过 80 个字符")
    source = str(payload.get("source", "")).strip()
    if not source:
        raise ValueError("持仓来源不能为空")
    if len(source) > 80:
        raise ValueError("持仓来源不能超过 80 个字符")
    return {
        "id": uuid.uuid4().hex[:12],
        "name": name,
        "source": source,
        "holding": holding,
        "totalProfit": total_profit,
    }


def _sync_position_totals(record):
    positions = record.get("positions", [])
    record["holding"] = round(sum(item["holding"] for item in positions), 2)
    record["totalProfit"] = round(sum(item["totalProfit"] for item in positions), 2)


def _position_records(snapshot, scope):
    if scope == "stocks":
        return snapshot.setdefault("stocks", {}).setdefault("funds", {})
    return snapshot.setdefault(scope, {})


def add_position(scope, target_id, payload, path=None):
    _position_target(scope, target_id)
    position = _validated_position(payload)
    destination = Path(path) if path else SNAPSHOT_PATH
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        records = _position_records(snapshot, scope)
        record = records.setdefault(target_id, {"holding": 0, "totalProfit": 0, "positions": []})
        if "positions" not in record and (record.get("holding") or record.get("totalProfit")):
            record["positions"] = [{
                "id": uuid.uuid4().hex, "name": "迁移持仓", "source": "已有快照",
                "holding": record["holding"], "totalProfit": record["totalProfit"],
            }]
        record.setdefault("positions", []).append(position)
        _sync_position_totals(record)
        now = datetime.now().astimezone()
        snapshot["asOf"] = f"{now.year}年{now.month}月"
        _write_snapshot(snapshot, destination)
    return {"position": position, "record": record, "asOf": snapshot["asOf"]}


def update_position(scope, target_id, position_id, payload, path=None):
    _position_target(scope, target_id)
    updated = _validated_position(payload)
    updated["id"] = position_id
    destination = Path(path) if path else SNAPSHOT_PATH
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        record = _position_records(snapshot, scope).get(target_id)
        positions = record.get("positions", []) if isinstance(record, dict) else []
        index = next((index for index, item in enumerate(positions) if item.get("id") == position_id), None)
        if index is None:
            raise KeyError("该笔基金持仓不存在")
        positions[index] = updated
        _sync_position_totals(record)
        now = datetime.now().astimezone()
        snapshot["asOf"] = f"{now.year}年{now.month}月"
        _write_snapshot(snapshot, destination)
    return {"position": updated, "record": record, "asOf": snapshot["asOf"]}


def delete_position(scope, target_id, position_id, path=None):
    _position_target(scope, target_id)
    destination = Path(path) if path else SNAPSHOT_PATH
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        record = _position_records(snapshot, scope).get(target_id)
        positions = record.get("positions", []) if isinstance(record, dict) else []
        remaining = [item for item in positions if item.get("id") != position_id]
        if len(remaining) == len(positions):
            raise KeyError("该笔基金持仓不存在")
        record["positions"] = remaining
        _sync_position_totals(record)
        now = datetime.now().astimezone()
        snapshot["asOf"] = f"{now.year}年{now.month}月"
        _write_snapshot(snapshot, destination)
    return {"deleted": position_id, "record": record, "asOf": snapshot["asOf"]}


def add_stock_position(target_id, payload, path=None):
    return add_position("stocks", target_id, payload, path)


def update_stock_position(target_id, position_id, payload, path=None):
    return update_position("stocks", target_id, position_id, payload, path)


def delete_stock_position(target_id, position_id, path=None):
    return delete_position("stocks", target_id, position_id, path)


def add_deposit(scope, target_id, payload, path=None):
    target = _deposit_target(scope, target_id)
    deposit = _validated_deposit(payload, target["termMonths"])
    destination = Path(path) if path else SNAPSHOT_PATH
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        record = snapshot.setdefault(scope, {}).setdefault(target_id, {"deposits": []})
        record.setdefault("currency", target["currency"])
        record.setdefault("deposits", []).append(deposit)
        now = datetime.now().astimezone()
        snapshot["asOf"] = f"{now.year}年{now.month}月"
        _write_snapshot(snapshot, destination)
    return {"deposit": deposit, "record": record, "asOf": snapshot["asOf"]}


def delete_deposit(scope, target_id, deposit_id, path=None):
    _deposit_target(scope, target_id)
    destination = Path(path) if path else SNAPSHOT_PATH
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        record = snapshot.get(scope, {}).get(target_id)
        deposits = record.get("deposits", []) if isinstance(record, dict) else []
        remaining = [item for item in deposits if item.get("id") != deposit_id]
        if len(remaining) == len(deposits):
            raise KeyError("该笔存款不存在")
        record["deposits"] = remaining
        now = datetime.now().astimezone()
        snapshot["asOf"] = f"{now.year}年{now.month}月"
        _write_snapshot(snapshot, destination)
    return {"deleted": deposit_id, "record": record, "asOf": snapshot["asOf"]}


def update_deposit(scope, target_id, deposit_id, payload, path=None):
    target = _deposit_target(scope, target_id)
    updated = _validated_deposit(payload, target["termMonths"])
    updated["id"] = deposit_id
    destination = Path(path) if path else SNAPSHOT_PATH
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        record = snapshot.get(scope, {}).get(target_id)
        deposits = record.get("deposits", []) if isinstance(record, dict) else []
        index = next((index for index, item in enumerate(deposits) if item.get("id") == deposit_id), None)
        if index is None:
            raise KeyError("该笔存款不存在")
        deposits[index] = updated
        now = datetime.now().astimezone()
        snapshot["asOf"] = f"{now.year}年{now.month}月"
        _write_snapshot(snapshot, destination)
    return {"deposit": updated, "record": record, "asOf": snapshot["asOf"]}


def _long_term_records(snapshot):
    return migrate_snapshot_schema(snapshot)["stocks"]["longTerm"]["securities"]


def _validated_long_term_security(payload, existing=None):
    if not isinstance(payload, dict):
        raise ValueError("个股标的数据格式错误")
    name = str(payload.get("name", "")).strip()
    symbol = str(payload.get("symbol", "")).upper().strip()
    market = str(payload.get("market", "")).upper().strip()
    currency = str(payload.get("currency", "")).upper().strip()
    if not name or len(name) > 80:
        raise ValueError("标的名称不能为空且不能超过 80 个字符")
    if currency not in {"CNY", "USD"}:
        raise ValueError("币种只能选择 CNY 或 USD")
    if existing and currency != existing.get("currency"):
        raise ValueError("标的创建后不能修改币种")
    if currency == "USD":
        if market != "US" or not re.fullmatch(r"[A-Z][A-Z0-9.-]{0,9}", symbol):
            raise ValueError("美元标的必须使用有效的美国股票代码")
    else:
        expected_market = "SH" if symbol.startswith(("5", "6", "9")) else "SZ"
        if not re.fullmatch(r"\d{6}", symbol) or market != expected_market:
            raise ValueError("人民币标的代码或沪深市场不匹配")
    return {"name": name, "symbol": symbol, "market": market, "currency": currency}


def _snapshot_destination(path=None):
    return Path(path) if path else SNAPSHOT_PATH


def _load_destination(destination):
    try:
        return migrate_snapshot_schema(json.loads(destination.read_text(encoding="utf-8")))
    except FileNotFoundError:
        return migrate_snapshot_schema({"schemaVersion": 1, "asOf": ""})


def add_long_term_security(payload, path=None):
    security = _validated_long_term_security(payload)
    security.update({"id": uuid.uuid4().hex[:12], "transactions": []})
    destination = _snapshot_destination(path)
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        records = _long_term_records(snapshot)
        if any(item["market"] == security["market"] and item["symbol"] == security["symbol"] for item in records):
            raise ValueError("该长持标的已经存在")
        records.append(security)
        _touch_snapshot(snapshot)
        _write_snapshot(snapshot, destination)
    return {"security": security, "asOf": snapshot["asOf"]}


def update_long_term_security(security_id, payload, path=None):
    destination = _snapshot_destination(path)
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        records = _long_term_records(snapshot)
        index = next((i for i, item in enumerate(records) if item.get("id") == security_id), None)
        if index is None:
            raise KeyError("该长持标的不存在")
        validated = _validated_long_term_security(payload, records[index])
        if any(
            i != index and item["market"] == validated["market"] and item["symbol"] == validated["symbol"]
            for i, item in enumerate(records)
        ):
            raise ValueError("该长持标的已经存在")
        records[index] = {**records[index], **validated}
        _touch_snapshot(snapshot)
        _write_snapshot(snapshot, destination)
    return {"security": records[index], "asOf": snapshot["asOf"]}


def delete_long_term_security(security_id, confirmed=False, path=None):
    if not confirmed:
        raise ValueError("删除标的需要显式确认")
    destination = _snapshot_destination(path)
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        records = _long_term_records(snapshot)
        remaining = [item for item in records if item.get("id") != security_id]
        if len(remaining) == len(records):
            raise KeyError("该长持标的不存在")
        snapshot["stocks"]["longTerm"]["securities"] = remaining
        _touch_snapshot(snapshot)
        _write_snapshot(snapshot, destination)
    return {"deleted": security_id, "asOf": snapshot["asOf"]}


def _find_long_term_security(snapshot, security_id):
    security = next((item for item in _long_term_records(snapshot) if item.get("id") == security_id), None)
    if not security:
        raise KeyError("该长持标的不存在")
    return security


def _decimal_positive(value, field):
    try:
        number = Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        raise ValueError(f"{field}必须为数字") from None
    if not number.is_finite() or number <= 0:
        raise ValueError(f"{field}必须大于 0")
    return number


def _validated_transaction(payload):
    if not isinstance(payload, dict):
        raise ValueError("交易数据格式错误")
    date_text = str(payload.get("date", ""))
    try:
        trade_date = datetime.strptime(date_text, "%Y-%m-%d").date()
    except ValueError:
        raise ValueError("交易日期必须是有效日期") from None
    if trade_date > datetime.now().astimezone().date():
        raise ValueError("交易日期不能晚于今天")
    price = _decimal_positive(payload.get("price"), "成交价格")
    quantity = _decimal_positive(payload.get("quantity"), "成交数量")
    return {"date": date_text, "price": float(price), "quantity": float(quantity)}


def _touch_snapshot(snapshot):
    now = datetime.now().astimezone()
    snapshot["asOf"] = f"{now.year}年{now.month}月"


def add_long_term_transaction(security_id, payload, path=None):
    transaction = {"id": uuid.uuid4().hex[:12], **_validated_transaction(payload)}
    destination = _snapshot_destination(path)
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        security = _find_long_term_security(snapshot, security_id)
        security.setdefault("transactions", []).append(transaction)
        _touch_snapshot(snapshot)
        _write_snapshot(snapshot, destination)
    return {"transaction": transaction, "security": security, "asOf": snapshot["asOf"]}


def update_long_term_transaction(security_id, transaction_id, payload, path=None):
    updated = {"id": transaction_id, **_validated_transaction(payload)}
    destination = _snapshot_destination(path)
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        security = _find_long_term_security(snapshot, security_id)
        transactions = security.setdefault("transactions", [])
        index = next((i for i, item in enumerate(transactions) if item.get("id") == transaction_id), None)
        if index is None:
            raise KeyError("该笔交易不存在")
        transactions[index] = updated
        _touch_snapshot(snapshot)
        _write_snapshot(snapshot, destination)
    return {"transaction": updated, "security": security, "asOf": snapshot["asOf"]}


def delete_long_term_transaction(security_id, transaction_id, path=None):
    destination = _snapshot_destination(path)
    with _snapshot_lock:
        snapshot = _load_destination(destination)
        security = _find_long_term_security(snapshot, security_id)
        transactions = security.setdefault("transactions", [])
        remaining = [item for item in transactions if item.get("id") != transaction_id]
        if len(remaining) == len(transactions):
            raise KeyError("该笔交易不存在")
        security["transactions"] = remaining
        _touch_snapshot(snapshot)
        _write_snapshot(snapshot, destination)
    return {"deleted": transaction_id, "security": security, "asOf": snapshot["asOf"]}


def calculate_long_term_position(security, latest_price=None):
    transactions = security.get("transactions", [])
    quantity = sum((Decimal(str(item["quantity"])) for item in transactions), Decimal("0"))
    cost = sum(
        (Decimal(str(item["price"])) * Decimal(str(item["quantity"])) for item in transactions),
        Decimal("0"),
    )
    average = cost / quantity if quantity > 0 else Decimal("0")
    price = Decimal(str(latest_price)) if latest_price is not None else None
    market_value = price * quantity if price is not None else None
    profit = market_value - cost if market_value is not None else None
    return_rate = profit / cost * 100 if profit is not None and cost > 0 else None
    convert = lambda value: None if value is None else float(value)
    return {
        "quantity": convert(quantity),
        "cost": convert(cost),
        "averageCost": convert(average),
        "marketValue": convert(market_value),
        "profit": convert(profit),
        "returnRate": convert(return_rate),
    }
