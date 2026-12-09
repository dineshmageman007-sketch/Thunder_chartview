"""Binance Spot & USDT-M Futures symbol search and OHLCV history downloader (REST + data.binance.vision)."""

from __future__ import annotations

import csv
import datetime as dt
import io
import json
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

SPOT_BASE = "https://api.binance.com/api/v3"
USDM_BASE = "https://fapi.binance.com/fapi/v1"
VISION_BASE = "https://data.binance.vision/data"

VALID_INTERVALS = {
    "1m", "3m", "5m", "15m", "30m",
    "1h", "2h", "4h", "6h", "8h", "12h",
    "1d", "3d", "1w", "1M",
}

_EXCHANGE_CACHE: dict[str, tuple[float, list[dict]]] = {}
_CACHE_TTL_SEC = 600.0


def _default_fetch_json(url: str, timeout: float = 15.0) -> Any:
    req = Request(url, headers={"User-Agent": "ChartView/1.0"})
    with urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _default_fetch_bytes(url: str, timeout: float = 25.0) -> bytes | None:
    req = Request(url, headers={"User-Agent": "ChartView/1.0"})
    try:
        with urlopen(req, timeout=timeout) as resp:
            return resp.read()
    except HTTPError as exc:
        if exc.code in (403, 404):
            return None
        raise


def search_symbols(
    market: str = "usdm",
    query: str = "",
    limit: int = 30,
    fetcher: Callable[[str], Any] = _default_fetch_json,
) -> list[dict]:
    mkt = "usdm" if market.lower() in ("usdm", "perp", "futures") else "spot"
    now = time.time()
    cached = _EXCHANGE_CACHE.get(mkt)
    if cached and (now - cached[0]) < _CACHE_TTL_SEC:
        symbols = cached[1]
    else:
        base = USDM_BASE if mkt == "usdm" else SPOT_BASE
        info = None
        urls_to_try = [f"{base}/exchangeInfo"]
        if mkt == "spot":
            urls_to_try.append("https://data-api.binance.vision/api/v3/exchangeInfo")
        for u in urls_to_try:
            try:
                info = fetcher(u, timeout=6.0) if fetcher is _default_fetch_json else fetcher(u)
                if info and info.get("symbols"):
                    break
            except Exception:
                info = None
        if info and info.get("symbols"):
            symbols = []
            for s in info.get("symbols", []):
                if s.get("status") != "TRADING":
                    continue
                symbols.append({
                    "symbol": s["symbol"],
                    "baseAsset": s.get("baseAsset", ""),
                    "quoteAsset": s.get("quoteAsset", ""),
                    "market": "PERP" if mkt == "usdm" else "SPOT",
                    "contractType": s.get("contractType", "SPOT"),
                })
            _EXCHANGE_CACHE[mkt] = (now, symbols)
        else:
            # Offline/ISP-blocked fallback so data.binance.vision downloads still work
            defaults = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT", "ADAUSDT", "AVAXUSDT"]
            q_up = query.strip().upper()
            if q_up and len(q_up) >= 5 and q_up not in defaults:
                defaults.insert(0, q_up)
            symbols = [{
                "symbol": sym_name,
                "baseAsset": sym_name.replace("USDT", ""),
                "quoteAsset": "USDT",
                "market": "PERP" if mkt == "usdm" else "SPOT",
                "contractType": "PERPETUAL" if mkt == "usdm" else "SPOT",
            } for sym_name in defaults]

    q = query.strip().upper()
    if q:
        matched = [s for s in symbols if q in s["symbol"] or q in s["baseAsset"]]
        matched.sort(key=lambda s: (0 if s["symbol"] == q else 1 if s["symbol"].startswith(q) else 2, s["symbol"]))
    else:
        matched = symbols
    return matched[:limit]


def _parse_vision_zip(raw_bytes: bytes | None) -> list[list]:
    if not raw_bytes:
        return []
    out: list[list] = []
    with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as zf:
        for name in zf.namelist():
            if not name.endswith(".csv"):
                continue
            text = zf.read(name).decode("utf-8", errors="replace")
            for line in text.splitlines():
                parts = line.split(",")
                if len(parts) < 6:
                    continue
                # Skip header row if present
                if not parts[0].strip().isdigit():
                    continue
                ts_raw = int(parts[0])
                ts_sec = ts_raw // 1000000 if ts_raw > 10**14 else (ts_raw // 1000 if ts_raw > 10**11 else ts_raw)
                out.append([
                    ts_sec,
                    float(parts[1]),
                    float(parts[2]),
                    float(parts[3]),
                    float(parts[4]),
                    float(parts[5]),
                ])
    return out


