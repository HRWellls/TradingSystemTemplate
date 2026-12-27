"""Deterministic fictional observations for the offline dashboard."""

from datetime import date, timedelta
from math import cos, sin

AS_OF = date(2025, 12, 31)
SOURCE = "虚构离线样本"


def fund_history(code):
    points = []
    n = 1400
    for i in range(n):
        day = AS_OF - timedelta(days=n - i - 1)
        phase = int(code) % 11
        nav = round(1.0 + i / 3500 + 0.065 * sin(i / 32 + phase) - max(0, i - n + 30) * 0.004, 5)
        points.append({"date": day.isoformat(), "nav": nav, "accumulatedNav": nav})
    return {
        "code": code, "points": points, "latestDate": AS_OF.isoformat(),
        "fetchedAt": f"{AS_OF}T12:00:00+00:00", "source": SOURCE, "cacheStatus": "demo",
    }


def index_quote(index_code):
    return {"indexCode": index_code, "date": AS_OF.isoformat(), "close": 1010.0, "source": SOURCE}


def bond_segment(index_category, period):
    offset = sum(ord(char) for char in index_category + period) % 20
    history = fund_history(f"{offset:06d}")["points"]
    wealth = [{"date": row["date"], "value": row["nav"]} for row in history]
    yields = [{"date": row["date"], "value": 2 + cos(i / 125 + offset) * 0.5}
              for i, row in enumerate(history)]
    return wealth, yields


def gold_inputs():
    gold, cpi, real_yield, dollar = [], [], [], []
    for year in range(1997, AS_OF.year + 1):
        for month in range(1, 13):
            day = f"{year}-{month:02d}-01"
            i = (year - 1997) * 12 + month
            gold.append({"date": day, "value": 320 * 1.004 ** i * (1 + 0.08 * sin(i / 17))})
            cpi.append({"date": day, "value": 155 * 1.002 ** i})
            real_yield.append({"date": day, "value": 1 + cos(i / 11)})
            dollar.append({"date": day, "value": 105 + 7 * sin(i / 11)})
    gdp = [{"year": year, "value": 25e12 * 1.035 ** (year - 1997)} for year in range(1997, AS_OF.year)]
    return gold, cpi, real_yield, dollar, gdp
