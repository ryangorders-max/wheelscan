from __future__ import annotations

import math
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeout
from datetime import date, datetime
from typing import Optional

import yfinance as yf

import earnings_av
import schwab_source

# ---------------------------------------------------------------------------
# Black-Scholes helpers
# ---------------------------------------------------------------------------

def _norm_cdf(x: float) -> float:
    """Cumulative standard normal distribution via math.erfc (no scipy needed)."""
    return 0.5 * math.erfc(-x / math.sqrt(2))


def bs_put_delta(S: float, K: float, T: float, r: float, sigma: float) -> Optional[float]:
    """
    Black-Scholes delta for a European put option.

    Parameters
    ----------
    S     : current underlying price
    K     : strike price
    T     : time to expiration in years  (dte / 365)
    r     : risk-free rate (annualised, e.g. 0.05 for 5%)
    sigma : implied volatility (annualised, e.g. 0.40 for 40%)

    Returns
    -------
    Put delta in (-1, 0), or None if inputs are invalid.
    """
    if S <= 0 or K <= 0 or T <= 0 or sigma <= 0:
        return None
    try:
        d1 = (math.log(S / K) + (r + 0.5 * sigma ** 2) * T) / (sigma * math.sqrt(T))
        # put delta = N(d1) - 1
        return round(_norm_cdf(d1) - 1.0, 4)
    except (ValueError, ZeroDivisionError):
        return None

def bs_call_delta(S: float, K: float, T: float, r: float, sigma: float) -> Optional[float]:
    """Black-Scholes delta for a European call option. Returns value in (0, 1)."""
    if S <= 0 or K <= 0 or T <= 0 or sigma <= 0:
        return None
    try:
        d1 = (math.log(S / K) + (r + 0.5 * sigma ** 2) * T) / (sigma * math.sqrt(T))
        return round(_norm_cdf(d1), 4)
    except (ValueError, ZeroDivisionError):
        return None


SYMBOL_TIMEOUT = 10  # seconds per symbol


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _safe_int(val, default: int = 0) -> int:
    """Convert val to int, treating None/NaN/inf as default."""
    try:
        f = float(val)
        return default if (math.isnan(f) or math.isinf(f)) else int(f)
    except (TypeError, ValueError):
        return default


def _safe_float(val, default: float = 0.0) -> float:
    """Convert val to float, treating None/NaN/inf as default."""
    try:
        f = float(val)
        return default if (math.isnan(f) or math.isinf(f)) else f
    except (TypeError, ValueError):
        return default


def _row_mid(row, bid: float, ask: float) -> tuple[float, bool]:
    """
    Mid price for a chain row. Outside market hours yfinance (and sometimes
    Schwab) report bid/ask as 0, which used to drop every contract. Fall back
    to the last traded price and flag it as stale so the UI/scoring can tell.
    """
    if bid > 0 and ask > 0:
        return round((bid + ask) / 2, 4), False
    last = _safe_float(row.get("lastPrice"))
    if last > 0:
        return round(last, 4), True
    return round((bid + ask) / 2, 4), False

WIDE_SPREAD_PCT = 25.0   # bid-ask gap above this share of the mid = "wide"


def _liquidity(row, bid: float, ask: float, mid: float) -> dict:
    """Last trade, today's volume and how wide the market is, for one chain
    row. The mid on a strike with a 40% spread and nothing printed today is a
    guess, not a price you'll get; these let the picker skip those and the UI
    say so. Schwab rows carry "last"/"volume"; yfinance's are lastPrice/volume."""
    last = _safe_float(row.get("last")) if "last" in row else _safe_float(row.get("lastPrice"))
    volume = _safe_int(row.get("volume"))
    spread = round((ask - bid) / mid * 100, 1) if (bid > 0 and ask > 0 and mid > 0) else None
    return {
        "last": round(last, 2) if last > 0 else None,
        "volume": volume,
        "spreadPct": spread,
        "untraded": volume == 0,
        "wideSpread": spread is not None and spread > WIDE_SPREAD_PCT,
    }


def _liq_pen_fn(contracts: list[dict]):
    """1 for a strike that's unlikely to fill near its mid: a wide market, or
    no trades today. 'No trades' only counts once the chain shows any volume
    at all, so before the open (when every strike reads 0) nothing is
    penalised for it."""
    active = any((c.get("volume") or 0) > 0 for c in contracts)
    return lambda c: 1 if (c.get("wideSpread") or (active and c.get("untraded"))) else 0


def _inv_norm(p: float) -> float:
    """
    Rational approximation of the inverse normal CDF (Abramowitz & Stegun 26.2.17).
    Accurate to ~3e-4 over (0, 1) — plenty for strike estimation.
    """
    if p <= 0 or p >= 1:
        return 0.0
    q = min(p, 1 - p)
    c = math.sqrt(-2.0 * math.log(q))
    num = 2.515517 + 0.802853 * c + 0.010328 * c ** 2
    den = 1.0 + 1.432788 * c + 0.189269 * c ** 2 + 0.001308 * c ** 3
    x = c - num / den
    return x if p >= 0.5 else -x


