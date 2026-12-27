"""
Congress trades, from Bargo only (free key, BARGO_API_KEY). No Alpha Vantage:
its 25 free calls a day stay with the earnings calendar and quality grades.

One feed, two views:
  Whole market  every House and Senate trade made in the last WINDOW_DAYS
  My names      the same trades, filtered to names you watch or hold

The feed is paged through in the background, at most BARGO_ROWS_DAY rows a
day (the free key's allowance), so the very first fill can take a few days.
Requests never wait on it: they read the cache on the Railway volume. Bargo's
terms ask for a visible credit, which the tab shows.

Labels are arithmetic, not opinion:
  late      filed more than 45 days after the trade
  large     disclosed range starts above $50,000
  activity  a name traded ACTIVITY_MIN+ times in ACTIVITY_DAYS (by trade date)
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import httpx

DATA_DIR = Path(os.environ.get("RAILWAY_VOLUME_MOUNT_PATH", Path(__file__).parent))
MARKET_PATH = DATA_DIR / "congress_market.json"

BARGO_KEY = os.environ.get("BARGO_API_KEY", "")
BARGO_URL = "https://www.bargo.ai/free-apis/congress/v1/trades"
BARGO_PAGE = 250           # most a free key may ask for at once
BARGO_ROWS_DAY = 1000      # free-key daily row allowance (resets 00:00 UTC)

WINDOW_DAYS = 90           # trades kept, by trade date
STALE_HOURS = 20           # start a fresh sweep after this
SPACING_S = 1.5
PAUSE_S = 3600             # after an error or a used-up allowance
LATE_DAYS = 45
LARGE_MIN = 50_000
ACTIVITY_DAYS = 60
ACTIVITY_MIN = 2
ACTIVITY_TOP = 25          # whole-market list length

_lock = threading.Lock()
_running = False


def _save(data: dict) -> None:
    try:
        tmp = MARKET_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(data))
        tmp.replace(MARKET_PATH)
    except Exception:
        pass


def _load() -> dict:
    try:
        d = json.loads(MARKET_PATH.read_text())
    except Exception:
        d = {}
    d.setdefault("trades", [])
    d.setdefault("meta", {})
    return d


def _day(v) -> date | None:
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def _amount(v) -> float | None:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _name(n) -> str:
    n = n or "Unknown"
    n = re.sub(r"\b(Hon|Mrs|Mr|Ms|Dr)\b\.?\s*", "", n)
    return re.sub(r"\s+", " ", n).strip()


def parse(payload: dict) -> list[dict]:
    out = []
    for t in payload.get("trades") or []:
        traded, filed = _day(t.get("transaction_date")), _day(t.get("disclosure_date"))
        sym = str(t.get("ticker") or "").upper().strip()
        if not traded or not filed or not sym:
            continue
        out.append({
            "symbol": sym, "member": _name(t.get("member")),
            "chamber": str(t.get("chamber") or "").title(),
            "party": t.get("party"), "state": (t.get("state") or "")[:2] or None,
            "side": {"purchase": "BUY", "sale": "SELL"}.get(str(t.get("type")).lower(), "OTHER"),
            "traded": traded.isoformat(), "filed": filed.isoformat(),
            "min": _amount(t.get("amount_low")), "max": _amount(t.get("amount_high")),
            "owner": t.get("owner"), "asset": t.get("asset"),
        })
    return out


def _key(t: dict) -> tuple:
    return tuple(t.get(k) for k in ("symbol", "member", "side", "traded", "filed", "min", "max", "asset"))


def _is_stale(stamp: str | None) -> bool:
    try:
        return datetime.fromisoformat(stamp) < datetime.now() - timedelta(hours=STALE_HOURS)
    except Exception:
        return True


def _utc_day() -> str:
    return datetime.now(timezone.utc).date().isoformat()


def _due(meta: dict) -> bool:
    if meta.get("pausedUntil", 0) > time.time():
        return False
    if meta.get("day") == _utc_day() and meta.get("rows", 0) + BARGO_PAGE > BARGO_ROWS_DAY:
        return False
    if meta.get("page"):                    # part-way through a sweep
        return True
    return _is_stale(meta.get("completed"))


def _refresh() -> None:
    """Continue (or start) a sweep. The feed is sorted by trade date, so late
    filings land mid-list and only a full sweep catches them. Identical lines
    in a filing are kept once."""
    global _running
    try:
        d = _load()
        meta = d["meta"]
        while _due(meta):
            if meta.get("day") != _utc_day():
                meta.update(day=_utc_day(), rows=0)
            page = meta.get("page", 0)
            if not page:
                meta["from"] = (date.today() - timedelta(days=WINDOW_DAYS)).isoformat()
            try:
                r = httpx.get(BARGO_URL, headers={"X-Api-Key": BARGO_KEY}, timeout=45,
                              params={"limit": BARGO_PAGE, "page": page, "from": meta["from"]})
                r.raise_for_status()
                payload = r.json()
                raw = payload["trades"]
            except Exception as exc:
                code = getattr(getattr(exc, "response", None), "status_code", None)
                meta["error"] = {401: "Bargo rejected the key", 403: "Bargo rejected the key",
                                 429: "Bargo's daily limit is used up"}.get(
                                     code, f"Bargo didn't answer ({code or type(exc).__name__})")
                meta["pausedUntil"] = time.time() + PAUSE_S
                break
            meta.pop("error", None)
            meta["rows"] = meta.get("rows", 0) + len(raw)
            merged = {_key(t): t for t in [*d["trades"], *parse(payload)]}
            floor = (date.today() - timedelta(days=WINDOW_DAYS)).isoformat()
            d["trades"] = [t for t in merged.values() if t["traded"] >= floor]
            if len(raw) < (payload.get("limit") or BARGO_PAGE):
                meta.update(page=0, completed=datetime.now().isoformat())
            else:
                meta["page"] = page + 1
            _save(d)
            time.sleep(SPACING_S)
        _save(d)
    finally:
        with _lock:
            _running = False


def kick() -> bool:
    """Start a background sweep if one is due and the daily allowance remains."""
    global _running
    if not BARGO_KEY or not _due(_load()["meta"]):
        return False
    with _lock:
        if not _running:
            _running = True
            threading.Thread(target=_refresh, daemon=True).start()
    return True


# ─── views ───────────────────────────────────────────────────────────────────

def _decorate(t: dict, held: set[str]) -> dict:
    lag = (date.fromisoformat(t["filed"]) - date.fromisoformat(t["traded"])).days
    return {**t, "held": t["symbol"] in held, "lagDays": lag,
            "late": lag > LATE_DAYS, "large": (t["min"] or 0) > LARGE_MIN}


def activity(trades: list[dict], today: date) -> list[dict]:
    """Names traded ACTIVITY_MIN+ times in the window. Ranked by how many
    different members, then trade count: one busy account isn't a crowd."""
    since = (today - timedelta(days=ACTIVITY_DAYS)).isoformat()
    by: dict[str, list] = {}
    for t in trades:
        if t["traded"] >= since and t["side"] in ("BUY", "SELL"):
            by.setdefault(t["symbol"], []).append(t)
    out = []
    for sym, ts in by.items():
        if len(ts) < ACTIVITY_MIN:
            continue
        who: dict[str, dict] = {}
        for t in ts:
            who.setdefault(t["member"], {"BUY": 0, "SELL": 0})[t["side"]] += 1
        out.append({
            "symbol": sym, "held": ts[0]["held"], "trades": len(ts),
            "buys": sum(t["side"] == "BUY" for t in ts), "sells": sum(t["side"] == "SELL" for t in ts),
            "members": [{"name": m, "buys": n["BUY"], "sells": n["SELL"]}
                        for m, n in sorted(who.items(), key=lambda x: (-sum(x[1].values()), x[0]))],
        })
    return sorted(out, key=lambda a: (-len(a["members"]), -a["trades"], a["symbol"]))


