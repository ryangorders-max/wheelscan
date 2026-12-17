"""
Latest headlines for a ticker, for the watchlist card. Yahoo via yfinance
(Schwab's API has no news; Alpha Vantage's 25 calls/day belong to the
morning brief). Cached 30 minutes per ticker so tapping around stays fast.

yfinance has returned two shapes over time: the old flat one
({title, publisher, link, providerPublishTime}) and the newer nested one
({content: {title, pubDate, provider.displayName, canonicalUrl.url}}).
Both are read.
"""
from __future__ import annotations

import time
from datetime import datetime, timezone

import yfinance as yf

CACHE_S = 30 * 60
_cache: dict[str, tuple[float, dict]] = {}


def _parse(item: dict) -> dict | None:
    c = item.get("content") if isinstance(item.get("content"), dict) else None
    if c:
        title = c.get("title")
        url = ((c.get("clickThroughUrl") or {}).get("url")
               or (c.get("canonicalUrl") or {}).get("url"))
        source = (c.get("provider") or {}).get("displayName")
        ts = None
        if c.get("pubDate"):
            try:
                ts = datetime.fromisoformat(c["pubDate"].replace("Z", "+00:00")).timestamp()
            except ValueError:
                ts = None
    else:
        title, url, source = item.get("title"), item.get("link"), item.get("publisher")
        ts = item.get("providerPublishTime")
    if not title or not url:
        return None
    return {"title": title.strip(), "url": url, "source": source or "",
            "published": datetime.fromtimestamp(ts, tz=timezone.utc).isoformat() if ts else None}


def get_news(symbol: str, limit: int = 5) -> dict:
    sym = symbol.upper()
    hit = _cache.get(sym)
    if hit and time.time() - hit[0] < CACHE_S:
        return hit[1]
    try:
        raw = yf.Ticker(sym).news or []
        items = [x for x in (_parse(i) for i in raw if isinstance(i, dict)) if x]
        items.sort(key=lambda x: x["published"] or "", reverse=True)
        out = {"symbol": sym, "items": items[:limit], "error": None}
    except Exception as exc:
        out = {"symbol": sym, "items": [], "error": str(exc)}
    if not out["error"]:
        _cache[sym] = (time.time(), out)
    return out