def _delta_proxy_range(
    price: float,
    iv: float,           # decimal, e.g. 1.20 for 120% IV
    dte: int,
    target_delta: float = 0.20,
    r: float = 0.045,
    band: float = 0.08,  # ±8% around the theoretical center strike
) -> tuple[float, float]:
    """
    Return (low_strike, high_strike) centred on the strike that should have
    approximately `target_delta` for a put, derived analytically from B-S d1.

    For a put: delta = N(d1) - 1
    Setting N(d1) - 1 = -target_delta  →  d1 = N⁻¹(1 - target_delta)
    Then solving d1 = [ln(S/K) + (r + σ²/2)T] / (σ√T) for K:
        K = S · exp(σ√T · d1_target - (r + σ²/2) · T)   [note sign flip]

    This naturally widens on high-IV names (ASTS 120% IV → strike ~40% OTM)
    and narrows on low-IV names (PLTR 50% IV → strike ~10% OTM).
    """
    T = dte / 365.0
    if T <= 0 or iv <= 0 or price <= 0:
        # hard fallback: 15-25% OTM band
        return price * 0.75, price * 0.85

    d1_target = _inv_norm(1.0 - target_delta)   # e.g. 0.842 for 20-delta put
    center = price * math.exp(
        -(d1_target * iv * math.sqrt(T) - (r + 0.5 * iv ** 2) * T)
    )
    return center * (1.0 - band), center * (1.0 + band)


def _to_date(val) -> Optional[date]:
    if val is None:
        return None
    if isinstance(val, date) and not isinstance(val, datetime):
        return val
    if isinstance(val, datetime):
        return val.date()
    try:
        return datetime.strptime(str(val)[:10], "%Y-%m-%d").date()
    except Exception:
        return None


def _parse_earnings(t: yf.Ticker) -> Optional[date]:
    """Return the next future earnings date, or None if unknown / already passed.
    Alpha Vantage's calendar (1 call/day for every symbol) first; yfinance fallback."""
    try:
        d = earnings_av.lookup(getattr(t, "ticker", ""))
        if d:
            return d
    except Exception:
        pass
    try:
        cal = t.calendar
        if cal is None:
            return None
        if isinstance(cal, dict):
            ed = cal.get("Earnings Date")
            if ed:
                d = _to_date(ed[0] if isinstance(ed, list) else ed)
                # yfinance often returns the most-recent past date; discard it
                return d if d and d > date.today() else None
        elif hasattr(cal, "columns") and "Earnings Date" in cal.columns:
            d = _to_date(cal["Earnings Date"].iloc[0])
            return d if d and d > date.today() else None
    except Exception:
        pass
    return None


