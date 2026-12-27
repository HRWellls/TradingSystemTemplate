"""Exercise the same isolated demo used by clean checkouts and public CI."""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parents[1]


class OfflineDemoTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = TemporaryDirectory()
        cls.addClassCleanup(cls.directory.cleanup)
        cls.environment = {**os.environ, "TRADING_DEMO": "1", "TRADING_RUN_DIR": cls.directory.name}
        for key in ("TRADING_CONFIG", "TRADING_SNAPSHOT"):
            cls.environment.pop(key, None)
    def fetch(self, path, payload=None, method=None):
        command = [sys.executable, "-c", r"""
from io import BytesIO
import sys
from server import TradingSystemHandler

class LocalRequest:
    def __init__(self, request):
        self.reader = BytesIO(request)
        self.writer = BytesIO()

    def makefile(self, *args):
        return self.reader

    def sendall(self, data):
        self.writer.write(data)

method, path = sys.argv[1:]
body = sys.stdin.buffer.read()
request = LocalRequest(
    f"{method} {path} HTTP/1.0\r\nHost: localhost\r\n"
    f"Content-Length: {len(body)}\r\nContent-Type: application/json\r\n"
    "X-Trading-Config: 1\r\n\r\n".encode() + body
)
TradingSystemHandler(request, ("127.0.0.1", 0), None)
sys.stdout.buffer.write(request.writer.getvalue())
""", method or ("POST" if payload is not None else "GET"), path]
        body = json.dumps(payload).encode() if payload is not None else b""
        result = subprocess.run(command, input=body, cwd=ROOT, env=self.environment,
                                check=True, capture_output=True, timeout=10)
        headers, _, content = result.stdout.partition(b"\r\n\r\n")
        status = int(headers.split(b" ", 2)[1])
        if status >= 400:
            raise HTTPError(path, status, content.decode(), None, None)
        return content

    def load(self, path, payload=None):
        return json.loads(self.fetch(path, payload))

    def test_static_files_and_private_paths(self):
        for path in ["/", "/stocks.html", "/bonds.html", "/gold.html", "/cash.html",
                     "/strategies.html", "/configuration.html", "/assets/js/stocks.js"]:
            self.assertTrue(self.fetch(path))
        for path in ["/config.json", "/portfolio-snapshot.json", "/examples/config.json", "/README.md",
                     "/.git/config", "/assets/%2e%2e/config.json", "/pages/", "/assets/js/"]:
            for method in ("GET", "HEAD"):
                with self.assertRaises(HTTPError) as exc:
                    self.fetch(path, method=method)
                self.assertEqual(404, exc.exception.code)

    def test_shared_index_per_component_and_snapshot_states(self):
        build = self.load("/api/signals/strategies/demo-swing-a")
        sell = self.load("/api/signals/strategies/demo-swing-b")
        self.assertEqual(build["indexClose"], sell["indexClose"])
        self.assertEqual(2, build["multiple"])
        self.assertEqual("zero", build["holdingStatus"])
        self.assertEqual("unknown", sell["holdingStatus"])
        self.assertEqual(20, sell["actions"][0]["portion"])
        self.assertEqual(20, sell["actions"][0]["cumulativePortion"])
        self.assertTrue(sell["actions"][0]["requiresReview"])
        snapshot = self.load("/api/portfolio/snapshot")
        self.assertNotIn("demo-swing-b", snapshot["strategies"])

    def test_bond_credit_target_and_zero_weight_holding(self):
        config = self.load("/api/config")
        bond = self.load("/api/markets/bonds/temperature")
        self.assertEqual({"rate", "credit"}, {item["id"] for item in bond["categories"]})
        credit = next(item for item in bond["categories"] if item["id"] == "credit")
        self.assertIn("信用债", credit["benchmark"])
        fund = credit["funds"][0]
        self.assertEqual(config["bonds"]["total"] * 0.35, fund["target"])
        self.assertEqual(fund["target"] - 1750, fund["remaining"])
        self.assertEqual(7100, self.load("/api/portfolio/summary")["categories"]["bonds"]["holding"])
        self.assertEqual("gold", self.load("/api/markets/gold/temperature")["signal"]["id"])

    def test_budget_edit_preview_and_backtest_timing(self):
        editor = self.load("/api/config/editor")
        config = editor["config"]
        config["portfolio"]["totalTarget"] = 150000
        config["strategies"]["daily"]["maxMultiple"] = 2
        preview = self.load("/api/config/preview", {"config": config, "drawdown": 17})
        self.assertEqual(60000, preview["budgets"][0]["after"])
        self.assertEqual(3, preview["signals"][0]["before"]["multiple"])
        self.assertEqual(2, preview["signals"][0]["after"]["multiple"])
        self.assertEqual(480, preview["signals"][0]["after"]["topupAmount"])
        with self.assertRaises(HTTPError) as exc:
            self.load("/api/config/save", {"config": config, "revision": editor["revision"]})
        self.assertEqual(400, exc.exception.code)
        data = self.load("/api/funds/990001/backtest?period=1m&component=demo-equity", {})
        self.assertEqual(1, data["series"][0]["multiple"])
        self.assertEqual(0.0, data["series"][0]["signalDrawdown"])
        self.assertEqual(12, data["series"][0]["strategyInvested"])

    def test_offline_report(self):
        result = subprocess.run(
            [sys.executable, "scripts/daily_telegram_report.py", "--dry-run", "--no-refresh"],
            cwd=ROOT, env=self.environment, check=True, capture_output=True, text=True, timeout=20,
        )
        for label in ("示例权益基金", "示例点位基金 B", "持仓待核对", "债市温度计", "示例信用债", "黄金配置"):
            self.assertIn(label, result.stdout)


if __name__ == "__main__":
    unittest.main()
