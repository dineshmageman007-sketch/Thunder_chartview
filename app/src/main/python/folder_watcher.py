"""Auto-discovery and safe file loading for symbols, indicators, and Pine scripts."""

from __future__ import annotations

import csv
import datetime as dt
import json
from pathlib import Path
from typing import Any

TF_SECONDS = {
    "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
    "1h": 3600, "2h": 7200, "3h": 10800, "4h": 14400, "6h": 21600, "8h": 28800, "12h": 43200,
    "1d": 86400, "3d": 259200, "1w": 604800,
}


MONDAY_OFFSET = 4 * 86400  # 1970-01-05 00:00 UTC was Monday

def _tf_bucket(ts: int, tf_sec: int, target_tf: str) -> int:
    if target_tf == "1w":
        return ((ts - MONDAY_OFFSET) // 604800) * 604800 + MONDAY_OFFSET
    return (ts // tf_sec) * tf_sec

def resample_ohlcv(bars: list[dict], target_tf: str) -> list[dict]:
    tf_sec = TF_SECONDS.get(target_tf)
    if not tf_sec or not bars:
        return bars
    out: list[dict] = []
    cur_bucket = None
    for b in bars:
        bucket = _tf_bucket(int(b["time"]), tf_sec, target_tf)
        if bucket != cur_bucket:
            cur_bucket = bucket
            out.append({
                "time": bucket,
                "open": b["open"],
                "high": b["high"],
                "low": b["low"],
                "close": b["close"],
                "volume": b.get("volume", 0.0),
            })
        else:
            last = out[-1]
            last["high"] = max(last["high"], b["high"])
            last["low"] = min(last["low"], b["low"])
            last["close"] = b["close"]
            last["volume"] += b.get("volume", 0.0)
    return out


class FolderWatcher:
    def __init__(self, root_dir: Path) -> None:
        self.root_dir = root_dir.resolve()
        self.symbols_dir = self.root_dir / "symbols files"
        self.indicators_dir = self.root_dir / "indicator files"
        self.pine_dir = self.root_dir / "pine files"
        for d in (self.symbols_dir, self.indicators_dir, self.pine_dir):
            d.mkdir(parents=True, exist_ok=True)

    @staticmethod
    def _safe_resolve(base_dir: Path, filename: str) -> Path:
        candidate = (base_dir / filename).resolve()
        if base_dir.resolve() not in candidate.parents and candidate != base_dir.resolve():
            raise ValueError("Invalid path outside allowed folder")
        return candidate

    def scan_workspace(self) -> dict[str, Any]:
        return {
            "symbols": self._scan_symbols(),
            "indicators": self._scan_indicators(),
            "pines": self._scan_pines(),
        }

    def _scan_symbols(self) -> list[dict]:
        items: list[dict] = []
        for path in sorted(self.symbols_dir.iterdir()):
            if not path.is_file() or path.name.startswith(".") or path.name.endswith(".meta.json"):
                continue
            ext = path.suffix.lower()
            if ext not in (".csv", ".json"):
                continue
            meta_path = path.with_suffix(path.suffix + ".meta.json")
            meta: dict[str, Any] = {}
            if meta_path.is_file():
                try:
                    meta = json.loads(meta_path.read_text(encoding="utf-8"))
                except Exception:
                    meta = {}
            stem_parts = path.stem.split("_")
            symbol = meta.get("symbol") or (stem_parts[0] if stem_parts else path.stem)
            market = meta.get("market") or (stem_parts[1] if len(stem_parts) > 1 else "LOCAL")
            timeframe = meta.get("timeframe") or (stem_parts[2] if len(stem_parts) > 2 else "15m")
            items.append({
                "id": path.name,
                "filename": path.name,
                "symbol": symbol,
                "market": market,
                "timeframe": timeframe,
                "size_bytes": path.stat().st_size,
                "count": meta.get("count"),
                "start_ts": meta.get("start_ts"),
                "end_ts": meta.get("end_ts"),
                "modified_ts": int(path.stat().st_mtime),
            })
        return items

    def _scan_indicators(self) -> list[dict]:
        items: list[dict] = []
        for path in sorted(self.indicators_dir.iterdir()):
            if not path.is_file() or path.name.startswith(".") or path.name.endswith(".meta.json"):
                continue
            ext = path.suffix.lower()
            if ext not in (".json", ".pine"):
                continue
            title = path.stem
            category = "Custom"
            if ext == ".json":
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                    title = data.get("title", title)
                    category = data.get("category", category)
                except Exception:
                    pass
            items.append({
                "id": path.name,
                "filename": path.name,
                "title": title,
                "category": category,
                "type": ext.lstrip("."),
                "modified_ts": int(path.stat().st_mtime),
            })
        return items

    def _scan_pines(self) -> list[dict]:
        items: list[dict] = []
        for path in sorted(self.pine_dir.iterdir()):
            if not path.is_file() or path.name.startswith("."):
                continue
            if path.suffix.lower() not in (".pine", ".txt"):
                continue
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except Exception:
                text = ""
            items.append({
                "id": path.name,
                "filename": path.name,
                "title": path.stem,
                "lines": len(text.splitlines()),
                "modified_ts": int(path.stat().st_mtime),
            })
        return items

    @staticmethod
    def _parse_timestamp(raw: Any) -> int:
        if isinstance(raw, (int, float)):
            val = float(raw)
            return int(val / 1000) if val > 1e11 else int(val)
        s = str(raw).strip()
        if not s:
            raise ValueError("Empty timestamp")
        try:
            val = float(s)
            return int(val / 1000) if val > 1e11 else int(val)
        except ValueError:
            pass
        iso = s.replace("Z", "+00:00")
        parsed = dt.datetime.fromisoformat(iso)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return int(parsed.timestamp())

    _RESAMPLE_CACHE: dict[tuple[str, int, str], list[dict]] = {}

    def _fast_read_csv(self, path: Path, tail_limit: int = 0) -> list[dict]:
        file_size = path.stat().st_size
        bars: list[dict] = []
        with path.open("rb") as fb:
            header_line = fb.readline().decode("utf-8", errors="replace").strip()
            cols = [c.strip().lower() for c in header_line.split(",")]
            def _col(*names: str) -> int | None:
                for n in names:
                    if n in cols:
                        return cols.index(n)
                return None
            ti = _col("timestamp", "time", "date", "open_time")
            oi = _col("open")
            hi = _col("high")
            li = _col("low")
            ci = _col("close")
            vi = _col("volume", "vol")
            if None in (ti, oi, hi, li, ci):
                raise ValueError(f"CSV missing required OHLC timestamp columns: {path.name}")

            # Fast tail seek when we only need the last N bars and file is large (> 2 MB)
            if tail_limit > 0 and file_size > 2_000_000:
                approx_bytes = tail_limit * 75 + 8192
                if approx_bytes < file_size:
                    fb.seek(file_size - approx_bytes)
                    fb.readline()  # discard partial line

            is_simple_int = (ti == 0 and oi == 1 and hi == 2 and li == 3 and ci == 4)
            for raw in fb:
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                parts = line.split(",")
                try:
                    if is_simple_int and parts[0].isdigit():
                        ts_val = int(parts[0])
                        ts = ts_val // 1000 if ts_val > 10**11 else ts_val
                    else:
                        ts = self._parse_timestamp(parts[ti])
                    bars.append({
                        "time": ts,
                        "open": float(parts[oi]),
                        "high": float(parts[hi]),
                        "low": float(parts[li]),
                        "close": float(parts[ci]),
                        "volume": float(parts[vi]) if (vi is not None and vi < len(parts) and parts[vi]) else 0.0,
                    })
                except Exception:
                    continue
        return bars

    def load_symbol_bars(self, symbol_id: str, limit: int = 0, resample_to: str | None = None) -> dict[str, Any]:
        path = self._safe_resolve(self.symbols_dir, symbol_id)
        if not path.is_file():
            raise FileNotFoundError(f"Symbol file not found: {symbol_id}")

        stem_parts = path.stem.split("_")
        tf = stem_parts[2] if len(stem_parts) > 2 else "15m"
        need_resample = bool(resample_to and resample_to in TF_SECONDS and TF_SECONDS.get(tf, 0) < TF_SECONDS[resample_to])
        mtime = int(path.stat().st_mtime)

        if need_resample:
            cache_key = (str(path), mtime, resample_to)
            cache_dir = self.symbols_dir / ".cache"
            disk_cache = cache_dir / f"{path.name}.{resample_to}.{mtime}.v2.json"
            if cache_key in self._RESAMPLE_CACHE:
                bars = self._RESAMPLE_CACHE[cache_key]
            elif disk_cache.is_file():
                bars = json.loads(disk_cache.read_text(encoding="utf-8"))
                self._RESAMPLE_CACHE[cache_key] = bars
            else:
                raw_bars = self._load_raw_bars(path, tail_limit=0)
                bars = resample_ohlcv(raw_bars, resample_to)
                self._RESAMPLE_CACHE[cache_key] = bars
                try:
                    cache_dir.mkdir(parents=True, exist_ok=True)
                    disk_cache.write_text(json.dumps(bars, separators=(",", ":")), encoding="utf-8")
                except Exception:
                    pass
            tf = resample_to
        else:
            bars = self._load_raw_bars(path, tail_limit=limit)

        total_count = len(bars)
        full_start = bars[0]["time"] if bars else None
        full_end = bars[-1]["time"] if bars else None
        if limit > 0 and len(bars) > limit:
            bars = bars[-limit:]

        return {
            "meta": {
                "id": path.name,
                "symbol": stem_parts[0] if stem_parts else path.stem,
                "market": stem_parts[1] if len(stem_parts) > 1 else "LOCAL",
                "timeframe": tf,
                "count": len(bars),
                "total_count": total_count,
                "start_ts": bars[0]["time"] if bars else None,
                "end_ts": bars[-1]["time"] if bars else None,
                "full_start_ts": full_start,
                "full_end_ts": full_end,
            },
            "bars": bars,
        }

    def _load_raw_bars(self, path: Path, tail_limit: int = 0) -> list[dict]:
        if path.suffix.lower() == ".json":
            raw = json.loads(path.read_text(encoding="utf-8"))
            rows = raw.get("bars", raw) if isinstance(raw, dict) else raw
            bars = [
                {
                    "time": self._parse_timestamp(r.get("time", r.get("timestamp", r.get("t")))),
                    "open": float(r.get("open", r.get("o"))),
                    "high": float(r.get("high", r.get("h"))),
                    "low": float(r.get("low", r.get("l"))),
                    "close": float(r.get("close", r.get("c"))),
                    "volume": float(r.get("volume", r.get("v", 0.0))),
                }
                for r in rows
            ]
        else:
            bars = self._fast_read_csv(path, tail_limit=tail_limit)
        bars.sort(key=lambda b: b["time"])
        return bars
