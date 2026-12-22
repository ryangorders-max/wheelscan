"""
Real cash against what the open short puts could cost.

Schwab's "available funds" counts borrowing room, so it can look healthy while
cash is negative. This compares net cash with the bill if every short put were
assigned. A short put paired with a long put (same name and expiration) counts
at its worst-case spread loss, not the full strike. Schwab account only.
"""
from __future__ import annotations

from datetime import date

import schwab_source


def put_obligations(legs: list[dict], today: str | None = None) -> list[dict]:
    """[{symbol, strike, longStrike, expiration, qty, cost}], biggest first."""
    today = today or date.today().isoformat()
    puts = [dict(l) for l in legs
            if str(l.get("putCall", "")).upper().startswith("P") and l["expiration"] >= today]
    longs = sorted((l for l in puts if l["qty"] > 0), key=lambda l: -l["strike"])
    out = []
    for s in sorted((l for l in puts if l["qty"] < 0), key=lambda l: -l["strike"]):
        left = -s["qty"]
        base = {"symbol": s["symbol"], "strike": s["strike"], "expiration": s["expiration"]}
        for lg in longs:
            if left == 0:
                break
            if lg["symbol"] != s["symbol"] or lg["expiration"] != s["expiration"] or lg["qty"] <= 0:
                continue
            n = min(left, lg["qty"])
            lg["qty"] -= n
            left -= n
            width = max(0.0, s["strike"] - lg["strike"])
            out.append({**base, "longStrike": lg["strike"], "qty": n, "cost": round(width * 100 * n, 2)})
        if left:
            out.append({**base, "longStrike": None, "qty": left, "cost": round(s["strike"] * 100 * left, 2)})
    return sorted(out, key=lambda r: -r["cost"])


def get_balance_card() -> dict:
    try:
        bal = schwab_source.get_balances()
        puts = put_obligations(schwab_source.get_option_legs())
    except schwab_source.SchwabUnavailable as exc:
        return {"error": str(exc)}
    need = round(sum(p["cost"] for p in puts), 2)
    after = None if bal["netCash"] is None else round(bal["netCash"] - need, 2)
    return {**bal, "puts": puts, "putCost": need, "cashAfterAssignment": after, "error": None}
