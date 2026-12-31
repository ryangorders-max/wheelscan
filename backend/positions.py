"""
Share positions: what the Schwab account actually holds, laid over what's
typed into the Positions tab.

Schwab is the source of truth for any name it holds: its share count replaces
the typed one, so assignments and sales show up without editing anything. A
typed cost basis still wins over Schwab's average cost (you may track a basis
net of premiums collected); with none typed, Schwab's is used. Names Schwab
doesn't hold (Fidelity, say) keep their typed shares. If Schwab is
unreachable (token lapsed), names fall back to the typed values.

Sales: schwab_seen.json remembers which names Schwab has held. When one stops
being listed, its typed shares and basis belonged to the lot that was sold, so
they're ignored (not erased) until you type new ones. Shares that were typed
before Schwab first listed the name are another broker's and come back.

A name held at both Schwab and another broker isn't handled: Schwab's count
wins, so keep the other lot under a different broker's tracking.
"""
from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import schwab_source

CACHE_S = 60
_lock = threading.Lock()
_cache: dict = {"at": 0.0, "data": None, "error": None}


# {SYM: {"state": "held"|"other"|"sold", "soldAt": epoch, "basis": typed basis of the sold lot}}
#   held  = Schwab holds it, and any typed shares describe that same lot
#   other = Schwab holds it, but the typed shares are at another broker
#   sold  = Schwab held it and no longer does
_seen_lock = threading.Lock()
_seen_path = Path(__file__).parent / "schwab_seen.json"
# Sold at Schwab before this tracking existed, so no read will ever show the sale.
SOLD_BEFORE_TRACKING = {"DIS": "2026-12-30", "F": "2026-12-30"}
# Back at Schwab after at least this long = a new lot, so the old typed basis
# is ignored. Sooner than that is treated as a bad read that corrected itself.
NEW_LOT_AFTER_S = 12 * 3600


def init_storage(data_dir: Path) -> None:
    global _seen_path
    _seen_path = data_dir / "schwab_seen.json"


def _load_seen() -> dict | None:
    try:
        seen = json.loads(_seen_path.read_text())
        return seen if isinstance(seen, dict) else None
    except (OSError, ValueError):
        return None


def _save_seen(seen: dict) -> None:
    try:
        tmp = _seen_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(seen, indent=2))
        tmp.replace(_seen_path)
    except OSError as exc:            # a full disk must not break every tab
        print(f"schwab_seen.json not saved: {exc}")


def _track(cfg: dict, sch: dict, err: str | None) -> dict:
    """Update what Schwab has held from this read, and return it."""
    typed = {(w.get("symbol") or "").upper(): w for w in cfg.get("watchlist", [])}
    now = time.time()
    with _seen_lock:
        loaded = _load_seen()
        first = loaded is None
        seen = {k: dict(v) for k, v in (loaded or {}).items()}
        if first:
            for sym, day in SOLD_BEFORE_TRACKING.items():
                if sym in sch:
                    continue
                at = datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp()
                seen[sym] = {"state": "sold", "soldAt": at,
                             "basis": (typed.get(sym) or {}).get("costBasis")}
        # A failed or completely empty read isn't evidence that anything sold.
        if err or not sch:
            return seen
        for sym in sch:
            was = seen.get(sym)
            if was is None:
                elsewhere = not first and ((typed.get(sym) or {}).get("shares") or 0) > 0
                seen[sym] = {"state": "other" if elsewhere else "held"}
            elif was["state"] == "sold":
                new_lot = now - was.get("soldAt", 0) >= NEW_LOT_AFTER_S
                seen[sym] = {"state": "held", "basis": was.get("basis") if new_lot else None}
        for sym in [s for s in seen if s not in sch]:
            was, w = seen[sym], typed.get(sym) or {}
            if was["state"] == "sold":
                continue
            if was["state"] == "held" and (w.get("shares") or w.get("costBasis")):
                seen[sym] = {"state": "sold", "soldAt": now, "basis": w.get("costBasis")}
            else:                     # nothing typed to hide, or it's another broker's
                del seen[sym]
        if first or seen != loaded:
            _save_seen(seen)
        return seen


def _old_basis(entry: dict | None, w: dict) -> bool:
    """Is this typed basis left over from a lot that was sold?"""
    return bool(entry and entry["state"] == "held" and entry.get("basis")
                and w.get("costBasis") == entry["basis"])


def share_view(cfg: dict) -> dict:
    """For the Positions tab: live shares, names sold at Schwab, and typed
    bases left over from an earlier lot ({SYM: basis})."""
    sch, err = schwab_shares()
    seen = _track(cfg, sch, err)
    return {"positions": sch, "error": err,
            "sold": sorted(s for s, e in seen.items() if e["state"] == "sold" and s not in sch),
            "oldBasis": {w["symbol"].upper(): w["costBasis"] for w in cfg.get("watchlist", [])
                         if _old_basis(seen.get(w["symbol"].upper()), w)}}


def forget_sale(symbol: str) -> None:
    """You typed shares or a basis for a name sold at Schwab: what's typed counts again."""
    with _seen_lock:
        seen = _load_seen()
        if seen and (seen.get(symbol.upper()) or {}).get("state") == "sold":
            del seen[symbol.upper()]
            _save_seen(seen)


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
    sch, err = schwab_shares()
    tracked = _track(cfg, sch, err)
    out, seen = [], set()
    for w in cfg.get("watchlist", []):
        w = dict(w)
        sym = (w.get("symbol") or "").upper()
        seen.add(sym)
        p = sch.get(sym)
        was = tracked.get(sym)
        if was and was["state"] == "sold":
            w["shares"] = w["costBasis"] = None
        elif _old_basis(was, w):
            w["costBasis"] = None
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
