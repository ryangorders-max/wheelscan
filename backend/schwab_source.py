"""
Optional Schwab data source, via schwab-oauth-service.

Primary source for live price and option-chain data (real broker-quoted
bid/ask and Greeks) when SCHWAB_OAUTH_SERVICE_URL and
SCHWAB_OAUTH_SERVICE_SECRET are configured. data.py falls back to yfinance
on SchwabUnavailable. Deliberately does NOT touch HV30/SMA20/sector/
marketCap/earnings — those stay yfinance-only regardless of Schwab's
availability, since schwab-oauth-service doesn't expose them.

get_put_chain/get_call_chain return {expiration_str: DataFrame} with the
same columns yfinance's t.option_chain(exp).puts/.calls has (strike, bid,
ask, openInterest, impliedVolatility, delta) — this is what lets the
existing per-row processing loops in data.py work unchanged regardless of
which source they're fed from.
"""
import os
from typing import Optional

import httpx
import pandas as pd

BASE_URL = os.environ.get("SCHWAB_OAUTH_SERVICE_URL", "").rstrip("/")
SHARED_SECRET = os.environ.get("SCHWAB_OAUTH_SERVICE_SECRET")
TIMEOUT = 8


class SchwabUnavailable(Exception):
    """Schwab data can't be used right now — caller should fall back to yfinance."""


def _get(path: str, params: Optional[dict] = None) -> dict:
    if not BASE_URL or not SHARED_SECRET:
        raise SchwabUnavailable("SCHWAB_OAUTH_SERVICE_URL/SECRET not configured")
    try:
        resp = httpx.get(
            f"{BASE_URL}{path}",
            params=params,
            headers={"X-Internal-Secret": SHARED_SECRET},
            timeout=TIMEOUT,
        )
        resp.raise_for_status()
        return resp.json()
    except httpx.HTTPError as exc:
        raise SchwabUnavailable(str(exc)) from exc


def get_price(symbol: str) -> float:
    data = _get(f"/quote/{symbol}")
    quote = (data.get(symbol) or {}).get("quote", {})
    price = quote.get("lastPrice") or quote.get("mark") or quote.get("closePrice")
    if not price:
        raise SchwabUnavailable(f"no usable price in Schwab quote for {symbol}")
    return float(price)


def _chain_by_expiration(symbol: str, exp_map_key: str) -> dict[str, pd.DataFrame]:
    data = _get(f"/chains/{symbol}", params={"strikeCount": 40})
    exp_map = data.get(exp_map_key) or {}

    rows_by_exp: dict[str, list[dict]] = {}
    for exp_key, strikes in exp_map.items():
        # Schwab keys expirations as "YYYY-MM-DD:daysToExpiration"
        exp_str = exp_key.split(":")[0]
        rows = rows_by_exp.setdefault(exp_str, [])
        for strike_str, contracts in strikes.items():
            for c in contracts:
                iv_raw = c.get("volatility")  # Schwab reports as a percentage, e.g. 42.5
                rows.append({
                    "strike": float(strike_str),
                    # Chain contracts use "bid"/"ask"/"last"/"mark" — "bidPrice"/
                    # "askPrice" only exist on the equity /quotes payload.
                    "bid": c.get("bid") or c.get("bidPrice") or 0.0,
                    "ask": c.get("ask") or c.get("askPrice") or 0.0,
                    "lastPrice": c.get("mark") or c.get("last") or c.get("closePrice") or 0.0,
                    "openInterest": c.get("openInterest") or 0,
                    "impliedVolatility": (iv_raw / 100.0) if iv_raw and iv_raw > 0 else None,
                    "delta": c.get("delta"),
                    "theta": c.get("theta"),   # per share per day, already negative for longs
                    # last actual trade and today's contracts traded, so a
                    # wide market with nothing printed today can be flagged
                    "last": c.get("last") or 0.0,
                    "volume": c.get("totalVolume") or 0,
                })

    if not rows_by_exp:
        raise SchwabUnavailable(f"empty option chain from Schwab for {symbol}")
    return {exp: pd.DataFrame(rows) for exp, rows in rows_by_exp.items()}


def get_put_chain(symbol: str) -> dict[str, pd.DataFrame]:
    return _chain_by_expiration(symbol, "putExpDateMap")


def get_call_chain(symbol: str) -> dict[str, pd.DataFrame]:
    return _chain_by_expiration(symbol, "callExpDateMap")


