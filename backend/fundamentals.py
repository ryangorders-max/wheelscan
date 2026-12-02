"""
One company's key fundamentals for the watchlist's tap-to-expand card.

Schwab first (one instruments call, no daily cap), yfinance as the fallback.
Cached in memory for 6 hours: these numbers move once a quarter.
Percent fields come back as percents (25.3 = 25.3%), market cap in dollars.
"""
from __future__ import annotations

import time
from typing import Optional

import yfinance as yf

import schwab_source

TTL_S = 6 * 3600
_cache: dict[str, tuple[float, dict]] = {}


def _num(v) -> Optional[float]:
    try:
        f = float(v)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def _from_schwab(sym: str) -> Optional[dict]:
    f = (schwab_source.get_fundamentals([sym]) or {}).get(sym)
    if not f or not any(k != "assetType" for k in f):
        return None
    mcap = _num(f.get("marketCap"))
    if mcap is not None and 0 < mcap < 1e7:      # Schwab reports $M
        mcap *= 1e6
    return {
        "assetType": f.get("assetType"),
        "marketCap": mcap,
        "pe": _num(f.get("peRatio")),
        "beta": _num(f.get("beta")),
        "revenueGrowth": _num(f.get("revChangeTTM")),
        "grossMargin": _num(f.get("grossMarginTTM")),
        "operatingMargin": _num(f.get("operatingMarginTTM")),
        "netMargin": _num(f.get("netProfitMarginTTM", f.get("netMarginTTM"))),
        "debtToEquity": _num(f.get("totalDebtToEquity")),
        "dividendYield": _num(f.get("dividendYield")),
        "source": "schwab",
    }


def _from_yf(sym: str) -> dict:
    i = yf.Ticker(sym).info or {}
    pct = lambda v: round(v * 100, 2) if _num(v) is not None else None
    dte = _num(i.get("debtToEquity"))
    return {
        "assetType": i.get("quoteType"),
        "marketCap": _num(i.get("marketCap")),
        "pe": _num(i.get("trailingPE")),
        "beta": _num(i.get("beta")),
        "revenueGrowth": pct(i.get("revenueGrowth")),
        "grossMargin": pct(i.get("grossMargins")),
        "operatingMargin": pct(i.get("operatingMargins")),
        "netMargin": pct(i.get("profitMargins")),
        "debtToEquity": dte / 100 if dte is not None else None,   # yfinance gives 150 for 1.5x
        "dividendYield": None,
        "source": "yfinance",
    }


def get_fundamentals(sym: str) -> dict:
    sym = sym.upper()
    hit = _cache.get(sym)
    if hit and time.time() - hit[0] < TTL_S:
        return hit[1]
    out = None
    try:
        out = _from_schwab(sym)
    except schwab_source.SchwabUnavailable:
        out = None
    if out is None:
        try:
            out = _from_yf(sym)
        except Exception as e:
            return {"symbol": sym, "error": str(e)}
    out["symbol"] = sym
    _cache[sym] = (time.time(), out)
    return out
