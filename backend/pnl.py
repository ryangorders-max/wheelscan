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
import time
from datetime import date, datetime, timedelta, timezone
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


# ── dividends (for early-assignment risk on short calls) ─────────────────
_div_cache: dict[str, tuple[float, Optional[dict]]] = {}
DIV_CACHE_S = 12 * 3600


def _as_date(v) -> Optional[date]:
    if v in (None, "", 0):
        return None
    if isinstance(v, (int, float)):            # epoch seconds (Yahoo)
        try:
            return datetime.fromtimestamp(v, tz=timezone.utc).date()
        except (OverflowError, OSError, ValueError):
            return None
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def next_dividend(symbol: str, today: Optional[date] = None) -> Optional[dict]:
    """Next ex-dividend date and per-payment amount: {exDate, amount,
    estimated, source}, or None for a stock that pays none. Schwab first
    (nextDividendDate / dividendPayAmount); if Schwab only has the LAST
    ex-date, the next one is estimated one payment period later. Yahoo as
    a fallback. Cached 12h."""
    today = today or date.today()
    hit = _div_cache.get(symbol)
    if hit and time.time() - hit[0] < DIV_CACHE_S:
        return hit[1]
    out = None
    try:
        f = (schwab_source.get_fundamentals([symbol]) or {}).get(symbol) or {}
        freq = int(_fnum(f.get("dividendFreq") or f.get("divFreq")) or 4) or 4
        amt = _fnum(f.get("dividendPayAmount") or f.get("divPayAmount"))
        if not amt and _fnum(f.get("dividendAmount") or f.get("divAmount")):
            amt = _fnum(f.get("dividendAmount") or f.get("divAmount")) / freq
        nxt = _as_date(f.get("nextDividendDate") or f.get("nextDivExDate"))
        last = _as_date(f.get("dividendDate") or f.get("divExDate"))
        est = False
        if (not nxt or nxt < today) and last:
            nxt, est = last, True
            while nxt < today:
                nxt += timedelta(days=round(365 / freq))
        if amt and nxt:
            out = {"exDate": nxt.isoformat(), "amount": round(amt, 4), "estimated": est, "source": "schwab"}
    except Exception:
        out = None
    if out is None:
        try:
            import yfinance as yf
            info = yf.Ticker(symbol).info or {}
            nxt = _as_date(info.get("exDividendDate"))
            rate = _fnum(info.get("dividendRate"))
            amt = _fnum(info.get("lastDividendValue")) or (rate / 4 if rate else None)
            est = False
            if nxt and nxt < today and amt:
                est = True
                while nxt < today:
                    nxt += timedelta(days=91)
            if amt and nxt:
                out = {"exDate": nxt.isoformat(), "amount": round(amt, 4), "estimated": est, "source": "yahoo"}
        except Exception:
            out = None
    _div_cache[symbol] = (time.time(), out)
    return out


def _fnum(v) -> Optional[float]:
    try:
        f = float(v)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def assignment_risk(L: list[dict], S: float, div: Optional[dict], today: date) -> Optional[dict]:
    """Early-assignment risk on short calls: in the money, an ex-dividend
    date before the call expires, and the call's time value (extrinsic)
    smaller than the dividend. That's when the holder does better
    exercising the day before ex-div to collect the dividend."""
    if not div:
        return None
    ex = date.fromisoformat(div["exDate"])
    worst = None
    for l in L:
        if l["isPut"] or l["qty"] >= 0 or not (today <= ex < l["exp"]):
            continue
        intrinsic = max(0.0, S - l["strike"])
        if intrinsic <= 0:
            continue
        extrinsic = max(0.0, l["mid"] - intrinsic)
        level = "high" if extrinsic < div["amount"] else "watch"
        r = {"level": level, "strike": l["strike"], "exDate": div["exDate"], "dividend": div["amount"],
             "extrinsic": round(extrinsic, 2), "estimated": div["estimated"]}
        if worst is None or (level == "high" and worst["level"] != "high"):
            worst = r
    return worst


