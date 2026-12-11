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


_opt_cache: dict = {"at": 0.0, "data": None, "error": None}


def schwab_options() -> tuple[list | None, str | None]:
    """(open short options in the Schwab account, error) with a 60s cache.
    None (not []) when Schwab couldn't be read, so callers can tell "nothing
    open" from "don't know"."""
    with _lock:
        if _opt_cache["at"] and time.time() - _opt_cache["at"] < CACHE_S:
            return _opt_cache["data"], _opt_cache["error"]
    try:
        data, err = schwab_source.get_option_positions(), None
    except schwab_source.SchwabUnavailable as exc:
        data, err = None, str(exc)
    except Exception as exc:
        data, err = None, f"positions parse error: {exc}"
    with _lock:
        _opt_cache.update(at=time.time(), data=data, error=err)
    return data, err


def _okey(o: dict) -> tuple:
    return (str(o.get("symbol", "")).upper(), str(o.get("putCall", "")).upper()[:1],
            round(float(o.get("strike") or 0), 3), o.get("expiration"))


def effective_options(cfg: dict) -> list[dict]:
    """Open short options as they really are: Schwab's live list wins for
    Schwab contracts (a saved one that's gone was closed, rolled or assigned,
    so it's dropped; a live one not saved yet is added), saved entries from
    other brokers stay. Saved fields (credit so far, basis) carry over onto
    the matching live contract. If Schwab can't be read, the saved list is
    used as is. Display only: the saved list is never rewritten here."""
    saved = cfg.get("openOptions", []) or []
    live, _ = schwab_options()
    if live is None:
        return saved
    live_keys = {_okey(o) for o in live}
    by_key = {_okey(o): o for o in saved}
    out = [o for o in saved
           if str(o.get("broker", "")).lower() != "schwab" and _okey(o) not in live_keys]
    for o in live:
        out.append({**o, **by_key.get(_okey(o), {}), "broker": "Schwab"})
    return out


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
    """cfg with its watchlist and open options replaced by what the Schwab
    account actually holds (never saved)."""
    return {**cfg, "watchlist": effective_watchlist(cfg), "openOptions": effective_options(cfg)}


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
