"""
Share positions: what the Schwab account actually holds, laid over what's
typed into the Positions tab.

Schwab is the source of truth for any name it holds: its share count replaces
the typed one, so assignments and sales show up without editing anything. A
typed cost basis still wins over Schwab's average cost (you may track a basis
net of premiums collected); with none typed, Schwab's is used. Names Schwab
doesn't hold (Fidelity, say) keep their typed shares. If Schwab is
unreachable (token lapsed), everything falls back to the typed values.

A name held at both Schwab and another broker isn't handled: Schwab's count
wins, so keep the other lot under a different broker's tracking.
"""
from __future__ import annotations

import threading
import time

import schwab_source

CACHE_S = 60
_lock = threading.Lock()
_cache: dict = {"at": 0.0, "data": None, "error": None}


def schwab_shares() -> tuple[dict, str | None]:
    """({SYM: {shares, costBasis}}, error) with a 60s cache."""
    with _lock:
        if _cache["data"] is not None and time.time() - _cache["at"] < CACHE_S:
            return _cache["data"], _cache["error"]
    try:
        data, err = schwab_source.get_share_positions(), None
    except schwab_source.SchwabUnavailable as exc:
        data, err = {}, str(exc)
    except Exception as exc:          # a malformed payload must not break every tab
        data, err = {}, f"positions parse error: {exc}"
    with _lock:
        _cache.update(at=time.time(), data=data, error=err)
    return data, err


def effective_watchlist(cfg: dict) -> list[dict]:
    """The Positions list with Schwab's share counts applied, plus any Schwab
    holding that isn't on it yet. Each entry gets sharesSource: schwab|manual."""
    sch, _ = schwab_shares()
    out, seen = [], set()
    for w in cfg.get("watchlist", []):
        w = dict(w)
        sym = (w.get("symbol") or "").upper()
        seen.add(sym)
        p = sch.get(sym)
        if p:
            w["shares"] = p["shares"]
            w["schwabCostBasis"] = p["costBasis"]
            if not w.get("costBasis"):
                w["costBasis"] = p["costBasis"]
            w["sharesSource"] = "schwab"
        else:
            w["sharesSource"] = "manual" if (w.get("shares") or 0) > 0 else None
        out.append(w)
    for sym, p in sorted(sch.items()):
        if sym not in seen:
            out.append({"symbol": sym, "entryCondition": "Any", "notes": "",
                        "costBasis": p["costBasis"], "shares": p["shares"],
                        "schwabCostBasis": p["costBasis"], "sharesSource": "schwab"})
    return out


def with_positions(cfg: dict) -> dict:
    """cfg with its watchlist replaced by the effective one (never saved)."""
    return {**cfg, "watchlist": effective_watchlist(cfg)}


def scan_symbols(cfg: dict, default_symbols) -> list[str]:
    """What the Screener scans: the phone Watchlist, then anything held
    (shares from Schwab or typed in) that isn't on it."""
    watch = cfg.get("quickWatch")
    if watch is None:
        watch = default_symbols(cfg)
    out = []
    for s in [*watch, *[w["symbol"] for w in effective_watchlist(cfg) if (w.get("shares") or 0) > 0]]:
        s = (s or "").upper()
        if s and s not in out:
            out.append(s)
    return out
