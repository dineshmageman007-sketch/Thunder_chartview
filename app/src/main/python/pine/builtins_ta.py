"""Built-in Pine Script ta.*, math.*, color.*, and na/nz/fixnan functions."""

from __future__ import annotations

import math
from typing import Any


def is_na(v: Any) -> bool:
    return v is None or (isinstance(v, float) and math.isnan(v))


def nz(v: Any, replacement: Any = 0.0) -> Any:
    return replacement if is_na(v) else v


NAMED_COLORS = {
    "red": "#f23645",
    "green": "#089981",
    "blue": "#2962ff",
    "orange": "#ff9800",
    "purple": "#9c27b0",
    "yellow": "#ffeb3b",
    "white": "#ffffff",
    "black": "#000000",
    "gray": "#787b86",
    "silver": "#b2b5be",
    "aqua": "#00bcd4",
    "teal": "#00897b",
    "lime": "#00e676",
    "fuchsia": "#e040fb",
    "maroon": "#880e4f",
    "navy": "#1a237e",
    "olive": "#808000",
}


def color_new(color_val: str | None, transp: float = 0) -> str | None:
    if is_na(color_val) or not color_val:
        return None
    c = str(color_val).strip()
    if c.startswith("#") and len(c) in (7, 9):
        base = c[:7]
    else:
        base = "#2962ff"
    alpha = max(0.0, min(1.0, 1.0 - float(transp) / 100.0))
    r = int(base[1:3], 16)
    g = int(base[3:5], 16)
    b = int(base[5:7], 16)
    return f"rgba({r},{g},{b},{alpha:.3f})"


def color_rgb(r: float, g: float, b: float, transp: float = 0) -> str:
    alpha = max(0.0, min(1.0, 1.0 - float(transp) / 100.0))
    return f"rgba({int(r)},{int(g)},{int(b)},{alpha:.3f})"


class SeriesBuffer:
    """Bar-indexed series storing history per bar."""

    def __init__(self) -> None:
        self.values: list[Any] = []

    def push(self, v: Any) -> None:
        self.values.append(v)

    def get(self, bar_idx: int, offset: int = 0) -> Any:
        idx = bar_idx - int(offset)
        if idx < 0 or idx >= len(self.values):
            return None
        return self.values[idx]