def _download_vision_archive(
    mkt: str,
    sym: str,
    interval: str,
    bytes_fetcher: Callable[[str], bytes | None],
) -> dict[int, list]:
    prefix = "futures/um" if mkt == "usdm" else "spot"
    now = dt.datetime.now(dt.timezone.utc)
    start_year, start_month = (2019, 9) if mkt == "usdm" else (2017, 8)

    urls: list[str] = []
    y, m = start_year, start_month
    while (y, m) < (now.year, now.month):
        urls.append(f"{VISION_BASE}/{prefix}/monthly/klines/{sym}/{interval}/{sym}-{interval}-{y:04d}-{m:02d}.zip")
        m += 1
        if m > 12:
            m = 1
            y += 1

    # Daily ZIPs for current month up to yesterday
    for day in range(1, now.day):
        urls.append(f"{VISION_BASE}/{prefix}/daily/klines/{sym}/{interval}/{sym}-{interval}-{now.year:04d}-{now.month:02d}-{day:02d}.zip")

    def _safe_fetch_parse(u: str) -> list[list]:
        try:
            return _parse_vision_zip(bytes_fetcher(u))
        except Exception:
            return []

    collected: dict[int, list] = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        for rows in pool.map(_safe_fetch_parse, urls):
            for row in rows:
                collected[row[0]] = row
    return collected


def download_klines(
    market: str,
    symbol: str,
    interval: str,
    symbols_dir: Path,
    total_bars: int = 1500,
    end_ms: int | None = None,
    fetcher: Callable[[str], Any] = _default_fetch_json,
    bytes_fetcher: Callable[[str], bytes | None] = _default_fetch_bytes,
) -> dict[str, Any]:
    """
    Download OHLCV klines from Binance.
    If total_bars <= 0: uses data.binance.vision bulk monthly/daily ZIPs + REST tail for today.
    """
    if interval not in VALID_INTERVALS:
        raise ValueError(f"Unsupported interval: {interval}")
    sym = symbol.strip().upper()
    if not sym or not sym.isalnum():
        raise ValueError(f"Invalid symbol: {symbol}")

    mkt = "usdm" if market.lower() in ("usdm", "perp", "futures") else "spot"
    mkt_tag = "PERP" if mkt == "usdm" else "SPOT"
    base = USDM_BASE if mkt == "usdm" else SPOT_BASE
    chunk_limit = 1500 if mkt == "usdm" else 1000

    collected: dict[int, list] = {}
    download_all = int(total_bars) <= 0

    if download_all:
        # 1. Fast bulk download from data.binance.vision
        try:
            collected = _download_vision_archive(mkt, sym, interval, bytes_fetcher)
        except Exception:
            collected = {}

        # 2. Top up latest bars via REST API (today's candles or fallback if archive unreachable)
        cursor_end = end_ms
        max_rest_batches = 3 if collected else 250
        for _ in range(max_rest_batches):
            params: dict[str, Any] = {"symbol": sym, "interval": interval, "limit": chunk_limit}
            if cursor_end is not None:
                params["endTime"] = int(cursor_end)
            rows = fetcher(f"{base}/klines?{urlencode(params)}")
            if not rows:
                break
            for r in rows:
                ts_sec = int(r[0]) // 1000
                collected[ts_sec] = [
                    ts_sec, float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5]),
                ]
            oldest_ms = int(rows[0][0])
            if cursor_end is not None and oldest_ms >= cursor_end:
                break
            cursor_end = oldest_ms - 1
            if len(rows) < chunk_limit:
                break
    else:
        cursor_end = end_ms
        remaining = max(1, int(total_bars))
        while remaining > 0:
            batch_size = min(remaining, chunk_limit)
            params = {"symbol": sym, "interval": interval, "limit": batch_size}
            if cursor_end is not None:
                params["endTime"] = int(cursor_end)
            rows = fetcher(f"{base}/klines?{urlencode(params)}")
            if not rows:
                break
            for r in rows:
                ts_sec = int(r[0]) // 1000
                collected[ts_sec] = [
                    ts_sec, float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5]),
                ]
            oldest_ms = int(rows[0][0])
            if cursor_end is not None and oldest_ms >= cursor_end:
                break
            cursor_end = oldest_ms - 1
            remaining -= len(rows)
            if len(rows) < batch_size:
                break

    if not collected:
        raise ValueError(f"No kline data returned from Binance for {sym} ({interval})")

    symbols_dir.mkdir(parents=True, exist_ok=True)
    file_id = f"{sym}_{mkt_tag}_{interval}.csv"
    csv_path = symbols_dir / file_id

    if csv_path.is_file():
        from folder_watcher import FolderWatcher
        with csv_path.open("r", encoding="utf-8", newline="") as f:
            reader = csv.DictReader(f)
            fmap = {k.lower().strip(): k for k in (reader.fieldnames or [])}
            tk = fmap.get("timestamp") or fmap.get("time") or fmap.get("date") or fmap.get("open_time")
            ok = fmap.get("open")
            hk = fmap.get("high")
            lk = fmap.get("low")
            ck = fmap.get("close")
            vk = fmap.get("volume") or fmap.get("vol")
            if tk and ok and hk and lk and ck:
                for row in reader:
                    try:
                        t = FolderWatcher._parse_timestamp(row[tk])
                        if t not in collected:
                            collected[t] = [
                                t, float(row[ok]), float(row[hk]),
                                float(row[lk]), float(row[ck]),
                                float(row[vk]) if vk and row.get(vk) else 0.0,
                            ]
                    except Exception:
                        continue

    sorted_rows = [collected[k] for k in sorted(collected.keys())]
    with csv_path.open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["timestamp", "open", "high", "low", "close", "volume"])
        w.writerows(sorted_rows)

    meta = {
        "symbol": sym,
        "market": mkt_tag,
        "timeframe": interval,
        "source": "Binance + Vision",
        "count": len(sorted_rows),
        "start_ts": sorted_rows[0][0],
        "end_ts": sorted_rows[-1][0],
        "updated_ts": int(time.time()),
    }
    meta_path = csv_path.with_suffix(csv_path.suffix + ".meta.json")
    meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")

    return {"file_id": file_id, "meta": meta}