def get_fundamentals(symbols: list[str]) -> dict[str, dict]:
    """{symbol: {assetType, netProfitMarginTTM, revChangeTTM, marketCap, ...}}
    via the proxy's /fundamentals (Schwab instruments, FUNDAMENTAL projection).
    No daily cap, unlike Alpha Vantage's free tier."""
    out: dict[str, dict] = {}
    for i in range(0, len(symbols), 50):
        out.update(_get("/fundamentals", params={"symbols": ",".join(symbols[i:i + 50])}) or {})
    return out


def _parse_occ(sym: str) -> Optional[dict]:
    """'HOOD  261120P00075000' -> {expiration: '2026-11-20', putCall: 'PUT', strike: 75.0}"""
    s = (sym or "").replace(" ", "")
    tail = s[-15:]
    if len(s) < 16 or tail[6] not in "CP" or not tail[:6].isdigit() or not tail[7:].isdigit():
        return None
    return {
        "expiration": f"20{tail[0:2]}-{tail[2:4]}-{tail[4:6]}",
        "putCall": "PUT" if tail[6] == "P" else "CALL",
        "strike": int(tail[7:]) / 1000.0,
    }


def _position_rows(data) -> list[dict]:
    """Every position row from the proxy's /positions, whether it returns one
    account ({securitiesAccount: ...}) or a list of them."""
    accts = data if isinstance(data, list) else [data]
    rows = []
    for a in accts:
        if not isinstance(a, dict):
            continue
        acct = a.get("securitiesAccount", a)
        rows.extend(acct.get("positions", []) or [])
    return rows


def get_balances() -> dict:
    """Balances for the linked Schwab account(s), summed, from the same
    /positions payload: {netCash, netLiq, availableFunds, maintenance}.

    netCash is thinkorswim's "Cash & Sweep Vehicle": cash + money market +
    margin balance (negative when borrowing). Unlike available funds, it
    excludes borrowing room. A figure Schwab doesn't send comes back None."""
    data = _get("/positions")
    accts = data if isinstance(data, list) else [data]
    blocks = [((a.get("securitiesAccount") or a).get("currentBalances") or {})
              for a in accts if isinstance(a, dict)]
    blocks = [b for b in blocks if b]
    if not blocks:
        raise SchwabUnavailable("Schwab sent no balances for this account")

    def first(b, *keys):
        return next((_num(b[k]) for k in keys if b.get(k) is not None), None)

    def total(vals):
        vals = list(vals)
        return None if any(v is None for v in vals) else round(sum(vals), 2)

    def net_cash(b):
        cash = first(b, "cashBalance", "totalCash")
        if cash is None:
            return None
        return cash + (first(b, "moneyMarketFund") or 0) + (first(b, "marginBalance") or 0)

    return {
        "netCash": total(net_cash(b) for b in blocks),
        "netLiq": total(first(b, "liquidationValue", "equity") for b in blocks),
        "availableFunds": total(first(b, "availableFunds", "cashAvailableForTrading") for b in blocks),
        "maintenance": total(first(b, "maintenanceRequirement") or 0 for b in blocks),
    }


def get_option_positions() -> list[dict]:
    """Open SHORT option positions in the linked Schwab account, via the proxy's
    /positions. [{symbol, putCall, strike, expiration, qty, openPremium, broker}]"""
    data = _get("/positions")
    out = []
    for p in _position_rows(data):
        inst = p.get("instrument") or {}
        if inst.get("assetType") != "OPTION":
            continue
        short = _num(p.get("shortQuantity"))
        if short <= 0:
            continue
        occ = _parse_occ(inst.get("symbol", ""))
        if not occ:
            continue
        out.append({
            "symbol": (inst.get("underlyingSymbol") or inst.get("symbol", "").split()[0]).upper(),
            **occ,
            "putCall": inst.get("putCall") or occ["putCall"],
            "qty": int(short),
            "openPremium": round(_num(p.get("averagePrice")), 2) or None,
            "broker": "Schwab",
        })
    return out


