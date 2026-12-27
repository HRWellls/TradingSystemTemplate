"""Server-side portfolio read model with live listed-security valuation."""

from datetime import datetime

from trading_system.configuration import CONFIG
from trading_system.repositories.snapshots import calculate_long_term_position, migrate_snapshot_schema
from trading_system.services.securities import get_security_status


def _position_value(record):
    if not isinstance(record, dict):
        return None
    positions = record.get("positions")
    if isinstance(positions, list):
        values = [item.get("holding") for item in positions]
        if any(not isinstance(value, (int, float)) for value in values):
            return None
        return float(sum(values))
    holding = record.get("holding")
    return float(holding) if isinstance(holding, (int, float)) else None


def _deposit_value(record):
    if not isinstance(record, dict) or not isinstance(record.get("deposits"), list):
        return None
    total = 0.0
    today = datetime.now().astimezone().date()
    for deposit in record["deposits"]:
        try:
            principal = float(deposit["principal"])
            rate = float(deposit["annualRate"])
            months = float(deposit["termMonths"])
        except (KeyError, TypeError, ValueError):
            return None
        try:
            start = datetime.strptime(deposit["startDate"], "%Y-%m-%d").date()
            maturity = datetime.strptime(deposit["maturityDate"], "%Y-%m-%d").date()
        except (TypeError, ValueError):
            total += principal
            continue
        term_days = (maturity - start).days
        if term_days <= 0:
            return None
        elapsed = max(0, min((today - start).days, term_days))
        maturity_profit = principal * rate / 100 * months / 12
        total += principal + maturity_profit * elapsed / term_days
    return total


def long_term_securities(snapshot, quote_loader=get_security_status, force_refresh=False):
    snapshot = migrate_snapshot_schema(snapshot)
    enriched = []
    for security in snapshot["stocks"]["longTerm"]["securities"]:
        base = calculate_long_term_position(security)
        quote = None
        error = None
        if base["quantity"] > 0:
            try:
                quote = quote_loader(security["market"], security["symbol"], force_refresh=force_refresh)
            except Exception as exc:
                error = str(exc)
        metrics = calculate_long_term_position(security, quote["latestPrice"] if quote else None)
        enriched.append({**security, "metrics": metrics, "quote": quote, "error": error})
    return enriched


def build_portfolio_summary(snapshot, quote_loader=get_security_status):
    snapshot = migrate_snapshot_schema(snapshot)
    exchange_rate = snapshot.get("exchangeRates", {}).get("USD_CNY")
    valid_rate = isinstance(exchange_rate, (int, float)) and exchange_rate > 0
    issues = []

    def converted(record, currency, label):
        value = _position_value(record)
        if value is None:
            issues.append(f"{label}持仓不完整")
            return None
        if currency == "USD":
            if not valid_rate and value != 0:
                issues.append(f"{label}缺少 USD/CNY 汇率")
                return None
            return value * (exchange_rate if valid_rate else 1)
        return value

    def unassigned(records, known_ids, default_currency=None):
        values = []
        for key, record in records.items():
            if key in known_ids or not isinstance(record, dict):
                continue
            currency = record.get("currency", default_currency)
            if isinstance(record.get("deposits"), list):
                value = _deposit_value(record)
            else:
                value = _position_value(record)
            if value == 0:
                continue
            issues.append(f"{key} 已脱离配置，仅汇总")
            if currency == "CNY":
                values.append(value)
            elif currency == "USD" and valid_rate and value is not None:
                values.append(value * exchange_rate)
            else:
                issues.append(f"{key} 缺少持仓币种、金额或汇率")
                values.append(None)
        return values

    categories = {}
    stock_values = []
    fund_records = snapshot["stocks"]["funds"]
    for item in CONFIG["stockFunds"]["items"]:
        record = fund_records.get(item["id"])
        currency = (record or {}).get("currency", item.get("currency", item.get("dailyCurrency", "CNY")))
        stock_values.append(converted(record, currency, item["shortName"]))
    stock_values.extend(unassigned(fund_records, {item["id"] for item in CONFIG["stockFunds"]["items"]}))
    stale = []
    long_term = long_term_securities(snapshot, quote_loader=quote_loader)
    for security in long_term:
        metrics = security["metrics"]
        if metrics["quantity"] <= 0:
            continue
        if metrics["marketValue"] is None:
            issues.append(f'{security["symbol"]}行情不可用')
            stock_values.append(None)
            continue
        if security["quote"].get("stale"):
            stale.append(security["symbol"])
        if security["currency"] == "USD" and not valid_rate:
            issues.append(f'{security["symbol"]}缺少 USD/CNY 汇率')
            stock_values.append(None)
        else:
            stock_values.append(metrics["marketValue"] * (exchange_rate if security["currency"] == "USD" else 1))
    categories["stocks"] = _category(stock_values)

    bond_values = [
        converted(snapshot.get("bonds", {}).get(fund["id"]), "CNY", fund["name"])
        for category in CONFIG["bonds"]["categories"] for fund in category["funds"]
    ]
    bond_values.extend(unassigned(snapshot.get("bonds", {}), {
        fund["id"] for category in CONFIG["bonds"]["categories"] for fund in category["funds"]
    }, "CNY"))
    categories["bonds"] = _category(bond_values)
    cash_values = [
        _deposit_value(snapshot.get("cash", {}).get(item["id"]))
        for item in CONFIG["cash"]["deposits"]
    ]
    cash_values.extend(unassigned(snapshot.get("cash", {}), {item["id"] for item in CONFIG["cash"]["deposits"]}, "CNY"))
    if any(value is None for value in cash_values):
        issues.append("现金存款不完整")
    categories["cash"] = _category(cash_values)
    categories["gold"] = _category([
        converted(snapshot.get("gold", {}).get(item["id"]), "CNY", item["shortName"])
        for item in CONFIG["gold"]["items"]
    ] + unassigned(snapshot.get("gold", {}), {item["id"] for item in CONFIG["gold"]["items"]}, "CNY"))
    strategy_values = [
        converted(
            snapshot.get("strategies", {}).get(item["id"]),
            (snapshot.get("strategies", {}).get(item["id"]) or {}).get("currency", item.get("currency", "CNY")),
            item["shortName"],
        )
        for item in CONFIG["multiStrategy"]["items"]
    ]
    for reserve in CONFIG["multiStrategy"].get("usdReserves", []):
        value = _deposit_value(snapshot.get("strategies", {}).get(reserve["id"]))
        if value is None:
            issues.append(f'{reserve["name"]}不完整')
        elif not valid_rate and value != 0:
            issues.append(f'{reserve["name"]}缺少 USD/CNY 汇率')
            value = None
        else:
            value *= exchange_rate if valid_rate else 1
        strategy_values.append(value)
    strategy_values.extend(unassigned(snapshot.get("strategies", {}), {
        item["id"] for item in CONFIG["multiStrategy"]["items"] + CONFIG["multiStrategy"].get("usdReserves", [])
    }))
    categories["strategies"] = _category(strategy_values)
    complete = bool(snapshot.get("asOf")) and all(item["complete"] for item in categories.values())
    total = sum(item["holding"] for item in categories.values()) if complete else None
    return {
        "asOf": snapshot.get("asOf", ""),
        "exchangeRates": snapshot.get("exchangeRates", {}),
        "complete": complete,
        "total": total,
        "categories": categories,
        "issues": sorted(set(issues)),
        "staleSymbols": stale,
        "longTerm": long_term,
    }


def _category(values):
    complete = all(value is not None for value in values)
    return {"complete": complete, "holding": sum(values) if complete else None}