def fetch_derivatives_series(
    symbol: str,
    metric: str = "funding",
    period: str = "15m",
    limit: int = 500,
    fetcher: Callable[[str], Any] = _default_fetch_json,
) -> dict[str, Any]:
    sym = symbol.strip().upper()
    if not sym or not sym.isalnum():
        raise ValueError(f"Invalid symbol: {symbol}")
    valid_periods = {"5m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d"}
    p = period if period in valid_periods else "15m"
    lim = max(10, min(int(limit), 500))

    m = metric.lower()
    if m == "funding":
        url = f"{USDM_BASE}/fundingRate?{urlencode({'symbol': sym, 'limit': lim})}"
        rows = fetcher(url)
        points = [{"time": int(r["fundingTime"]) // 1000, "value": float(r["fundingRate"]) * 100.0} for r in rows]
        title, short, color, style, hline_val = "Binance Funding Rate (%)", "Funding %", "#f5b041", "plot.style_histogram", 0.0
    elif m == "oi":
        url = f"https://fapi.binance.com/futures/data/openInterestHist?{urlencode({'symbol': sym, 'period': p, 'limit': lim})}"
        rows = fetcher(url)
        points = [{"time": int(r["timestamp"]) // 1000, "value": float(r["sumOpenInterestValue"])} for r in rows]
        title, short, color, style, hline_val = "Binance Open Interest (USDT)", "OI", "#2962ff", "plot.style_line", None
    elif m == "ls_ratio":
        url = f"https://fapi.binance.com/futures/data/globalLongShortAccountRatio?{urlencode({'symbol': sym, 'period': p, 'limit': lim})}"
        rows = fetcher(url)
        points = [{"time": int(r["timestamp"]) // 1000, "value": float(r["longShortRatio"])} for r in rows]
        title, short, color, style, hline_val = "Binance Long/Short Ratio", "L/S Ratio", "#00bcd4", "plot.style_line", 1.0
    else:
        raise ValueError(f"Unsupported derivatives metric: {metric}")

    points.sort(key=lambda x: x["time"])
    return {
        "title": title,
        "shorttitle": short,
        "color": color,
        "style": style,
        "hline": hline_val,
        "points": points,
    }


def catchup_binance_tail(
    symbols_dir: Path,
    symbol_id: str,
    fetcher: Callable[[str], Any] = _default_fetch_json,
) -> dict[str, Any]:
    """Fetch only missing tail candles from Binance REST starting at the last candle
    (inclusive, so an unclosed last candle is cleanly redone) and append in-place."""
    from folder_watcher import FolderWatcher, TF_SECONDS

    csv_path = (symbols_dir / symbol_id).resolve()
    if symbols_dir.resolve() not in csv_path.parents or not csv_path.is_file():
        raise FileNotFoundError(f"Symbol file not found: {symbol_id}")

    parts = csv_path.stem.split("_")
    sym = parts[0].upper()
    mkt_tag = parts[1].upper() if len(parts) > 1 else "PERP"
    interval = parts[2] if len(parts) > 2 else "15m"
    if mkt_tag not in ("PERP", "SPOT") or interval not in VALID_INTERVALS:
        return {"updated": False, "added": 0, "reason": "unsupported_market_or_interval"}

    base = USDM_BASE if mkt_tag == "PERP" else SPOT_BASE
    tf_sec = TF_SECONDS.get(interval, 60)

    # Read header + last non-empty line without loading the whole file
    fsize = csv_path.stat().st_size
    with csv_path.open("rb") as fb:
        hdr_line = fb.readline().decode("utf-8", errors="replace").strip()
        cols = [c.strip().lower() for c in hdr_line.split(",")]
        ti = next((cols.index(n) for n in ("timestamp", "time", "date", "open_time") if n in cols), 0)
        seek_pos = max(0, fsize - 4096)
        fb.seek(seek_pos)
        chunk = fb.read().decode("utf-8", errors="replace")

    lines = [ln for ln in chunk.splitlines() if ln.strip()]
    if len(lines) < 1 or (seek_pos == 0 and len(lines) < 2):
        return {"updated": False, "added": 0, "reason": "empty_csv"}

    last_line = lines[-1]
    last_parts = last_line.split(",")
    raw_ts_str = last_parts[ti].strip()
    is_ms = raw_ts_str.isdigit() and int(raw_ts_str) > 10**11
    last_ts = FolderWatcher._parse_timestamp(raw_ts_str)

    now_sec = int(time.time())
    if now_sec < last_ts:
        return {"updated": False, "added": 0, "last_ts": last_ts}

    # Fetch starting AT last_ts (inclusive) so the unclosed last candle is redone
    fetched: dict[int, list[Any]] = {}
    start_ms = last_ts * 1000
    for _ in range(30):  # up to 30,000 candles catch-up
        params = {"symbol": sym, "interval": interval, "startTime": start_ms, "limit": 1000}
        rows = fetcher(f"{base}/klines?{urlencode(params)}")
        if not rows:
            break
        for r in rows:
            ts_sec = int(r[0]) // 1000
            fetched[ts_sec] = [ts_sec, float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5])]
        last_fetched_ms = int(rows[-1][0])
        if len(rows) < 1000 or last_fetched_ms <= start_ms:
            break
        start_ms = last_fetched_ms + tf_sec * 1000

    if not fetched:
        return {"updated": False, "added": 0, "last_ts": last_ts}

    # Truncate trailing last_line if we re-fetched last_ts, then append sorted rows >= last_ts
    new_keys = sorted(k for k in fetched.keys() if k >= last_ts)
    if not new_keys:
        return {"updated": False, "added": 0, "last_ts": last_ts}

    if last_ts in fetched:
        # Remove the final line (unclosed candle) from the end of csv_path
        with csv_path.open("rb+") as fb:
            pos = max(0, fsize - 4096)
            fb.seek(pos)
            tail_bytes = fb.read()
            stripped = tail_bytes.rstrip(b"\r\n")
            last_nl = stripped.rfind(b"\n")
            if last_nl >= 0:
                fb.truncate(pos + last_nl + 1)
            elif pos == 0:
                pass  # keep header if single line

    with csv_path.open("a", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        for k in new_keys:
            row = fetched[k]
            ts_out = row[0] * 1000 if is_ms else row[0]
            w.writerow([ts_out, row[1], row[2], row[3], row[4], row[5]])

    # Invalidate disk .cache for this symbol so next resample picks up new bars
    cache_dir = symbols_dir / ".cache"
    if cache_dir.is_dir():
        for cf in cache_dir.glob(f"{csv_path.name}.*"):
            try:
                cf.unlink()
            except Exception:
                pass

    return {
        "updated": True,
        "added": len(new_keys),
        "last_ts": new_keys[-1],
        "redone_ts": last_ts if last_ts in fetched else None,
    }
