"""
Where your capital sits: shares at market value plus cash committed as
collateral to short puts, by name, sector and quality grade.

Covered calls add no capital (the shares already count). Percentages are of
capital deployed in WheelScan's positions, not of the whole account (idle
cash isn't known here). Shares come from Schwab plus the Positions tab, puts from the
roll tool's open options (Schwab + manual), sectors from the watchlist's
cache, grades from the quality cache.
"""
from __future__ import annotations

import json
from datetime import date
from pathlib import Path

import schwab_source
import watch

NAME_FLAG_PCT = 15.0     # one name above this is called out
SECTOR_FLAG_PCT = 35.0   # one sector above this is called out


def _grades(quality_path: Path) -> dict[str, str]:
    try:
        cache = json.loads(Path(quality_path).read_text())
    except Exception:
        return {}
    return {s: (v or {}).get("grade") for s, v in cache.items() if not s.startswith("_")}


def get_exposure(cfg: dict, quality_path) -> dict:
    today = date.today().isoformat()
    shares = {w["symbol"].upper(): w for w in cfg.get("watchlist", []) if (w.get("shares") or 0) > 0}
    puts = [o for o in cfg.get("openOptions", [])
            if str(o.get("putCall", "")).upper().startswith("P") and (o.get("expiration") or "") >= today]

    symbols = sorted(set(shares) | {o["symbol"].upper() for o in puts})
    try:
        quotes, source = schwab_source.get_quotes(symbols), "schwab"
    except schwab_source.SchwabUnavailable:
        quotes, source = watch._yf_quotes(symbols), "yfinance"
    sectors = watch._sectors(symbols)
    grades = _grades(quality_path)

    rows = []
    for s in symbols:
        last = (quotes.get(s) or {}).get("last")
        w = shares.get(s)
        sh_val = round(w["shares"] * last, 2) if (w and last) else (
            round(w["shares"] * float(w["costBasis"]), 2) if (w and w.get("costBasis")) else 0.0)
        coll = round(sum(float(o["strike"]) * 100 * int(o.get("qty") or 1) for o in puts if o["symbol"].upper() == s), 2)
        rows.append({
            "symbol": s, "price": last, "sharesValue": sh_val, "putCollateral": coll,
            "total": round(sh_val + coll, 2),
            "sector": (sectors.get(s) or {}).get("sector") or "Other",
            "grade": grades.get(s),
            "priced": bool(last) or not w,
        })

    total = sum(r["total"] for r in rows) or 0.0
    for r in rows:
        r["pct"] = round(r["total"] / total * 100, 1) if total else 0.0
    rows.sort(key=lambda r: -r["total"])

    def roll_up(key, label_none):
        agg: dict[str, float] = {}
        for r in rows:
            k = r[key] or label_none
            agg[k] = agg.get(k, 0.0) + r["total"]
        return sorted(({"name": k, "total": round(v, 2), "pct": round(v / total * 100, 1) if total else 0.0}
                       for k, v in agg.items()), key=lambda x: -x["total"])

    by_sector = roll_up("sector", "Other")
    by_grade = roll_up("grade", "Not graded")
    flags = [f"{r['symbol']} is {r['pct']}% of deployed capital" for r in rows if r["pct"] > NAME_FLAG_PCT]
    flags += [f"{x['name']} is {x['pct']}% of deployed capital" for x in by_sector if x["pct"] > SECTOR_FLAG_PCT]
    weak = sum(x["pct"] for x in by_grade if x["name"] in ("C", "D"))
    if weak >= 40:
        flags.append(f"{round(weak, 1)}% sits in C/D quality names")

    return {
        "total": round(total, 2),
        "sharesTotal": round(sum(r["sharesValue"] for r in rows), 2),
        "collateralTotal": round(sum(r["putCollateral"] for r in rows), 2),
        "rows": rows, "bySector": by_sector, "byGrade": by_grade, "flags": flags,
        "source": source,
    }