def _newest(trades: list[dict]) -> list[dict]:
    return sorted(trades, key=lambda t: (t["filed"], t["traded"], t["symbol"]), reverse=True)


def _status(d: dict) -> dict:
    meta = d["meta"]
    return {"configured": bool(BARGO_KEY), "days": WINDOW_DAYS, "activityDays": ACTIVITY_DAYS,
            "complete": bool(meta.get("completed")), "asOf": (meta.get("completed") or "")[:10] or None,
            "error": meta.get("error"), "refreshing": _running}


def view_market(held: set[str], today: date | None = None) -> dict:
    """Every $50K+ trade, plus all trades in the most active names."""
    today = today or date.today()
    d = _load()
    rows = [_decorate(t, held) for t in d["trades"]]
    act = activity(rows, today)[:ACTIVITY_TOP]
    top = {a["symbol"] for a in act}
    return {**_status(d), "activity": act, "loaded": len(rows),
            "trades": _newest([t for t in rows if t["large"] or t["symbol"] in top])}


def view_mine(symbols: list[str], held: set[str], today: date | None = None) -> dict:
    """The same feed, filtered to names you watch or hold."""
    today = today or date.today()
    d = _load()
    want = {s.upper() for s in symbols} | held
    rows = [_decorate(t, held) for t in d["trades"] if t["symbol"] in want]
    return {**_status(d), "activity": activity(rows, today), "loaded": len(d["trades"]),
            "symbolsTotal": len(want), "symbolsWithTrades": len({t["symbol"] for t in rows}),
            "trades": _newest(rows)}
