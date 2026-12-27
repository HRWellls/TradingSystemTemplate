"""Disposable command-line worker for one fund-history refresh."""

import sys

from trading_system.services.funds import fetch_history


def main():
    if len(sys.argv) != 2 or not sys.argv[1].isdigit():
        raise SystemExit("usage: fund_history_worker FUND_CODE")
    fetch_history(sys.argv[1])


if __name__ == "__main__":
    main()
