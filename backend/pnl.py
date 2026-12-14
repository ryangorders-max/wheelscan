"""
P/L and theta-decay view of the option positions open in the Schwab account.

Legs are grouped into strategies by underlying + expiration (a put credit
spread is its short and long leg together). For each strategy:

  - credit taken, what it costs to close now (at mid), P/L now, % of max
  - max profit / max loss / breakevens at expiration
  - theta per day now (Schwab's per-contract theta)
  - the GTC close order already working at Schwab, if any (read-only), its
    profit if filled, and the date it fills if the stock just sits here
  - curves: P/L day by day to expiration with the stock flat, up one
    expected move and down one; and P/L across prices today, halfway, and
    at expiration

Pricing is Black-Scholes with each leg's own implied volatility from the
chain, held constant (real IV usually drops as expiry nears, so decay tends
to come a little faster than drawn). The model is pinned to today's actual
mids: the gap between model and market today shrinks linearly to zero by
expiration, so "now" on every chart is the real quote, not a model guess.

P/L is for the options only. A covered call's shares are not in the curve
(its "max loss" is the call's, which the shares cover).
"""
from __future__ import annotations

import math
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from typing import Optional

import earnings_av
import positions
import schwab_source
from data import _norm_cdf

R = 0.045
DEFAULT_CLOSE_PCT = 60          # Ryan's close-early rule when no GTC is working


# ── pricing ──────────────────────────────────────────────────────────────
def bs(S: float, K: float, T: float, sigma: float, is_put: bool) -> float:
    if T <= 0 or sigma <= 0 or S <= 0:
        return max(0.0, K - S) if is_put else max(0.0, S - K)
    sq = sigma * math.sqrt(T)
    d1 = (math.log(S / K) + (R + 0.5 * sigma * sigma) * T) / sq
    d2 = d1 - sq
    if is_put:
        return K * math.exp(-R * T) * _norm_cdf(-d2) - S * _norm_cdf(-d1)
    return S * _norm_cdf(d1) - K * math.exp(-R * T) * _norm_cdf(d2)


def implied_vol(price: float, S: float, K: float, T: float, is_put: bool) -> Optional[float]:
    """Bisection IV from a price; None if the price is below intrinsic."""
    if price <= 0 or T <= 0:
        return None
    lo, hi = 0.01, 5.0
    if bs(S, K, T, hi, is_put) < price or bs(S, K, T, lo, is_put) > price:
        return None
    for _ in range(60):
        mid = (lo + hi) / 2
        if bs(S, K, T, mid, is_put) > price:
            hi = mid
        else:
            lo = mid
    return (lo + hi) / 2


# ── strategy naming ──────────────────────────────────────────────────────
def label(legs: list[dict], shares: int) -> str:
    shorts = [l for l in legs if l["qty"] < 0]
    longs = [l for l in legs if l["qty"] > 0]
    kinds = {l["putCall"] for l in legs}
    if len(legs) == 1:
        l = legs[0]
        if l["qty"] < 0:
            if l["putCall"] == "CALL":
                return "Covered call" if shares >= 100 * abs(l["qty"]) else "Short call"
            return "Cash-secured put"
        return f"Long {l['putCall'].lower()}"
    if len(legs) == 2 and len(shorts) == 1 and len(longs) == 1 and len(kinds) == 1:
        s, l = shorts[0], longs[0]
        if s["putCall"] == "PUT":
            return "Put credit spread" if s["strike"] > l["strike"] else "Put debit spread"
        return "Call credit spread" if s["strike"] < l["strike"] else "Call debit spread"
    if len(legs) == 4 and len(shorts) == 2 and len(longs) == 2 and kinds == {"PUT", "CALL"}:
        return "Iron condor"
    return f"{len(legs)}-leg position"


# ── close order matching ─────────────────────────────────────────────────
def match_close_order(legs: list[dict], orders: list[dict]) -> Optional[dict]:
    """A working order that closes these legs (same contracts, *_TO_CLOSE)."""
    occs = {l["occ"] for l in legs}
    for o in orders:
        o_occs = {x["occ"] for x in o["legs"]}
        closing = all(str(x.get("instruction", "")).endswith("TO_CLOSE") for x in o["legs"])
        if closing and o_occs and o_occs <= occs and o.get("price"):
            return o
    return None