# ── strategy naming ──────────────────────────────────────────────────────
def label(legs: list[dict], shares: int) -> str:
    stock = [l for l in legs if l["putCall"] == "STOCK"]
    opts = [l for l in legs if l["putCall"] != "STOCK"]
    shares = shares + sum(l["qty"] for l in stock)
    shorts = [l for l in opts if l["qty"] < 0]
    longs = [l for l in opts if l["qty"] > 0]
    puts = [l for l in opts if l["putCall"] == "PUT"]
    calls = [l for l in opts if l["putCall"] == "CALL"]
    exps = {l["expiration"] for l in opts}
    if not opts:
        return "Stock"
    if len(opts) == 1:
        l = opts[0]
        if l["qty"] < 0:
            if l["putCall"] == "CALL":
                return "Covered call" if shares >= 100 * abs(l["qty"]) else "Short call"
            return "Cash-secured put"
        return f"Long {l['putCall'].lower()}"
    if len(opts) == 2 and len(shorts) == 1 and len(longs) == 1:
        s, l = shorts[0], longs[0]
        if s["putCall"] == l["putCall"] and len(exps) == 2:
            kind = s["putCall"].lower()
            return f"{kind.capitalize()} calendar" if s["strike"] == l["strike"] else f"{kind.capitalize()} diagonal"
        if s["putCall"] == l["putCall"]:
            if s["putCall"] == "PUT":
                return "Put credit spread" if s["strike"] > l["strike"] else "Put debit spread"
            return "Call credit spread" if s["strike"] < l["strike"] else "Call debit spread"
    if len(opts) == 2 and len(shorts) == 2 and len(puts) == 1 and len(calls) == 1:
        return "Short straddle" if puts[0]["strike"] == calls[0]["strike"] else "Short strangle"
    if len(opts) == 2 and len(longs) == 2 and len(puts) == 1 and len(calls) == 1:
        return "Long straddle" if puts[0]["strike"] == calls[0]["strike"] else "Long strangle"
    if len(opts) == 3 and len(exps) == 1:
        sp = [l for l in shorts if l["putCall"] == "PUT"]
        sc = [l for l in shorts if l["putCall"] == "CALL"]
        lc = [l for l in longs if l["putCall"] == "CALL"]
        if len(sp) == 1 and len(sc) == 1 and len(lc) == 1 and lc[0]["strike"] > sc[0]["strike"]:
            return "Jade lizard"
    if len(opts) == 4 and len(shorts) == 2 and len(longs) == 2 and len(puts) == 2 and len(calls) == 2 and len(exps) == 1:
        sk = {l["strike"] for l in shorts}
        return "Iron butterfly" if len(sk) == 1 else "Iron condor"
    return f"{len(opts)}-leg position" + (" + stock" if stock else "")


# ── close order matching ─────────────────────────────────────────────────
def match_close_order(legs: list[dict], orders: list[dict]) -> Optional[dict]:
    """A working order that closes these legs (same contracts, *_TO_CLOSE)."""
    occs = {l.get("occ") for l in legs if l.get("occ")}
    for o in orders:
        o_occs = {x["occ"] for x in o["legs"]}
        closing = all(str(x.get("instruction", "")).endswith("TO_CLOSE") for x in o["legs"])
        if closing and o_occs and o_occs <= occs and o.get("price"):
            return o
    return None


# ── one strategy ─────────────────────────────────────────────────────────
def _leg_quote(chain: dict, leg: dict) -> dict:
    rows = chain.get(leg["expiration"])
    out = {"mid": None, "iv": None, "theta": None, "delta": None}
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
        de = r.get("delta")
        out["delta"] = float(de) if de is not None and de == de else None
    if out["iv"] is None:   # strike missing or no IV: borrow the nearest strike's
        near = rows.dropna(subset=["impliedVolatility"])
        if not near.empty:
            out["iv"] = float(near.iloc[(near["strike"] - leg["strike"]).abs().argsort().iloc[0]]["impliedVolatility"])
    return out


