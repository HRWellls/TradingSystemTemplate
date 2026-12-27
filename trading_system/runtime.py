"""Resolve private runtime files independently of the static dashboard."""

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "examples"
EXPLICIT_CONFIG = os.environ.get("TRADING_CONFIG")
DEFAULT_RUN_DIR = Path(EXPLICIT_CONFIG).expanduser().resolve().parent if EXPLICIT_CONFIG else ROOT
RUN_DIR = Path(os.environ.get("TRADING_RUN_DIR", DEFAULT_RUN_DIR)).expanduser().resolve()
DEMO = os.environ.get("TRADING_DEMO") == "1" or (
    "TRADING_RUN_DIR" not in os.environ and not EXPLICIT_CONFIG and not (ROOT / "config.json").exists()
)
if DEMO:
    CONFIG_PATH = EXAMPLES / "config.json"
    SNAPSHOT_PATH = EXAMPLES / "portfolio-snapshot.json"
else:
    CONFIG_PATH = Path(EXPLICIT_CONFIG).expanduser().resolve() if EXPLICIT_CONFIG else RUN_DIR / "config.json"
    SNAPSHOT_PATH = Path(os.environ.get("TRADING_SNAPSHOT", RUN_DIR / "portfolio-snapshot.json")).expanduser().resolve()
CACHE_ROOT = RUN_DIR / "data"