# ── one strategy ─────────────────────────────────────────────────────────
def _leg_quote(chain: dict, leg: dict) -> dict:
    rows = chain.get(leg["expiration"])
    out = {"mid": None, "iv": None, "theta": None}
    if rows is None or rows.empty:
        return out
    m = rows[(rows["strike"] - leg["strike"]).abs() < 1e-6]
    if not m.empty:
        r = m.iloc[0]
        bid, ask = float(r.get("bid") or 0), float(r.get("ask") or 0)
        out["mid"] = (bid + ask) / 2 if bid > 0 and ask > 0 else float(r.get("lastPrice") or 0) or None
        iv = r.get("impliedVolatility")
        out["iv"] = float(iv) if iv is not None and iv == iv and iv > 0 else None
        th = r.get("theta")
        out["theta"] = float(th) if th is not None and th == th else None
    if out["iv"] is None:   # strike missing or no IV: borrow the nearest strike's
        near = rows.dropna(subset=["impliedVolatility"])
        if not near.empty:
            out["iv"] = float(near.iloc[(near["strike"] - leg["strike"]).abs().argsort().iloc[0]]["impliedVolatility"])
    return out


def build(symbol: str, legs: list[dict], orders: list[dict], shares: int, today: Optional[date] = None) -> dict:
    today = today or date.today()
    exp = date.fromisoformat(legs[0]["expiration"])
    days = max((exp - today).days, 0)
    S = schwab_source.get_price(symbol)
    chains = {}
    for kind in {l["putCall"] for l in legs}:
        chains[kind] = schwab_source.get_put_chain(symbol) if kind == "PUT" else schwab_source.get_call_chain(symbol)

    T0 = max(days, 0.5) / 365.0          # expiry day itself still has hours left
    L = []
    for leg in legs:
        q = _leg_quote(chains[leg["putCall"]], leg)
        is_put = leg["putCall"] == "PUT"
        iv = q["iv"] or (implied_vol(q["mid"], S, leg["strike"], T0, is_put) if q["mid"] else None) or 0.5
        mid = q["mid"] if q["mid"] is not None else bs(S, leg["strike"], T0, iv, is_put)
        offset = mid - bs(S, leg["strike"], T0, iv, is_put)   # market vs model today
        L.append({**leg, "isPut": is_put, "iv": iv, "mid": mid, "theta": q["theta"], "offset": offset})

    units = min(abs(l["qty"]) for l in L)

    def value(price: float, d: date) -> float:
        """Position value in dollars (negative = what you'd pay to close)."""
        left = max((exp - d).days, 0)
        T = (left if left > 0 else 0) / 365.0
        frac = (left / days) if days > 0 else 0.0
        v = 0.0
        for l in L:
            px = bs(price, l["strike"], T, l["iv"], l["isPut"]) + l["offset"] * frac
            v += l["qty"] * max(px, 0.0) * 100
        return v

    open_cash = -sum(l["qty"] * l["avgPrice"] * 100 for l in L)     # + = credit taken
    def pnl(price: float, d: date) -> float:
        return value(price, d) + open_cash

    now_val = sum(l["qty"] * l["mid"] * 100 for l in L)
    pnl_now = now_val + open_cash

    # expiration payoff: max profit/loss and breakevens on a fine grid
    ks = sorted({l["strike"] for l in L})
    hi_px = max(ks[-1], S) * 2.0
    grid = sorted({*[hi_px * i / 800 for i in range(0, 801)], *ks, S})
    at_exp = [(p, sum(l["qty"] * (max(0, l["strike"] - p) if l["isPut"] else max(0, p - l["strike"])) * 100 for l in L) + open_cash)
              for p in grid]
    vals = [v for _, v in at_exp]
    lab = label(legs, shares)
    net_calls = sum(l["qty"] for l in L if not l["isPut"])
    max_profit = max(vals) if not (net_calls > 0) else None          # long calls: uncapped upside
    # short calls: loss is uncapped, or (covered call) absorbed by the shares
    max_loss = min(vals) if net_calls >= 0 else None
    breakevens = []
    for (p1, v1), (p2, v2) in zip(at_exp, at_exp[1:]):
        if (v1 < 0 <= v2) or (v1 >= 0 > v2):
            breakevens.append(round(p1 + (p2 - p1) * (0 - v1) / (v2 - v1), 2) if v2 != v1 else round(p1, 2))

    # theta per day now: Schwab's per-share theta, else model one-day decay
    if all(l["theta"] is not None for l in L):
        theta_day = sum(l["qty"] * l["theta"] * 100 for l in L)
    else:
        theta_day = pnl(S, today + timedelta(days=1)) - pnl(S, today) if days > 0 else 0.0

    # GTC close: the working order, else the 60% rule as a suggestion
    credit_ps = open_cash / units / 100                              # per share, per spread
    order = match_close_order(legs, orders)
    if order:
        gtc = {"price": round(order["price"], 2), "source": "schwab", "duration": order.get("duration")}
    elif credit_ps > 0:
        gtc = {"price": round(credit_ps * (1 - DEFAULT_CLOSE_PCT / 100), 2), "source": "rule"}
    else:
        gtc = None
    if gtc:
        gtc["profit"] = round((credit_ps - gtc["price"]) * 100 * units, 2)
        gtc["pctOfMax"] = round((credit_ps - gtc["price"]) / credit_ps * 100, 0) if credit_ps > 0 else None

    # curves
    iv_ref = sum(l["iv"] for l in L) / len(L)
    em = S * iv_ref * math.sqrt(max(days, 1) / 365.0)                # one expected move by expiry
    dates = [today + timedelta(days=i) for i in range(days + 1)]
    decay = [{"date": d.isoformat(), "flat": round(pnl(S, d), 2), "up": round(pnl(S + em, d), 2),
              "down": round(pnl(max(S - em, 0.01), d), 2)} for d in dates]
    decay[0].update(flat=round(pnl_now, 2))                          # today = the real quote
    fill_date = None
    if gtc:
        for pt in decay:
            if pt["flat"] >= gtc["profit"]:
                fill_date = pt["date"]
                break
        gtc["fillDateIfFlat"] = fill_date

    lo, hi = max(0.01, min(S - 2.5 * em, ks[0] - 0.1 * S)), max(S + 2.5 * em, ks[-1] + 0.1 * S)
    prices = [lo + (hi - lo) * i / 60 for i in range(61)]
    halfway = today + timedelta(days=days // 2)
    curve = [{"price": round(p, 2), "today": round(pnl(p, today), 2), "half": round(pnl(p, halfway), 2),
              "expiry": round(pnl(p, exp), 2)} for p in prices]

    er = None
    try:
        er = earnings_av.lookup(symbol)
    except Exception:
        er = None

    collateral = None
    if lab == "Cash-secured put":
        collateral = L[0]["strike"] * 100 * abs(L[0]["qty"])
    elif lab == "Covered call":
        collateral = S * 100 * abs(L[0]["qty"])        # the shares, at today's price
    elif max_loss is not None and max_loss < 0:
        collateral = -max_loss

    return {
        "symbol": symbol, "label": lab, "expiration": exp.isoformat(), "dte": days, "price": round(S, 2),
        "units": units,
        "legs": [{"putCall": l["putCall"], "strike": l["strike"], "qty": l["qty"], "avgPrice": l["avgPrice"],
                  "mid": round(l["mid"], 2), "iv": round(l["iv"] * 100, 1)} for l in L],
        "credit": round(open_cash, 2), "creditPerShare": round(credit_ps, 2),
        "closeNow": round(-now_val, 2), "pnlNow": round(pnl_now, 2),
        "pctOfMax": round(pnl_now / max_profit * 100, 0) if max_profit and max_profit > 0 else None,
        "maxProfit": round(max_profit, 2) if max_profit is not None else None,
        "maxLoss": round(max_loss, 2) if max_loss is not None else None,
        "breakevens": breakevens, "thetaPerDay": round(theta_day, 2),
        "returnOnRisk": round(open_cash / collateral * 100, 1) if collateral and open_cash > 0 else None,
        "expectedMove": round(em, 2), "gtc": gtc,
        "earnings": er.isoformat() if er and today <= er <= exp else None,
        "decay": decay, "curve": curve, "halfwayDate": halfway.isoformat(),
    }


def get_pnl() -> dict:
    try:
        legs = schwab_source.get_option_legs()
    except schwab_source.SchwabUnavailable as exc:
        return {"strategies": [], "error": f"Schwab unavailable: {exc}"}
    try:
        orders, orders_err = schwab_source.get_open_orders(), None
    except schwab_source.SchwabUnavailable as exc:
        orders, orders_err = [], str(exc)
    shares, _ = positions.schwab_shares()

    groups: dict[tuple, list] = {}
    for l in legs:
        groups.setdefault((l["symbol"], l["expiration"]), []).append(l)

    def one(key):
        sym, _ = key
        try:
            return build(sym, groups[key], orders, (shares.get(sym) or {}).get("shares", 0))
        except Exception as exc:
            return {"symbol": sym, "expiration": key[1], "error": str(exc)}

    with ThreadPoolExecutor(max_workers=4) as ex:
        out = list(ex.map(one, sorted(groups, key=lambda k: (k[1], k[0]))))
    return {"strategies": out, "ordersError": orders_err}