class StatefulTA:
    """Maintains per-call-site state across bars for ta.* indicators."""

    def __init__(self) -> None:
        self.state: dict[str, dict[str, Any]] = {}

    def _slot(self, key: str) -> dict[str, Any]:
        if key not in self.state:
            self.state[key] = {}
        return self.state[key]

    def sma(self, key: str, val: Any, length: int) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) < n:
            return None
        window = buf[-n:]
        if any(x is None for x in window):
            return None
        return sum(window) / n

    def ema(self, key: str, val: Any, length: int) -> float | None:
        s = self._slot(key)
        n = max(1, int(length))
        alpha = 2.0 / (n + 1.0)
        if is_na(val):
            return s.get("prev")
        v = float(val)
        prev = s.get("prev")
        if prev is None:
            buf = s.setdefault("seed", [])
            buf.append(v)
            if len(buf) < n:
                return None
            res = sum(buf) / n
        else:
            res = alpha * v + (1.0 - alpha) * prev
        s["prev"] = res
        return res

    def rma(self, key: str, val: Any, length: int) -> float | None:
        s = self._slot(key)
        n = max(1, int(length))
        alpha = 1.0 / n
        if is_na(val):
            return s.get("prev")
        v = float(val)
        prev = s.get("prev")
        if prev is None:
            buf = s.setdefault("seed", [])
            buf.append(v)
            if len(buf) < n:
                return None
            res = sum(buf) / n
        else:
            res = alpha * v + (1.0 - alpha) * prev
        s["prev"] = res
        return res

    def wma(self, key: str, val: Any, length: int) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) < n:
            return None
        window = buf[-n:]
        if any(x is None for x in window):
            return None
        denom = n * (n + 1) / 2.0
        return sum((i + 1) * x for i, x in enumerate(window)) / denom

    def hma(self, key: str, val: Any, length: int) -> float | None:
        n = max(1, int(length))
        half = max(1, n // 2)
        sqrt_n = max(1, int(round(math.sqrt(n))))
        w1 = self.wma(f"{key}_w1", val, half)
        w2 = self.wma(f"{key}_w2", val, n)
        diff = None if (w1 is None or w2 is None) else (2.0 * w1 - w2)
        return self.wma(f"{key}_w3", diff, sqrt_n)

    def vwma(self, key: str, val: Any, vol: Any, length: int) -> float | None:
        s = self._slot(key)
        pv = s.setdefault("pv", [])
        vv = s.setdefault("vv", [])
        if is_na(val) or is_na(vol):
            pv.append(None)
            vv.append(None)
        else:
            pv.append(float(val) * float(vol))
            vv.append(float(vol))
        n = max(1, int(length))
        if len(pv) < n:
            return None
        wpv = pv[-n:]
        wvv = vv[-n:]
        if any(x is None for x in wpv) or sum(wvv) == 0:
            return None
        return sum(wpv) / sum(wvv)

    def stdev(self, key: str, val: Any, length: int) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) < n:
            return None
        window = buf[-n:]
        if any(x is None for x in window):
            return None
        mean = sum(window) / n
        return math.sqrt(sum((x - mean) ** 2 for x in window) / n)

    def highest(self, key: str, val: Any, length: int) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) < n:
            return None
        w = [x for x in buf[-n:] if x is not None]
        return max(w) if len(w) == n else None

    def lowest(self, key: str, val: Any, length: int) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) < n:
            return None
        w = [x for x in buf[-n:] if x is not None]
        return min(w) if len(w) == n else None

    def change(self, key: str, val: Any, length: int = 1) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) <= n or buf[-1] is None or buf[-1 - n] is None:
            return None
        return buf[-1] - buf[-1 - n]

    def tr(self, key: str, high: float, low: float, prev_close: float | None) -> float:
        if prev_close is None:
            return float(high) - float(low)
        return max(float(high) - float(low), abs(float(high) - prev_close), abs(float(low) - prev_close))

    def atr(self, key: str, high: float, low: float, prev_close: float | None, length: int) -> float | None:
        tr_val = self.tr(f"{key}_tr", high, low, prev_close)
        return self.rma(f"{key}_rma", tr_val, length)

    def rsi(self, key: str, val: Any, length: int) -> float | None:
        chg = self.change(f"{key}_chg", val, 1)
        up = max(chg, 0.0) if chg is not None else None
        dn = max(-chg, 0.0) if chg is not None else None
        au = self.rma(f"{key}_au", up, length)
        ad = self.rma(f"{key}_ad", dn, length)
        if au is None or ad is None:
            return None
        if ad == 0:
            return 100.0
        rs = au / ad
        return 100.0 - (100.0 / (1.0 + rs))

    def macd(self, key: str, val: Any, fast: int, slow: int, sig: int) -> tuple[float | None, float | None, float | None]:
        ef = self.ema(f"{key}_fast", val, fast)
        es = self.ema(f"{key}_slow", val, slow)
        line = None if (ef is None or es is None) else (ef - es)
        signal = self.ema(f"{key}_sig", line, sig)
        hist = None if (line is None or signal is None) else (line - signal)
        return line, signal, hist

    def bb(self, key: str, val: Any, length: int, mult: float) -> tuple[float | None, float | None, float | None]:
        basis = self.sma(f"{key}_sma", val, length)
        dev = self.stdev(f"{key}_std", val, length)
        if basis is None or dev is None:
            return None, None, None
        return basis, basis + mult * dev, basis - mult * dev

    def supertrend(self, key: str, factor: float, atr_len: int, high: float, low: float, close: float, prev_close: float | None) -> tuple[float | None, int]:
        s = self._slot(key)
        atr_val = self.atr(f"{key}_atr", high, low, prev_close, atr_len)
        if atr_val is None:
            return None, 1
        hl2 = (high + low) / 2.0
        upper = hl2 + factor * atr_val
        lower = hl2 - factor * atr_val
        prev_upper = s.get("upper", upper)
        prev_lower = s.get("lower", lower)
        prev_dir = s.get("dir", -1)  # TradingView: -1 = uptrend, 1 = downtrend
        pc = close if prev_close is None else prev_close

        lower = lower if (lower > prev_lower or pc < prev_lower) else prev_lower
        upper = upper if (upper < prev_upper or pc > prev_upper) else prev_upper

        if prev_dir == 1 and close > upper:
            direction = -1
        elif prev_dir == -1 and close < lower:
            direction = 1
        else:
            direction = prev_dir

        s["upper"] = upper
        s["lower"] = lower
        s["dir"] = direction
        st = lower if direction == -1 else upper
        return st, direction

    def stoch(self, key: str, close: float, high: float, low: float, length: int) -> float | None:
        hh = self.highest(f"{key}_hh", high, length)
        ll = self.lowest(f"{key}_ll", low, length)
        if hh is None or ll is None or hh == ll:
            return None
        return 100.0 * (close - ll) / (hh - ll)

    def crossover(self, key: str, a: Any, b: Any) -> bool:
        s = self._slot(key)
        pa, pb = s.get("pa"), s.get("pb")
        s["pa"], s["pb"] = a, b
        if any(is_na(x) for x in (pa, pb, a, b)):
            return False
        return pa <= pb and a > b

    def crossunder(self, key: str, a: Any, b: Any) -> bool:
        s = self._slot(key)
        pa, pb = s.get("pa"), s.get("pb")
        s["pa"], s["pb"] = a, b
        if any(is_na(x) for x in (pa, pb, a, b)):
            return False
        return pa >= pb and a < b

    def cross(self, key: str, a: Any, b: Any) -> bool:
        s = self._slot(key)
        pa, pb = s.get("pa"), s.get("pb")
        s["pa"], s["pb"] = a, b
        if any(is_na(x) for x in (pa, pb, a, b)):
            return False
        return (pa <= pb and a > b) or (pa >= pb and a < b)

    def vwap(self, key: str, hlc3: float, vol: float, day_key: int | None = None) -> float:
        s = self._slot(key)
        if day_key is not None and s.get("day") != day_key:
            s["pv"] = 0.0
            s["vv"] = 0.0
            s["day"] = day_key
        s["pv"] = s.get("pv", 0.0) + hlc3 * vol
        s["vv"] = s.get("vv", 0.0) + vol
        return s["pv"] / s["vv"] if s["vv"] > 0 else hlc3

    def cum(self, key: str, val: Any) -> float:
        s = self._slot(key)
        if not is_na(val):
            s["sum"] = s.get("sum", 0.0) + float(val)
        return s.get("sum", 0.0)

    def fixnan(self, key: str, val: Any) -> Any:
        s = self._slot(key)
        if not is_na(val):
            s["last"] = val
        return s.get("last")

    def pivothigh(self, key: str, src: Any, leftbars: int, rightbars: int) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(src) else float(src))
        lb = max(1, int(leftbars))
        rb = max(1, int(rightbars))
        need = lb + rb + 1
        if len(buf) < need:
            return None
        w = buf[-need:]
        if any(x is None for x in w):
            return None
        center = w[lb]
        if all(center >= w[i] for i in range(lb)) and all(center > w[i] for i in range(lb + 1, need)):
            return center
        return None

    def pivotlow(self, key: str, src: Any, leftbars: int, rightbars: int) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(src) else float(src))
        lb = max(1, int(leftbars))
        rb = max(1, int(rightbars))
        need = lb + rb + 1
        if len(buf) < need:
            return None
        w = buf[-need:]
        if any(x is None for x in w):
            return None
        center = w[lb]
        if all(center <= w[i] for i in range(lb)) and all(center < w[i] for i in range(lb + 1, need)):
            return center
        return None

    def valuewhen(self, key: str, cond: Any, src: Any, occurrence: int = 0) -> Any:
        s = self._slot(key)
        hist = s.setdefault("hist", [])
        if cond and not is_na(cond):
            hist.append(src)
        occ = int(occurrence)
        idx = len(hist) - 1 - occ
        return hist[idx] if 0 <= idx < len(hist) else None

    def barssince(self, key: str, cond: Any) -> int | None:
        s = self._slot(key)
        if cond and not is_na(cond):
            s["cnt"] = 0
            return 0
        if "cnt" not in s:
            return None
        s["cnt"] += 1
        return s["cnt"]

    def roc(self, key: str, val: Any, length: int) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) <= n or buf[-1] is None or buf[-1 - n] in (None, 0.0):
            return None
        return 100.0 * (buf[-1] - buf[-1 - n]) / buf[-1 - n]

    def mom(self, key: str, val: Any, length: int) -> float | None:
        return self.change(key, val, length)

    def swma(self, key: str, val: Any) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        if len(buf) < 4 or any(x is None for x in buf[-4:]):
            return None
        w = buf[-4:]
        return (w[0] + 2.0 * w[1] + 2.0 * w[2] + w[3]) / 6.0

    def dev(self, key: str, val: Any, length: int) -> float | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) < n or any(x is None for x in buf[-n:]):
            return None
        w = buf[-n:]
        m = sum(w) / n
        return sum(abs(x - m) for x in w) / n

    def variance(self, key: str, val: Any, length: int) -> float | None:
        sd = self.stdev(key, val, length)
        return None if sd is None else sd * sd

    def highestbars(self, key: str, val: Any, length: int) -> int | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) < n or any(x is None for x in buf[-n:]):
            return None
        w = buf[-n:]
        mx = max(w)
        for off in range(n):
            if w[n - 1 - off] == mx:
                return -off
        return 0

    def lowestbars(self, key: str, val: Any, length: int) -> int | None:
        s = self._slot(key)
        buf = s.setdefault("buf", [])
        buf.append(None if is_na(val) else float(val))
        n = max(1, int(length))
        if len(buf) < n or any(x is None for x in buf[-n:]):
            return None
        w = buf[-n:]
        mn = min(w)
        for off in range(n):
            if w[n - 1 - off] == mn:
                return -off
        return 0

    def cum(self, key: str, val: Any) -> float:
        s = self._slot(key)
        cur = s.get("sum", 0.0)
        if not is_na(val):
            cur += float(val)
        s["sum"] = cur
        return cur

    def sar(self, key: str, start: float, inc: float, max_af: float, high: float, low: float) -> float:
        s = self._slot(key)
        if "sar" not in s:
            s["up"] = True
            s["sar"] = float(low)
            s["ep"] = float(high)
            s["af"] = float(start)
            return s["sar"]
        up = s["up"]
        sar_v = s["sar"]
        ep = s["ep"]
        af = s["af"]
        sar_v = sar_v + af * (ep - sar_v)
        if up:
            if low < sar_v:
                up = False
                sar_v = ep
                ep = low
                af = start
            else:
                if high > ep:
                    ep = high
                    af = min(max_af, af + inc)
        else:
            if high > sar_v:
                up = True
                sar_v = ep
                ep = high
                af = start
            else:
                if low < ep:
                    ep = low
                    af = min(max_af, af + inc)
        s["up"], s["sar"], s["ep"], s["af"] = up, sar_v, ep, af
        return sar_v