def build(symbol: str, legs: list[dict], orders: list[dict], shares: int,
          today: Optional[date] = None, chains: Optional[dict] = None, price: Optional[float] = None) -> dict:
    """legs: [{putCall: PUT|CALL|STOCK, qty (+long/-short; shares for STOCK),
    strike, expiration, avgPrice, occ?}]. Options may have different
    expirations (calendars): everything is drawn to the FIRST expiration."""
    today = today or date.today()
    opts = [l for l in legs if l["putCall"] != "STOCK"]
    stock = [l for l in legs if l["putCall"] == "STOCK"]
    if not opts:
        raise ValueError("add at least one option leg")
    end = min(date.fromisoformat(l["expiration"]) for l in opts)
    last = max(date.fromisoformat(l["expiration"]) for l in opts)
    days = max((end - today).days, 0)
    S = price if price is not None else schwab_source.get_price(symbol)
    chains = dict(chains or {})
    for kind in {l["putCall"] for l in opts} - set(chains):
        chains[kind] = schwab_source.get_put_chain(symbol) if kind == "PUT" else schwab_source.get_call_chain(symbol)

    L = []
    for leg in opts:
        q = _leg_quote(chains[leg["putCall"]], leg)
        is_put = leg["putCall"] == "PUT"
        exp = date.fromisoformat(leg["expiration"])
        ldays = max((exp - today).days, 0)
        T0 = max(ldays, 0.5) / 365.0                  # expiry day itself still has hours left
        iv = q["iv"] or (implied_vol(q["mid"], S, leg["strike"], T0, is_put) if q["mid"] else None) or 0.5
        mid = q["mid"] if q["mid"] is not None else bs(S, leg["strike"], T0, iv, is_put)
        offset = mid - bs(S, leg["strike"], T0, iv, is_put)   # market vs model today
        L.append({**leg, "isPut": is_put, "exp": exp, "days": ldays, "iv": iv, "mid": mid,
                  "theta": q["theta"], "delta": q["delta"], "offset": offset})

    units = min(abs(l["qty"]) for l in L)

    def opt_value(px: float, d: date) -> float:
        """Options' value in dollars (negative = what you'd pay to close)."""
        v = 0.0
        for l in L:
            left = max((l["exp"] - d).days, 0)
            frac = (left / l["days"]) if l["days"] > 0 else 0.0
            v += l["qty"] * max(bs(px, l["strike"], left / 365.0, l["iv"], l["isPut"]) + l["offset"] * frac, 0.0) * 100
        return v

    open_opt = -sum(l["qty"] * l["avgPrice"] * 100 for l in L)      # + = credit taken
    def pnl(px: float, d: date) -> float:
        return opt_value(px, d) + open_opt + sum(st["qty"] * (px - st["avgPrice"]) for st in stock)

    now_val = sum(l["qty"] * l["mid"] * 100 for l in L)
    stock_now = sum(st["qty"] * (S - st["avgPrice"]) for st in stock)
    pnl_now = now_val + open_opt + stock_now

    # payoff at the first expiration: max profit/loss and breakevens
    ks = sorted({l["strike"] for l in L})
    hi_px = max(ks[-1], S) * 2.0
    grid = sorted({*[hi_px * i / 400 for i in range(0, 401)], *ks, S})
    at_end = [(p, pnl(p, end)) for p in grid]
    vals = [v for _, v in at_end]
    slope = (at_end[-1][1] - at_end[-2][1]) / max(at_end[-1][0] - at_end[-2][0], 1e-9)
    # still moving ~$1+ per $1 at twice the price: uncapped (a stray long
    # back-month option on a calendar drifts by cents, which is not)
    max_profit = max(vals) if slope < 1.0 else None
    max_loss = min(vals) if slope > -1.0 else None        # short calls uncapped, or covered by shares held elsewhere
    breakevens = []
    for (p1, v1), (p2, v2) in zip(at_end, at_end[1:]):
        if (v1 < 0 <= v2) or (v1 >= 0 > v2):
            breakevens.append(round(p1 + (p2 - p1) * (0 - v1) / (v2 - v1), 2) if v2 != v1 else round(p1, 2))

    # theta per day now: Schwab's per-share theta, else model one-day decay
    if all(l["theta"] is not None for l in L):
        theta_day = sum(l["qty"] * l["theta"] * 100 for l in L)
    else:
        theta_day = pnl(S, today + timedelta(days=1)) - pnl(S, today) if days > 0 else 0.0

    # GTC close of the options: the working order, else the 60% rule as a suggestion
    credit_ps = open_opt / units / 100                              # per share, per spread
    order = match_close_order(legs, orders)
    if order:
        gtc = {"price": round(order["price"], 2), "source": "schwab", "duration": order.get("duration")}
    elif credit_ps > 0:
        gtc = {"price": round(credit_ps * (1 - DEFAULT_CLOSE_PCT / 100), 2), "source": "rule"}
    else:
        gtc = None
    if gtc:
        # a credit trade pays to close; a debit trade (calendar, long option) is paid to close
        opt_profit = (credit_ps - gtc["price"]) if credit_ps > 0 else (credit_ps + gtc["price"])
        gtc["profit"] = round(opt_profit * 100 * units + stock_now, 2)
        gtc["pctOfMax"] = round((credit_ps - gtc["price"]) / credit_ps * 100, 0) if credit_ps > 0 else None

    # curves
    iv_ref = sum(l["iv"] for l in L) / len(L)
    em = S * iv_ref * math.sqrt(max(days, 1) / 365.0)                # one expected move by expiry
    dates = [today + timedelta(days=i) for i in range(days + 1)]
    decay = [{"date": d.isoformat(), "flat": round(pnl(S, d), 2), "up": round(pnl(S + em, d), 2),
              "down": round(pnl(max(S - em, 0.01), d), 2)} for d in dates]
    decay[0].update(flat=round(pnl_now, 2))                          # today = the real quote
    if gtc:
        gtc["fillDateIfFlat"] = next((pt["date"] for pt in decay if pt["flat"] >= gtc["profit"]), None)

    lo, hi = max(0.01, min(S - 2.5 * em, ks[0] - 0.1 * S)), max(S + 2.5 * em, ks[-1] + 0.1 * S)
    prices = [lo + (hi - lo) * i / 60 for i in range(61)]
    halfway = today + timedelta(days=days // 2)
    curve = [{"price": round(p, 2), "today": round(pnl(p, today), 2), "half": round(pnl(p, halfway), 2),
              "expiry": round(pnl(p, end), 2)} for p in prices]

    try:
        er = earnings_av.lookup(symbol)
    except Exception:
        er = None

    lab = label(legs, shares)
    collateral = None
    if lab == "Cash-secured put":
        collateral = L[0]["strike"] * 100 * abs(L[0]["qty"])
    elif lab == "Covered call":
        collateral = S * 100 * abs(L[0]["qty"])        # the shares, at today's price
    elif max_loss is not None and max_loss < 0:
        collateral = -max_loss

    # position delta in share terms (Schwab's per-share delta; model fallback)
    def leg_delta(l):
        if l["delta"] is not None:
            return l["delta"]
        T = max(l["days"], 0.5) / 365.0
        sq = l["iv"] * math.sqrt(T)
        d1 = (math.log(S / l["strike"]) + (R + 0.5 * l["iv"] ** 2) * T) / sq
        return _norm_cdf(d1) - (1 if l["isPut"] else 0)
    delta_sh = sum(l["qty"] * leg_delta(l) * 100 for l in L) + sum(st["qty"] for st in stock)
    if not stock and label(legs, shares) == "Covered call":
        delta_sh += 100 * abs(L[0]["qty"])      # the shares under the call count toward the book's delta
    breached = [f"{l['strike']:g}{'P' if l['isPut'] else 'C'}" for l in L
                if l["qty"] < 0 and ((l["isPut"] and S < l["strike"]) or (not l["isPut"] and S > l["strike"]))]
    risk = None
    if any(not l["isPut"] and l["qty"] < 0 for l in L):
        try:
            risk = assignment_risk(L, S, next_dividend(symbol, today), today)
        except Exception:
            risk = None

    out_legs = [{"putCall": l["putCall"], "strike": l["strike"], "qty": l["qty"], "expiration": l["expiration"],
                 "avgPrice": l["avgPrice"], "mid": round(l["mid"], 2), "iv": round(l["iv"] * 100, 1)} for l in L]
    out_legs += [{"putCall": "STOCK", "qty": st["qty"], "avgPrice": st["avgPrice"]} for st in stock]
    return {
        "symbol": symbol, "label": lab, "expiration": end.isoformat(), "lastExpiration": last.isoformat(),
        "dte": days, "price": round(S, 2), "units": units, "legs": out_legs,
        "credit": round(open_opt, 2), "creditPerShare": round(credit_ps, 2), "stockPnl": round(stock_now, 2),
        "closeNow": round(-now_val, 2), "pnlNow": round(pnl_now, 2),
        "pctOfMax": round(pnl_now / max_profit * 100, 0) if max_profit and max_profit > 0 else None,
        "maxProfit": round(max_profit, 2) if max_profit is not None else None,
        "maxLoss": round(max_loss, 2) if max_loss is not None else None,
        "breakevens": breakevens, "thetaPerDay": round(theta_day, 2),
        "returnOnRisk": round(open_opt / collateral * 100, 1) if collateral and open_opt > 0 else None,
        "expectedMove": round(em, 2), "gtc": gtc,
        "deltaShares": round(delta_sh, 1), "collateral": round(collateral, 2) if collateral else None,
        "breached": breached, "assignmentRisk": risk,
        "earnings": er.isoformat() if er and today <= er <= last else None,
        "decay": decay, "curve": curve, "halfwayDate": halfway.isoformat(),
    }


def get_chain(symbol: str) -> dict:
    """Both sides of the chain for the tester: price, expirations, and per
    strike the bid/ask/mid/delta/IV of the put and the call."""
    symbol = symbol.upper()
    S = schwab_source.get_price(symbol)
    puts, calls = schwab_source.get_put_chain(symbol), schwab_source.get_call_chain(symbol)
    today = date.today()
    rows = {}
    for exp in sorted(set(puts) | set(calls)):
        by_k: dict[float, dict] = {}
        for side, ch in (("put", puts), ("call", calls)):
            df = ch.get(exp)
            if df is None:
                continue
            for _, r in df.iterrows():
                bid, ask = float(r.get("bid") or 0), float(r.get("ask") or 0)
                mid = (bid + ask) / 2 if bid > 0 and ask > 0 else float(r.get("lastPrice") or 0)
                d = r.get("delta")
                iv = r.get("impliedVolatility")
                by_k.setdefault(float(r["strike"]), {"strike": float(r["strike"])})[side] = {
                    "bid": round(bid, 2), "ask": round(ask, 2), "mid": round(mid, 2),
                    "delta": round(float(d), 3) if d is not None and d == d else None,
                    "iv": round(float(iv) * 100, 1) if iv is not None and iv == iv else None}
        rows[exp] = [by_k[k] for k in sorted(by_k)]
    return {"symbol": symbol, "price": round(S, 2),
            "expirations": [{"date": e, "dte": (date.fromisoformat(e) - today).days} for e in rows],
            "rows": rows}


def test_strategy(symbol: str, legs: list[dict]) -> dict:
    """Price a strategy you haven't placed: legs [{putCall, qty, strike,
    expiration, price}] where price is your expected fill per share."""
    symbol = symbol.upper()
    clean = []
    for l in legs:
        pc = str(l.get("putCall", "")).upper()
        q = int(l.get("qty") or 0)
        if q == 0:
            continue
        if pc == "STOCK":
            clean.append({"putCall": "STOCK", "qty": q, "avgPrice": float(l.get("price") or 0)})
        elif pc in ("PUT", "CALL"):
            clean.append({"putCall": pc, "qty": q, "strike": float(l["strike"]), "expiration": l["expiration"],
                          "avgPrice": float(l.get("price") or 0), "occ": ""})
    try:
        S = schwab_source.get_price(symbol)
        for st in clean:
            if st["putCall"] == "STOCK" and not st["avgPrice"]:
                st["avgPrice"] = S
        return build(symbol, clean, [], 0, price=S)
    except Exception as exc:
        return {"symbol": symbol, "error": str(exc)}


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
    return {"strategies": out, "ordersError": orders_err, "totals": totals(out)}


def totals(strategies: list[dict]) -> dict:
    """Portfolio roll-up across every open option strategy."""
    ok = [s for s in strategies if not s.get("error")]
    cash_secured = sum(s["collateral"] or 0 for s in ok if s["label"] != "Covered call")
    covered = sum(s["collateral"] or 0 for s in ok if s["label"] == "Covered call")
    return {
        "positions": len(ok),
        "thetaPerDay": round(sum(s["thetaPerDay"] for s in ok), 2),
        "pnlNow": round(sum(s["pnlNow"] for s in ok), 2),
        "creditOpen": round(sum(s["credit"] for s in ok if s["credit"] > 0), 2),
        # $ the book gains or loses if every underlying moves up 1% together
        "deltaDollarsPer1pct": round(sum(s["deltaShares"] * s["price"] * 0.01 for s in ok), 2),
        "capitalAtRisk": round(cash_secured, 2),     # CSP collateral + spread max losses
        "sharesCovered": round(covered, 2),          # shares under covered calls, at market
        "warnings": sum(1 for s in ok if s["breached"] or (s.get("assignmentRisk") or {}).get("level") == "high"),
        "byExpiration": _by_exp(ok),
    }


def _by_exp(ok: list[dict]) -> list[dict]:
    agg: dict[str, dict] = {}
    for s in ok:
        a = agg.setdefault(s["expiration"], {"expiration": s["expiration"], "positions": 0, "credit": 0.0, "capital": 0.0})
        a["positions"] += 1
        a["credit"] += max(s["credit"], 0)
        a["capital"] += (s["collateral"] or 0) if s["label"] != "Covered call" else 0
    return [{**v, "credit": round(v["credit"], 2), "capital": round(v["capital"], 2)} for _, v in sorted(agg.items())]