def _price_stats(t: yf.Ticker) -> dict:
    """
    Fetch a year of daily closes once and derive:
      hv30       – 30-day annualised realised vol (decimal, e.g. 0.85)
      sma20      – 20-day simple moving average of close prices
      sma200     – 200-day simple moving average
      sma200Slope– % change of the 200-day average over the last 20 sessions
      rsi14      – 14-day RSI (Wilder smoothing)
    Returns a dict; missing fields are None.
    """
    out = {"hv30": None, "sma20": None, "sma200": None, "sma200Slope": None, "rsi14": None}
    try:
        import numpy as np
        hist = t.history(period="1y")
        if hist.empty or len(hist) < 20:
            return out
        closes = hist["Close"].dropna()

        # HV30 from last 30 log-returns
        log_ret = np.log(closes / closes.shift(1)).dropna()
        sample = log_ret.tail(30)
        if len(sample) >= 10:
            out["hv30"] = float(sample.std() * np.sqrt(252))

        # 20-day SMA
        if len(closes) >= 20:
            out["sma20"] = float(closes.tail(20).mean())

        # 200-day SMA and its direction over the last month of sessions
        if len(closes) >= 200:
            sma200 = closes.rolling(200).mean()
            out["sma200"] = float(sma200.iloc[-1])
            if len(closes) >= 220 and sma200.iloc[-21] > 0:
                out["sma200Slope"] = float((sma200.iloc[-1] / sma200.iloc[-21] - 1) * 100)

        # RSI(14), Wilder smoothing
        if len(closes) >= 30:
            delta = closes.diff().dropna()
            gain = delta.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
            loss = (-delta.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
            g, l = float(gain.iloc[-1]), float(loss.iloc[-1])
            out["rsi14"] = 100.0 if l == 0 else float(100 - 100 / (1 + g / l))
    except Exception:
        pass
    return out


def _iv30_approx(t: yf.Ticker, price: float) -> Optional[float]:
    """Average ATM put IV from nearest expiration >= 20 DTE."""
    try:
        today = date.today()
        candidates = [
            e for e in (t.options or [])
            if (_to_date(e) - today).days >= 20
        ]
        if not candidates:
            return None
        puts = t.option_chain(candidates[0]).puts
        if puts.empty:
            return None
        puts = puts[puts["impliedVolatility"] > 0].copy()
        puts["_dist"] = (puts["strike"] - price).abs()
        atm = puts.nsmallest(2, "_dist")
        return float(atm["impliedVolatility"].mean())
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Core per-symbol work (runs inside a thread with an external timeout)
# ---------------------------------------------------------------------------

def _fetch_symbol(symbol: str, config: dict) -> dict:
    """
    Fetches stock info + best contract for one symbol.
    All yfinance I/O happens here so a single future.cancel/timeout covers it.
    Price and option chain try Schwab first (schwab_source), falling back to
    yfinance on SchwabUnavailable. Stock stats (HV30/SMA20/earnings/sector)
    stay yfinance-only regardless — see schwab_source's module docstring.
    """
    t = yf.Ticker(symbol)

    # --- stock info ---
    fi = t.fast_info
    info = t.info or {}
    try:
        price = schwab_source.get_price(symbol)
    except schwab_source.SchwabUnavailable:
        price = (
            fi.get("lastPrice")
            or fi.get("previousClose")
            or info.get("currentPrice")
        )
        price = float(price) if price else None

    earnings_date = _parse_earnings(t)
    iv30         = _iv30_approx(t, price) if price else None
    pstats       = _price_stats(t)
    hv30         = pstats["hv30"]
    sma20        = pstats["sma20"]

    stock = {
        "symbol": symbol,
        "price": round(price, 2) if price else None,
        "marketCap": info.get("marketCap"),
        "sector": info.get("sector"),
        "iv30": round(iv30 * 100, 2) if iv30 else None,
        "hv30": round(hv30 * 100, 2) if hv30 else None,
        "sma20": round(sma20, 4) if sma20 else None,
        "sma200": round(pstats["sma200"], 2) if pstats["sma200"] else None,
        "vsSma200Pct": round((price / pstats["sma200"] - 1) * 100, 1) if (price and pstats["sma200"]) else None,
        "sma200Slope": round(pstats["sma200Slope"], 2) if pstats["sma200Slope"] is not None else None,
        "rsi14": round(pstats["rsi14"], 1) if pstats["rsi14"] is not None else None,
        "earningsDate": earnings_date.isoformat() if earnings_date else None,
        "week52High": info.get("fiftyTwoWeekHigh"),
        "week52Low": info.get("fiftyTwoWeekLow"),
    }

    # --- options chain ---
    dte_low = config["dteLow"]
    dte_high = config["dteHigh"]
    target_dte = config.get("targetDTE", (dte_low + dte_high) // 2)
    collateral_cap = config["collateralCap"]
    min_oi = config["minOpenInterest"]
    earnings_buffer = config["earningsBufferDays"]
    target_delta = config["targetDelta"]

    today = date.today()
    contracts = []

    try:
        schwab_puts = schwab_source.get_put_chain(symbol)
        data_source, schwab_error = "schwab", None
    except schwab_source.SchwabUnavailable as exc:
        schwab_puts = None
        data_source, schwab_error = "yfinance", str(exc)

    expirations = list(schwab_puts.keys()) if schwab_puts else (t.options or [])

    for exp_str in expirations:
        exp_date = _to_date(exp_str)
        if exp_date is None:
            continue
        dte = (exp_date - today).days
        if not (dte_low <= dte <= dte_high):
            continue

        # earnings window logic
        earnings_in_window = False
        if earnings_date:
            days_before_exp = (exp_date - earnings_date).days
            if 0 <= days_before_exp <= earnings_buffer:
                continue  # expiry lands within buffer after earnings — skip
            if earnings_date <= exp_date:
                earnings_in_window = True

        if schwab_puts:
            puts = schwab_puts.get(exp_str)
            if puts is None or puts.empty:
                continue
        else:
            try:
                puts = t.option_chain(exp_str).puts
            except Exception:
                continue
            if puts.empty:
                continue

        for _, row in puts.iterrows():
            strike = _safe_float(row.get("strike"))
            collateral = strike * 100

            # collateralCap is a soft flag, not a hard filter.
            # We evaluate all strikes so OTM/delta selection works correctly,
            # then mark contracts that exceed the cap so the UI can warn.
            exceeds_cap = collateral > collateral_cap

            oi = _safe_int(row.get("openInterest"))
            # OI is a soft flag — don't hard-filter here so that correct-delta
            # strikes (which may be lightly traded on high-IV names) stay in
            # the candidate pool.  The flag is surfaced to the UI and used as a
            # tiebreaker in best-contract selection.
            below_min_oi = oi < min_oi

            bid = _safe_float(row.get("bid"))
            ask = _safe_float(row.get("ask"))
            mid, stale_quote = _row_mid(row, bid, ask)
            if mid <= 0:
                continue

            _iv_raw = _safe_float(row.get("impliedVolatility"))
            iv = _iv_raw if _iv_raw > 0 else None

            delta = None
            raw_delta = row.get("delta")
            if raw_delta is not None and not (
                isinstance(raw_delta, float) and math.isnan(raw_delta)
            ):
                delta = round(float(raw_delta), 4)

            # Black-Scholes fallback when yfinance doesn't supply delta
            if delta is None and iv and price and strike and dte:
                delta = bs_put_delta(
                    S=price,
                    K=strike,
                    T=dte / 365.0,
                    r=0.045,   # approximate risk-free rate; good enough for delta
                    sigma=iv,
                )
                if delta is not None:
                    delta = round(delta, 4)

            roc = round((mid / strike) * 100, 4)
            roc_ann = round(roc * (365 / dte), 4) if dte else None

            contracts.append({
                "strike": strike,
                "staleQuote": stale_quote,
                "expiration": exp_str,
                "dte": dte,
                "bid": bid,
                "ask": ask,
                "mid": mid,
                "delta": delta,
                "collateralRequired": collateral,
                "exceedsCollateralCap": exceeds_cap,
                "lowOpenInterest": below_min_oi,
                "roc": roc,
                "rocAnnualized": roc_ann,
                "earningsInWindow": earnings_in_window,
                "openInterest": oi,
                "impliedVolatility": round(iv * 100, 2) if iv else None,
                **_liquidity(row, bid, ask, mid),
            })

    # --- pick best contract ---
    # Selection priority:
    #   1. Find the strike closest to targetDelta (or OTM proxy when delta is null)
    #   2. Among ties in delta distance, prefer the expiration closest to targetDTE
    #   3. Final tiebreak: highest ROC
    def dte_dist(c):
        return abs(c["dte"] - target_dte)

    # Sort key helpers
    # oi_pen: 0 if OI passes threshold, 1 if below — prefer liquid contracts but
    #         don't exclude them so high-IV names still find the right delta strike.
    def oi_pen(c):  return 1 if c.get("lowOpenInterest") else 0
    def dte_dist(c): return abs(c["dte"] - target_dte)

    liq_pen = _liq_pen_fn(contracts)

    best = None
    if contracts:
        with_delta = [c for c in contracts if c["delta"] is not None]
        if with_delta:
            # Stay within +/-0.08 of the target delta first, then prefer a
            # strike that will actually fill (tight market, traded today),
            # then OI, then the closest delta. A tradeable 0.17 beats a 0.20
            # with a 50% spread and no prints; a 0.35 never beats either.
            best = min(
                with_delta,
                key=lambda c: (
                    abs(abs(c["delta"]) - target_delta) > 0.08,
                    liq_pen(c),
                    oi_pen(c),
                    abs(abs(c["delta"]) - target_delta),
                    dte_dist(c),
                    -(c["roc"] or 0),
                ),
            )
        elif price:
            # No delta at all — use IV-aware strike range as proxy.
            rep_iv = iv30
            if rep_iv is None:
                ivs = [c["impliedVolatility"] / 100 for c in contracts
                       if c["impliedVolatility"]]
                rep_iv = sorted(ivs)[len(ivs) // 2] if ivs else None

            if rep_iv and rep_iv > 0:
                low_k, high_k = _delta_proxy_range(
                    price, rep_iv, target_dte, target_delta=target_delta
                )
                proxy = [c for c in contracts if low_k <= c["strike"] <= high_k]
            else:
                proxy = [c for c in contracts
                         if 0.10 <= (price - c["strike"]) / price <= 0.25]

            pool = proxy if proxy else contracts
            best = min(pool, key=lambda c: (liq_pen(c), oi_pen(c), dte_dist(c), -(c["roc"] or 0)))

    return {**stock, "contract": best, "error": False, "dataSource": data_source, "schwabError": schwab_error}


def _fetch_covered_call(
    symbol: str,
    cost_basis: float,
    shares: int,
    config: dict,
    allow_below_basis: bool = False,
) -> dict:
    """
    Fetches stock info + best covered-call contract for one position.

    ROC is premium / (cost_basis * 100) — yield on capital already deployed.
    totalReturnIfCalled includes capital gain/loss to strike + premium.
    Strikes below cost_basis excluded by default (allow_below_basis overrides).
    """
    t = yf.Ticker(symbol)

    fi = t.fast_info
    info = t.info or {}
    try:
        price = schwab_source.get_price(symbol)
    except schwab_source.SchwabUnavailable:
        price = (
            fi.get("lastPrice")
            or fi.get("previousClose")
            or info.get("currentPrice")
        )
        price = float(price) if price else None

    earnings_date = _parse_earnings(t)
    iv30 = _iv30_approx(t, price) if price else None

    stock = {
        "symbol": symbol,
        "price": round(price, 2) if price else None,
        "costBasis": cost_basis,
        "shares": shares,
        "iv30": round(iv30 * 100, 2) if iv30 else None,
        "earningsDate": earnings_date.isoformat() if earnings_date else None,
        "unrealizedPnlPct": (
            round((price - cost_basis) / cost_basis * 100, 2)
            if price and cost_basis else None
        ),
    }

    dte_low = config["dteLow"]
    dte_high = config["dteHigh"]
    target_dte = config.get("targetDTE", (dte_low + dte_high) // 2)
    min_oi = config["minOpenInterest"]
    earnings_buffer = config["earningsBufferDays"]
    target_delta = config["targetDelta"]

    today = date.today()
    contracts = []
    contract_lots = shares // 100

    try:
        schwab_calls = schwab_source.get_call_chain(symbol)
        data_source, schwab_error = "schwab", None
    except schwab_source.SchwabUnavailable as exc:
        schwab_calls = None
        data_source, schwab_error = "yfinance", str(exc)

    expirations = list(schwab_calls.keys()) if schwab_calls else (t.options or [])

    for exp_str in expirations:
        exp_date = _to_date(exp_str)
        if exp_date is None:
            continue
        dte = (exp_date - today).days
        if not (dte_low <= dte <= dte_high):
            continue

        earnings_in_window = False
        if earnings_date:
            days_before_exp = (exp_date - earnings_date).days
            if 0 <= days_before_exp <= earnings_buffer:
                continue
            if earnings_date <= exp_date:
                earnings_in_window = True

        if schwab_calls:
            calls = schwab_calls.get(exp_str)
            if calls is None or calls.empty:
                continue
        else:
            try:
                calls = t.option_chain(exp_str).calls
            except Exception:
                continue
            if calls.empty:
                continue

        for _, row in calls.iterrows():
            strike = _safe_float(row.get("strike"))

            below_basis = strike < cost_basis
            if below_basis and not allow_below_basis:
                continue

            oi = _safe_int(row.get("openInterest"))
            below_min_oi = oi < min_oi

            bid = _safe_float(row.get("bid"))
            ask = _safe_float(row.get("ask"))
            mid, stale_quote = _row_mid(row, bid, ask)
            if mid <= 0:
                continue

            _iv_raw = _safe_float(row.get("impliedVolatility"))
            iv = _iv_raw if _iv_raw > 0 else None

            delta = None
            raw_delta = row.get("delta")
            if raw_delta is not None and not (
                isinstance(raw_delta, float) and math.isnan(raw_delta)
            ):
                delta = round(float(raw_delta), 4)

            if delta is None and iv and price and strike and dte:
                delta = bs_call_delta(
                    S=price, K=strike, T=dte / 365.0, r=0.045, sigma=iv,
                )
                if delta is not None:
                    delta = round(delta, 4)

            roc = round((mid / cost_basis) * 100, 4) if cost_basis else None
            roc_ann = round(roc * (365 / dte), 4) if (roc is not None and dte) else None

            capital_gain_per_share = strike - cost_basis
            total_return_if_called = round(
                ((capital_gain_per_share + mid) / cost_basis) * 100, 4
            ) if cost_basis else None

            premium_total = round(mid * 100 * max(contract_lots, 1), 2)

            contracts.append({
                "strike": strike,
                "staleQuote": stale_quote,
                "expiration": exp_str,
                "dte": dte,
                "bid": bid,
                "ask": ask,
                "mid": mid,
                "delta": delta,
                "belowCostBasis": below_basis,
                "lowOpenInterest": below_min_oi,
                "roc": roc,
                "rocAnnualized": roc_ann,
                "totalReturnIfCalledPct": total_return_if_called,
                "premiumTotal": premium_total,
                "earningsInWindow": earnings_in_window,
                "openInterest": oi,
                "impliedVolatility": round(iv * 100, 2) if iv else None,
                **_liquidity(row, bid, ask, mid),
            })

    liq_pen = _liq_pen_fn(contracts)
    def oi_pen(c):   return 1 if c.get("lowOpenInterest") else 0
    def dte_dist(c): return abs(c["dte"] - target_dte)

    best = None
    if contracts:
        with_delta = [c for c in contracts if c["delta"] is not None]
        pool = with_delta if with_delta else contracts
        best = min(
            pool,
            # Stay near the target delta first (within +/-0.08), then prefer
            # liquid strikes inside that band: a liquid 0.18 beats an illiquid
            # 0.20, but a liquid 0.40 never beats an illiquid 0.20.
            key=lambda c: (
                abs((c["delta"] or target_delta) - target_delta) > 0.08,
                liq_pen(c),
                oi_pen(c),
                abs((c["delta"] or target_delta) - target_delta),
                dte_dist(c),
                -(c["roc"] or 0),
            ),
        )

    # Richest call that breaks even or better if assigned: strike + premium >=
    # cost basis (e.g. an $80 call at $1.15 against an $81.15 basis), so an
    # underwater position can see what "no loss if called" actually pays.
    # out-of-the-money only: an ITM call "breaks even" on paper but is just
    # selling the shares now
    def _breakeven_ok(c): return c["strike"] + c["mid"] >= cost_basis and (not price or c["strike"] >= price)
    at_basis = [c for c in contracts if _breakeven_ok(c) and not c["lowOpenInterest"] and not liq_pen(c)] \
        or [c for c in contracts if _breakeven_ok(c) and not c["lowOpenInterest"]] \
        or [c for c in contracts if _breakeven_ok(c)]
    best_at_basis = max(at_basis, key=lambda c: (c["roc"] or 0)) if at_basis else None

    return {**stock, "contract": best, "bestAtBasis": best_at_basis, "candidateCount": len(contracts), "error": False, "dataSource": data_source, "schwabError": schwab_error}


def get_covered_call(
    symbol: str,
    cost_basis: float,
    shares: int,
    config: dict,
    allow_below_basis: bool = False,
) -> dict:
    with ThreadPoolExecutor(max_workers=1) as ex:
        future = ex.submit(
            _fetch_covered_call, symbol, cost_basis, shares, config, allow_below_basis
        )
        try:
            return future.result(timeout=SYMBOL_TIMEOUT)
        except FuturesTimeout:
            return {"symbol": symbol, "price": None, "contract": None, "error": "timeout"}
        except Exception as e:
            return {"symbol": symbol, "price": None, "contract": None, "error": str(e)}


def scan_covered_calls(positions: list[dict], config: dict, max_workers: int = 4) -> list[dict]:
    """
    Covered-call board: every position with a cost basis and >=100 shares.
    Each row carries the target-delta call (any strike) and bestAtBasis.
    """
    held = [p for p in positions if p.get("costBasis") and (p.get("shares") or 0) >= 100]
    # The board has its own DTE window (default 7-35) so it can reach the
    # short expiries that close before earnings; the CSP screener's stays put.
    lo = int(config.get("ccDteLow", 7)); hi = int(config.get("ccDteHigh", 35))
    config = {**config, "dteLow": lo, "dteHigh": hi,
              "targetDTE": min(max(int(config.get("targetDTE", (lo + hi) // 2)), lo), hi)}
    out: list[dict] = [None] * len(held)  # type: ignore

    def _cfg(p):   # a position can carry its own target delta (e.g. 0.15 on a long hold)
        td = p.get("targetDelta")
        return {**config, "targetDelta": float(td)} if td else config

    with ThreadPoolExecutor(max_workers=max_workers) as ex:
        futs = {
            ex.submit(_fetch_covered_call, p["symbol"], float(p["costBasis"]), int(p["shares"]), _cfg(p), True): i
            for i, p in enumerate(held)
        }
        for f, i in futs.items():
            sym = held[i]["symbol"]
            try:
                out[i] = {**f.result(timeout=SYMBOL_TIMEOUT * 2), "targetDelta": _cfg(held[i])["targetDelta"],
                          "deltaOverride": bool(held[i].get("targetDelta"))}
            except FuturesTimeout:
                out[i] = {"symbol": sym, "contract": None, "error": "timeout"}
            except Exception as e:
                out[i] = {"symbol": sym, "contract": None, "error": str(e)}
    return out


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def get_stock_info(symbol: str) -> dict:
    """Fetch stock-level data only (no options). Used standalone if needed."""
    with ThreadPoolExecutor(max_workers=1) as ex:
        future = ex.submit(_fetch_symbol, symbol, {
            # minimal config — options chain won't return anything useful
            "dteLow": 0, "dteHigh": 0, "collateralCap": 0,
            "minOpenInterest": 999999, "earningsBufferDays": 0,
            "targetDelta": 0.20,
        })
        result = future.result(timeout=SYMBOL_TIMEOUT)
    stock_keys = ["symbol", "price", "marketCap", "sector", "iv30",
                  "earningsDate", "week52High", "week52Low"]
    return {k: result[k] for k in stock_keys}


def _fetch_heatmap(symbol: str, config: dict) -> dict:
    """
    Wide-range options fetch for the heatmap view.
    DTE 7-60, no collateral hard filter (soft flag only), all strikes with OI > 0.
    """
    t = yf.Ticker(symbol)

    fi = t.fast_info
    info = t.info or {}
    try:
        price = schwab_source.get_price(symbol)
    except schwab_source.SchwabUnavailable:
        price = fi.get("lastPrice") or fi.get("previousClose") or info.get("currentPrice")
        price = float(price) if price else None

    earnings_date = _parse_earnings(t)
    collateral_cap = config["collateralCap"]
    # relaxed OI floor for heatmap — we want to see the full surface
    min_oi = max(50, config.get("minOpenInterest", 50) // 5)
    earnings_buffer = config["earningsBufferDays"]

    today = date.today()
    contracts = []

    try:
        schwab_puts = schwab_source.get_put_chain(symbol)
        data_source, schwab_error = "schwab", None
    except schwab_source.SchwabUnavailable as exc:
        schwab_puts = None
        data_source, schwab_error = "yfinance", str(exc)

    expirations = list(schwab_puts.keys()) if schwab_puts else (t.options or [])

    for exp_str in expirations:
        exp_date = _to_date(exp_str)
        if exp_date is None:
            continue
        dte = (exp_date - today).days
        if not (7 <= dte <= 60):
            continue

        earnings_in_window = False
        if earnings_date and earnings_date <= exp_date:
            days_before_exp = (exp_date - earnings_date).days
            if 0 <= days_before_exp <= earnings_buffer:
                earnings_in_window = True  # flag but don't skip — heatmap shows all
            else:
                earnings_in_window = True

        if schwab_puts:
            puts = schwab_puts.get(exp_str)
            if puts is None or puts.empty:
                continue
        else:
            try:
                puts = t.option_chain(exp_str).puts
            except Exception:
                continue
            if puts.empty:
                continue

        for _, row in puts.iterrows():
            strike = _safe_float(row.get("strike"))
            collateral = strike * 100
            exceeds_cap = collateral > collateral_cap

            oi = _safe_int(row.get("openInterest"))
            below_min_oi = oi < min_oi  # soft flag; heatmap shows all liquidity levels

            bid = _safe_float(row.get("bid"))
            ask = _safe_float(row.get("ask"))
            mid, stale_quote = _row_mid(row, bid, ask)
            if mid <= 0:
                continue

            _iv_raw = _safe_float(row.get("impliedVolatility"))
            iv = _iv_raw if _iv_raw > 0 else None

            delta = None
            raw_delta = row.get("delta")
            if raw_delta is not None and not (
                isinstance(raw_delta, float) and math.isnan(raw_delta)
            ):
                delta = round(float(raw_delta), 4)

            # Black-Scholes fallback when yfinance doesn't supply delta
            if delta is None and iv and price and strike and dte:
                delta = bs_put_delta(
                    S=price,
                    K=strike,
                    T=dte / 365.0,
                    r=0.045,
                    sigma=iv,
                )
                if delta is not None:
                    delta = round(delta, 4)

            roc = round((mid / strike) * 100, 4) if strike else None
            roc_ann = round(roc * (365 / dte), 4) if (roc and dte) else None

            contracts.append({
                "strike": strike,
                "staleQuote": stale_quote,
                "expiration": exp_str,
                "dte": dte,
                "bid": bid,
                "ask": ask,
                "mid": mid,
                "delta": delta,
                "collateralRequired": collateral,
                "exceedsCollateralCap": exceeds_cap,
                "lowOpenInterest": below_min_oi,
                "roc": roc,
                "rocAnnualized": roc_ann,
                "earningsInWindow": earnings_in_window,
                "openInterest": oi,
                "impliedVolatility": round(iv * 100, 2) if iv else None,
            })

    return {
        "symbol": symbol,
        "price": round(price, 2) if price else None,
        "contracts": contracts,
        "dataSource": data_source,
        "schwabError": schwab_error,
    }


def _fetch_covered_call_heatmap(
    symbol: str,
    cost_basis: float,
    shares: int,
    config: dict,
    allow_below_basis: bool = False,
) -> dict:
    """
    Wide-range covered-call fetch for the heatmap view. Mirrors _fetch_heatmap
    (DTE 7-60, relaxed OI floor, soft flags not hard filters) but call-side,
    scored against cost basis the same way _fetch_covered_call is.
    """
    t = yf.Ticker(symbol)

    fi = t.fast_info
    info = t.info or {}
    try:
        price = schwab_source.get_price(symbol)
    except schwab_source.SchwabUnavailable:
        price = fi.get("lastPrice") or fi.get("previousClose") or info.get("currentPrice")
        price = float(price) if price else None

    earnings_date = _parse_earnings(t)
    min_oi = max(50, config.get("minOpenInterest", 50) // 5)
    earnings_buffer = config["earningsBufferDays"]

    today = date.today()
    contracts = []

    try:
        schwab_calls = schwab_source.get_call_chain(symbol)
        data_source, schwab_error = "schwab", None
    except schwab_source.SchwabUnavailable as exc:
        schwab_calls = None
        data_source, schwab_error = "yfinance", str(exc)

    expirations = list(schwab_calls.keys()) if schwab_calls else (t.options or [])

    for exp_str in expirations:
        exp_date = _to_date(exp_str)
        if exp_date is None:
            continue
        dte = (exp_date - today).days
        if not (7 <= dte <= 60):
            continue

        earnings_in_window = False
        if earnings_date and earnings_date <= exp_date:
            days_before_exp = (exp_date - earnings_date).days
            earnings_in_window = 0 <= days_before_exp <= earnings_buffer or True

        if schwab_calls:
            calls = schwab_calls.get(exp_str)
            if calls is None or calls.empty:
                continue
        else:
            try:
                calls = t.option_chain(exp_str).calls
            except Exception:
                continue
            if calls.empty:
                continue

        for _, row in calls.iterrows():
            strike = _safe_float(row.get("strike"))

            below_basis = strike < cost_basis
            if below_basis and not allow_below_basis:
                continue

            oi = _safe_int(row.get("openInterest"))
            below_min_oi = oi < min_oi

            bid = _safe_float(row.get("bid"))
            ask = _safe_float(row.get("ask"))
            mid, stale_quote = _row_mid(row, bid, ask)
            if mid <= 0:
                continue

            _iv_raw = _safe_float(row.get("impliedVolatility"))
            iv = _iv_raw if _iv_raw > 0 else None

            delta = None
            raw_delta = row.get("delta")
            if raw_delta is not None and not (
                isinstance(raw_delta, float) and math.isnan(raw_delta)
            ):
                delta = round(float(raw_delta), 4)

            if delta is None and iv and price and strike and dte:
                delta = bs_call_delta(S=price, K=strike, T=dte / 365.0, r=0.045, sigma=iv)
                if delta is not None:
                    delta = round(delta, 4)

            roc = round((mid / cost_basis) * 100, 4) if cost_basis else None
            roc_ann = round(roc * (365 / dte), 4) if (roc is not None and dte) else None
            capital_gain_per_share = strike - cost_basis
            total_return_if_called = round(
                ((capital_gain_per_share + mid) / cost_basis) * 100, 4
            ) if cost_basis else None

            contracts.append({
                "strike": strike,
                "staleQuote": stale_quote,
                "expiration": exp_str,
                "dte": dte,
                "bid": bid,
                "ask": ask,
                "mid": mid,
                "delta": delta,
                "belowCostBasis": below_basis,
                "lowOpenInterest": below_min_oi,
                "roc": roc,
                "rocAnnualized": roc_ann,
                "totalReturnIfCalledPct": total_return_if_called,
                "earningsInWindow": earnings_in_window,
                "openInterest": oi,
                "impliedVolatility": round(iv * 100, 2) if iv else None,
            })

    return {
        "symbol": symbol,
        "price": round(price, 2) if price else None,
        "costBasis": cost_basis,
        "contracts": contracts,
        "dataSource": data_source,
        "schwabError": schwab_error,
    }


def get_covered_call_heatmap(
    symbol: str,
    cost_basis: float,
    shares: int,
    config: dict,
    allow_below_basis: bool = False,
) -> dict:
    with ThreadPoolExecutor(max_workers=1) as ex:
        future = ex.submit(
            _fetch_covered_call_heatmap, symbol, cost_basis, shares, config, allow_below_basis
        )
        try:
            return future.result(timeout=15)
        except FuturesTimeout:
            return {"symbol": symbol, "price": None, "contracts": [], "error": "timeout"}
        except Exception as e:
            return {"symbol": symbol, "price": None, "contracts": [], "error": str(e)}


def get_heatmap(symbol: str, config: dict) -> dict:
    with ThreadPoolExecutor(max_workers=1) as ex:
        future = ex.submit(_fetch_heatmap, symbol, config)
        try:
            return future.result(timeout=15)
        except FuturesTimeout:
            return {"symbol": symbol, "price": None, "contracts": [], "error": "timeout"}
        except Exception as e:
            return {"symbol": symbol, "price": None, "contracts": [], "error": str(e)}


def scan_watchlist(watchlist: list[str], config: dict, max_workers: int = 6) -> list[dict]:
    """
    Fetch all symbols concurrently. Each symbol gets SYMBOL_TIMEOUT seconds.
    Timed-out or errored symbols come back with error: true.
    """
    results: list[dict] = [None] * len(watchlist)  # type: ignore

    with ThreadPoolExecutor(max_workers=max_workers) as ex:
        future_to_idx = {
            ex.submit(_fetch_symbol, sym, config): (i, sym)
            for i, sym in enumerate(watchlist)
        }

        for future in future_to_idx:
            i, sym = future_to_idx[future]
            try:
                results[i] = future.result(timeout=SYMBOL_TIMEOUT)
            except FuturesTimeout:
                results[i] = {"symbol": sym, "error": True, "errorMessage": "timeout"}
            except Exception as e:
                results[i] = {"symbol": sym, "error": True, "errorMessage": str(e)}

    return results


def earnings_warnings(open_positions: list[dict]) -> list[dict]:
    """
    For each open position, fetch the next earnings date and flag it when
    earnings fall within 14 days before OR 7 days after expiration.

    Returns a list of warning dicts:
      { symbol, expiration, earningsDate, diffDays, warningType }
    warningType: "before" (earnings before expiry ≤14d) | "after" (≤7d after expiry)
    """
    if not open_positions:
        return []

    def _check(pos: dict) -> Optional[dict]:
        try:
            t = yf.Ticker(pos["symbol"])
            ed = _parse_earnings(t)
            if not ed:
                return None
            exp_date = _to_date(pos["expiration"])
            if not exp_date:
                return None
            diff = (ed - exp_date).days  # negative = earnings before expiry
            if -14 <= diff < 0:
                wtype = "before"
            elif 0 <= diff <= 7:
                wtype = "after"
            else:
                return None
            return {
                "symbol":       pos["symbol"],
                "expiration":   pos["expiration"],
                "earningsDate": ed.isoformat(),
                "diffDays":     diff,
                "warningType":  wtype,
            }
        except Exception:
            return None

    results = []
    with ThreadPoolExecutor(max_workers=4) as ex:
        futures = {ex.submit(_check, p): p for p in open_positions}
        for future in futures:
            try:
                w = future.result(timeout=8)
                if w:
                    results.append(w)
            except Exception:
                pass
    return results


# ---------------------------------------------------------------------------
# IV history (for a real IV percentile)
# ---------------------------------------------------------------------------
# Neither Schwab's chain endpoint nor yfinance exposes historical IV, so we
# record one iv30 reading per symbol per day on every scan and compute the
# percentile from our own history. Until a symbol has IV_MIN_SAMPLES days of
# history the percentile is None and scores neutral — never faked.

IV_MIN_SAMPLES = 20
IV_HISTORY_DAYS = 400


def record_iv_history(results: list[dict], path) -> None:
    """Append today's iv30 for each symbol to a JSON file; keep ~13 months."""
    import json
    from pathlib import Path
    path = Path(path)
    try:
        hist = json.loads(path.read_text()) if path.exists() else {}
    except Exception:
        hist = {}
    today = date.today().isoformat()
    for r in results:
        iv = r.get("iv30")
        if r.get("error") or not iv:
            continue
        sym = hist.setdefault(r["symbol"], {})
        sym[today] = iv
        if len(sym) > IV_HISTORY_DAYS:
            for d in sorted(sym)[: len(sym) - IV_HISTORY_DAYS]:
                del sym[d]
    try:
        path.write_text(json.dumps(hist))
    except Exception:
        pass
    for r in results:
        r["ivPercentile"], r["ivHistoryDays"] = _iv_percentile(r, hist)


def _iv_percentile(r: dict, hist: dict) -> tuple[Optional[float], int]:
    series = list((hist.get(r.get("symbol")) or {}).values())
    iv = r.get("iv30")
    if not iv or len(series) < IV_MIN_SAMPLES:
        return None, len(series)
    below = sum(1 for v in series if v < iv)
    return round(100.0 * below / len(series), 1), len(series)


def _ramp(val: float, lo: float, hi: float) -> float:
    """0 at or below lo, 1 at or above hi, linear between."""
    if hi == lo:
        return 1.0 if val >= hi else 0.0
    return max(0.0, min(1.0, (val - lo) / (hi - lo)))


def score_results(results: list[dict]) -> list[dict]:
    """
    Compute wheelScore (0-100) for each result against FIXED thresholds, so a
    ticker's score doesn't move when other tickers are added or removed.

    Components (weights sum to 100)
    --------------------------------
    Premium (ROC, 30-day equivalent)  15  – 0 at <=1.0%, full at >=3.5%
    Seller's Edge (IV30 - HV30)       10  – 0 at <=0pp, full at >=15pp
    IV Percentile (own history)       10  – neutral 5 until 20 days recorded
    Earnings Safety                   20  – 8 if earnings before expiry (penalised, not hidden)
    Liquidity (open interest)         15  – log scale, 0 at <=100, full at >=5000
    Bid-Ask Quality                   10  – full at <=5% of mid, 0 at >=20%
    Trend (price vs 20-day SMA)       20  – 0 at <=-8%, full at >=+2%

    Collateral is deliberately NOT scored; it's a filter in the UI.
    Each row gets a scoreBreakdown dict so the UI can show what drove it.
    """
    for r in results:
        c = r.get("contract")
        if r.get("error") or not c:
            r["wheelScore"] = None
            r["scoreBreakdown"] = None
            continue

        price = r.get("price") or 0.0
        iv = r.get("iv30") or 0.0
        hv = r.get("hv30") or 0.0
        dte = c.get("dte") or 0

        # 1. Premium — normalise ROC to a 30-day equivalent so DTE doesn't skew it
        roc = c.get("roc") or 0.0
        roc30 = roc * 30 / dte if dte else roc
        premium = _ramp(roc30, 1.0, 3.5) * 15

        # 2. Seller's edge — only when both readings exist
        edge = _ramp(iv - hv, 0.0, 15.0) * 10 if (iv and hv) else 5.0

        # 3. IV percentile — real, from recorded history; neutral until enough
        ivp = r.get("ivPercentile")
        iv_pct = (ivp / 100.0) * 10 if ivp is not None else 5.0

        # 4. Earnings — unknown date is NOT treated as safe
        ed = r.get("earningsDate")
        if c.get("earningsInWindow"):
            earn = 8.0  # sellable into earnings, but the premium prices the gap
        elif not ed:
            earn = 10.0
        else:
            exp = _to_date(c.get("expiration"))
            gap = (date.fromisoformat(ed) - exp).days if exp else 99
            earn = 12.0 if 0 <= gap <= 14 else 20.0  # earnings soon after expiry: roll risk

        # 5. Liquidity — absolute OI on a log scale
        oi = c.get("openInterest") or 0
        liq = _ramp(math.log10(oi), 2.0, math.log10(5000)) * 15 if oi > 0 else 0.0

        # 6. Bid-ask quality
        bid, ask, mid = c.get("bid", 0), c.get("ask", 0), c.get("mid") or 0
        if mid > 0 and not c.get("staleQuote") and ask >= bid > 0:
            spread = (1.0 - _ramp((ask - bid) / mid, 0.05, 0.20)) * 10
        else:
            spread = 5.0

        # 7. Trend — don't sell puts into a falling stock
        sma20 = r.get("sma20")
        if sma20 and price:
            trend = _ramp((price - sma20) / sma20, -0.08, 0.02) * 20
        else:
            trend = 10.0

        parts = {
            "premium": premium, "edge": edge, "ivPercentile": iv_pct,
            "earnings": earn, "liquidity": liq, "spread": spread, "trend": trend,
        }
        r["scoreBreakdown"] = {k: round(v, 1) for k, v in parts.items()}
        r["wheelScore"] = round(sum(parts.values()), 1)

    return results