def get_option_legs() -> list[dict]:
    """Every option position, long and short, with a signed quantity:
    [{symbol, occ, putCall, strike, expiration, qty (+long / -short), avgPrice}].
    Used to rebuild spreads (a credit spread is a short leg plus a long one)."""
    data = _get("/positions")
    out = []
    for p in _position_rows(data):
        inst = p.get("instrument") or {}
        if inst.get("assetType") != "OPTION":
            continue
        occ = _parse_occ(inst.get("symbol", ""))
        if not occ:
            continue
        qty = int(_num(p.get("longQuantity")) - _num(p.get("shortQuantity")))
        if qty == 0:
            continue
        out.append({
            "symbol": (inst.get("underlyingSymbol") or inst.get("symbol", "").split()[0]).upper(),
            "occ": (inst.get("symbol") or "").replace(" ", ""),
            **occ,
            "putCall": inst.get("putCall") or occ["putCall"],
            "qty": qty,
            "avgPrice": round(_num(p.get("averagePrice")), 4),
        })
    return out


def get_open_orders() -> list[dict]:
    """Open (working) orders via the proxy's /orders, flattened:
    [{price, orderType, duration, status, legs: [{occ, instruction, qty}]}].
    Raises SchwabUnavailable if the proxy predates the /orders route."""
    data = _get("/orders")
    out = []
    for o in data if isinstance(data, list) else []:
        legs = []
        for leg in o.get("orderLegCollection") or []:
            inst = leg.get("instrument") or {}
            if inst.get("assetType") != "OPTION":
                continue
            legs.append({"occ": (inst.get("symbol") or "").replace(" ", ""),
                         "instruction": leg.get("instruction"), "qty": int(_num(leg.get("quantity")))})
        if legs:
            out.append({"price": _num(o.get("price")) or None, "orderType": o.get("orderType"),
                        "duration": o.get("duration"), "status": o.get("status"), "legs": legs})
    return out


def get_share_positions() -> dict[str, dict]:
    """Long stock and ETF positions in the linked Schwab account:
    {SYM: {shares, costBasis}}. costBasis is Schwab's average cost per share."""
    data = _get("/positions")
    out: dict[str, dict] = {}
    for p in _position_rows(data):
        inst = p.get("instrument") or {}
        if inst.get("assetType") not in ("EQUITY", "COLLECTIVE_INVESTMENT"):
            continue
        qty = int(_num(p.get("longQuantity")))
        sym = (inst.get("symbol") or "").upper()
        if qty <= 0 or not sym:
            continue
        basis = _num(p.get("taxLotAverageLongPrice")) or _num(p.get("averageLongPrice")) or _num(p.get("averagePrice"))
        prev = out.get(sym)
        if prev:   # same name in two accounts: add shares, weight the basis
            tot = prev["shares"] + qty
            b = ((prev["costBasis"] or 0) * prev["shares"] + basis * qty) / tot if basis and prev["costBasis"] else (prev["costBasis"] or basis)
            out[sym] = {"shares": tot, "costBasis": round(b, 2) if b else None}
        else:
            out[sym] = {"shares": qty, "costBasis": round(basis, 2) if basis else None}
    return out


def _num(v) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def get_quotes(symbols: list[str]) -> dict[str, dict]:
    """{SYM: {last, change, changePct, high, low, prevClose, volume, high52, low52}}
    One proxy call via /quotes; falls back to /quote per symbol if the proxy
    hasn't been redeployed with /quotes yet."""
    syms = [s.upper() for s in symbols if s]
    if not syms:
        return {}
    try:
        raw = _get("/quotes", params={"symbols": ",".join(syms)}) or {}
    except SchwabUnavailable as exc:
        if "404" not in str(exc):
            raise
        raw = {}
        for s in syms:
            try:
                raw.update(_get(f"/quote/{s}") or {})
            except SchwabUnavailable:
                continue
    out = {}
    for sym, d in raw.items():
        q = (d or {}).get("quote") or {}
        last = _num(q.get("lastPrice")) or _num(q.get("mark"))
        prev = _num(q.get("closePrice"))
        if not last:
            continue
        chg = q.get("netChange")
        pct = q.get("netPercentChange")
        out[sym.upper()] = {
            "last": round(last, 2),
            "change": round(_num(chg), 2) if chg is not None else (round(last - prev, 2) if prev else None),
            "changePct": round(_num(pct), 2) if pct is not None else (round((last - prev) / prev * 100, 2) if prev else None),
            "high": _num(q.get("highPrice")) or None,
            "low": _num(q.get("lowPrice")) or None,
            "prevClose": prev or None,
            "volume": int(_num(q.get("totalVolume"))) or None,
            "high52": _num(q.get("52WeekHigh")) or None,
            "low52": _num(q.get("52WeekLow")) or None,
        }
    return out
