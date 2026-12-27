"""Validate and preview edits before atomically replacing the runtime config."""

import hashlib
import json
import os
from tempfile import NamedTemporaryFile
from threading import Lock

from trading_system.configuration import CONFIG, CONFIG_PATH, component_lists, validate_config, versioned_config
from trading_system.domain.strategies import drawdown_dca_multiple, event_buy_amount
from trading_system.repositories.snapshots import _portfolio_snapshot
from trading_system.runtime import DEMO
from trading_system.services.markets import evaluate_index_status

_save_lock = Lock()


def editable_config():
    data = CONFIG_PATH.read_bytes()
    return {
        "config": versioned_config(json.loads(data)),
        "revision": hashlib.sha256(data).hexdigest(),
        "editable": not DEMO,
    }


def _components(config):
    groups = {}
    for path, items in component_lists(config):
        section = path.split(".")[0]
        group = {"stockFunds": "stocks", "multiStrategy": "strategies"}.get(section, section)
        groups.update({(group, item["id"]): item for item in items})
    groups.update({("cash", item["id"]): item for item in config["cash"]["deposits"]})
    groups.update({("strategies", item["id"]): item for item in config["multiStrategy"].get("usdReserves", [])})
    return groups


def _scenario(item, drawdown, index_level):
    if not item or item.get("enabled") is False:
        return None
    strategy = item.get("strategy")
    if item.get("instrumentType") == "listedEtf":
        strategy = "drawdownTopupOnly"
    if strategy in {"smileCurveSwing", "entryIndexDca"}:
        status = evaluate_index_status(item, {"close": index_level})
        return {
            "dailyAmount": status["multiple"] * item["baseAmount"],
            "currency": item["dailyCurrency"],
            "multiple": status["multiple"],
            "takeProfitPortion": status.get("takeProfitPortion"),
            "cumulativePortion": status.get("cumulativeTakeProfitPortion"),
        }
    if strategy == "eventBuy":
        return {"topupAmount": event_buy_amount(drawdown, item), "currency": "CNY"}
    if strategy in {"linearDrawdownDca", "entryDrawdownDca"} or "dailyAmount" in item:
        multiple = drawdown_dca_multiple(
            drawdown, item.get("step", item.get("drawdownStep")),
            item.get("startDrawdown", item.get("entryDrawdown")), item.get("maxMultiple"),
        )
        result = {"dailyAmount": multiple * item.get("dailyAmount", item.get("baseAmount", 0)),
                  "currency": item["dailyCurrency"], "multiple": multiple}
    elif strategy == "drawdownTopupOnly":
        result = {}
    else:
        return None
    topup = next((rule for rule in reversed(item.get("topups", [])) if drawdown + 1e-9 >= rule[0]), None)
    if topup:
        result.update({"topupAmount": topup[1], "topupCurrency": item.get("topupCurrency", item.get("dailyCurrency", item["currency"]))})
    return result


def preview_config(raw, drawdown=10, index_level=1000):
    if raw.get("schemaVersion") != 1:
        raise ValueError("配置编辑仅接受 schemaVersion 1")
    candidate, *_ = validate_config(raw)
    if type(drawdown) not in (int, float) or not 0 <= drawdown <= 100:
        raise ValueError("预览回撤须在 0 至 100 之间")
    if type(index_level) not in (int, float) or not 0 < index_level < 1e10:
        raise ValueError("预览指数点位须为正数")
    current_items, next_items = _components(CONFIG), _components(candidate)
    snapshot = _portfolio_snapshot()
    records = {**snapshot, "stocks": snapshot["stocks"]["funds"]}
    impacted, blockers, signals = [], [], []
    for group, key in sorted(current_items.keys() | next_items.keys()):
        previous = current_items.get((group, key))
        current = next_items.get((group, key))
        if previous == current:
            continue
        item = current or previous
        record = records.get(group, {}).get(key)
        if record is not None:
            holding = record.get("holding")
            open_record = bool(record.get("deposits") or record.get("positions") or holding != 0 and "deposits" not in record)
            identity_change = previous and current and any(
                previous.get(field) != current.get(field)
                for field in ("code", "symbol", "market", "currency", "termYears", "termMonths")
            )
            if open_record and previous and (current is None or identity_change):
                if group == "cash":
                    blockers.append(f"{item['name']}仍有存单记录。请保留原期限，并为不同期限新增配置。")
                else:
                    blockers.append(f"{group}/{key} 持仓或存单未结清。请保留该成分并停用，或先迁移记录。")
            impacted.append({"id": key, "name": item.get("name"), "group": group, "holding": holding,
                             "status": "保留并停用" if current and current.get("enabled") is False else
                             "保留记录" if current else "从配置移除"})
        before, after = _scenario(previous, drawdown, index_level), _scenario(current, drawdown, index_level)
        if before != after:
            signals.append({"id": key, "name": item.get("name"), "before": before, "after": after})
    budgets = {item["id"]: item for item in CONFIG["portfolio"]["assets"]}
    return {
        "budgets": [
            {"name": item["name"], "before": budgets[item["id"]]["targetBudget"], "after": item["targetBudget"],
             "limitBefore": budgets[item["id"]]["positionLimit"], "limitAfter": item["positionLimit"]}
            for item in candidate["portfolio"]["assets"]
        ],
        "positions": impacted, "blockers": blockers, "signals": signals,
    }


def _replace_bytes(path, data):
    temporary = None
    try:
        with NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", delete=False) as handle:
            temporary = path.parent / os.path.basename(handle.name)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        temporary.replace(path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def save_config(raw, revision):
    if DEMO:
        raise ValueError("示例配置支持预览。保存请使用个人运行目录。")
    with _save_lock:
        previous = CONFIG_PATH.read_bytes()
        if hashlib.sha256(previous).hexdigest() != revision:
            raise ValueError("配置文件已变更，请重新载入再编辑")
        impact = preview_config(raw)
        if impact["blockers"]:
            raise ValueError("；".join(impact["blockers"]))
        data = (json.dumps(raw, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode()
        _replace_bytes(CONFIG_PATH.with_suffix(".previous.json"), previous)
        _replace_bytes(CONFIG_PATH, data)
        return {"restartRequired": True}
