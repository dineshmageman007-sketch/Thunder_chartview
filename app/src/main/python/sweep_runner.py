"""Multi-timeframe Scenario Sweep Runner (Built-in Python + Uploaded Node.js Sweep)."""

from __future__ import annotations

import csv
import datetime as dt
import io
import math
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from fees import FEE_PROFILES


def _aggregate_bars(bars: list[dict[str, Any]], mins: int) -> list[dict[str, Any]]:
    sec = mins * 60
    out: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    for b in bars:
        ts = (int(b["time"]) // sec) * sec
        h = float(b["high"])
        l = float(b["low"])
        c = float(b["close"])
        v = float(b.get("volume", 0.0))
        if cur is None or cur["time"] != ts:
            if cur is not None:
                out.append(cur)
            cur = {"time": ts, "open": float(b["open"]), "high": h, "low": l, "close": c, "volume": v}
        else:
            if h > cur["high"]:
                cur["high"] = h
            if l < cur["low"]:
                cur["low"] = l
            cur["close"] = c
            cur["volume"] += v
    if cur is not None:
        out.append(cur)
    return out


def _ema(src: list[float], length: int) -> list[float]:
    n = len(src)
    r = [math.nan] * n
    k = 2.0 / (length + 1.0)
    s = 0.0
    for i, v in enumerate(src):
        if i < length - 1:
            s += v
        elif i == length - 1:
            s += v
            r[i] = s / length
        else:
            r[i] = v * k + r[i - 1] * (1.0 - k)
    return r


def _sma(src: list[float], length: int) -> list[float]:
    n = len(src)
    r = [math.nan] * n
    s = 0.0
    for i, v in enumerate(src):
        s += v
        if i >= length:
            s -= src[i - length]
        if i >= length - 1:
            r[i] = s / length
    return r


def _stdev(src: list[float], length: int) -> list[float]:
    m = _sma(src, length)
    n = len(src)
    r = [math.nan] * n
    for i in range(length - 1, n):
        mean = m[i]
        var = sum((src[j] - mean) ** 2 for j in range(i - length + 1, i + 1)) / length
        r[i] = math.sqrt(max(0.0, var))
    return r


def _atr(bars: list[dict[str, Any]], length: int) -> list[float]:
    n = len(bars)
    r = [math.nan] * n
    s = 0.0
    for i in range(1, n):
        h = bars[i]["high"]
        l = bars[i]["low"]
        pc = bars[i - 1]["close"]
        tr = max(h - l, abs(h - pc), abs(l - pc))
        if i < length:
            s += tr
        elif i == length:
            s += tr
            r[i] = s / length
        else:
            r[i] = (r[i - 1] * (length - 1) + tr) / length
    return r


def _rsi(src: list[float], length: int) -> list[float]:
    n = len(src)
    r = [math.nan] * n
    ag = 0.0
    al = 0.0
    for i in range(1, n):
        d = src[i] - src[i - 1]
        g = max(d, 0.0)
        l = max(-d, 0.0)
        if i <= length:
            ag += g / length
            al += l / length
            if i == length:
                r[i] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
        else:
            ag = (ag * (length - 1) + g) / length
            al = (al * (length - 1) + l) / length
            r[i] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
    return r


def _vwap_daily(bars: list[dict[str, Any]]) -> list[float]:
    out = [0.0] * len(bars)
    cur_day = -1
    pv = 0.0
    vv = 0.0
    for i, b in enumerate(bars):
        day = int(b["time"]) // 86400
        if day != cur_day:
            cur_day = day
            pv = 0.0
            vv = 0.0
        tp = (b["high"] + b["low"] + b["close"]) / 3.0
        v = b["volume"] if b["volume"] > 0 else 1.0
        pv += tp * v
        vv += v
        out[i] = pv / vv
    return out


def _brk(bars: list[dict[str, Any]], length: int) -> list[int]:
    n = len(bars)
    d = [0] * n
    for i in range(length, n):
        hh = max(bars[j]["high"] for j in range(i - length, i))
        ll = min(bars[j]["low"] for j in range(i - length, i))
        if bars[i]["close"] > hh:
            d[i] = 1
        elif bars[i]["close"] < ll:
            d[i] = -1
    return d


def _signals(bars: list[dict[str, Any]], feat: dict[str, Any], name: str, warm: int) -> list[int]:
    n = len(bars)
    d = [0] * n
    cl = feat["cl"]
    vols = feat["vols"]
    a14 = feat["A14"]
    a10 = feat["A10"]
    a14_avg = feat["A14_avg"]
    e9 = feat["E9"]
    e21 = feat["E21"]
    e50 = feat["E50"]
    e200 = feat["E200"]
    macd = feat["MACD"]
    macd_sig = feat["MACD_SIG"]
    r14 = feat["R14"]
    vavg = feat["VAVG"]
    vwap = feat["VWAP"]
    bw = feat["BW"]

    if name == "TRIPLE_EMA_RSI_ATR":
        for i in range(warm, n):
            if math.isnan(a14[i]) or math.isnan(a14_avg[i]) or a14[i] < a14_avg[i] * 0.85:
                continue
            if e50[i] > e200[i] and cl[i] > e200[i] and r14[i - 1] <= 45 and r14[i] > 45:
                d[i] = 1
            elif e50[i] < e200[i] and cl[i] < e200[i] and r14[i - 1] >= 55 and r14[i] < 55:
                d[i] = -1
    elif name == "ST_RSI_VOL":
        fu = fl = 0.0
        trend = 1
        for i in range(15, n):
            if math.isnan(a10[i]):
                continue
            hl2 = (bars[i]["high"] + bars[i]["low"]) / 2.0
            ub = hl2 + 3.0 * a10[i]
            lb = hl2 - 3.0 * a10[i]
            fu = ub if (i == 15 or ub < fu or cl[i - 1] > fu) else fu
            fl = lb if (i == 15 or lb > fl or cl[i - 1] < fl) else fl
            if trend == 1 and cl[i] < fl:
                trend = -1
            elif trend == -1 and cl[i] > fu:
                trend = 1
            if i < warm or math.isnan(vavg[i]) or vols[i] < vavg[i] * 1.3:
                continue
            if trend == 1 and r14[i - 1] <= 40 and r14[i] > 40:
                d[i] = 1
            elif trend == -1 and r14[i - 1] >= 60 and r14[i] < 60:
                d[i] = -1
    elif name == "BRK40_EMA200_VOL":
        b40 = feat["BRK40"]
        for i in range(warm, n):
            sig = b40[i]
            if sig and not math.isnan(vavg[i]) and vols[i] >= vavg[i] * 1.5 and (cl[i] > e200[i] if sig > 0 else cl[i] < e200[i]):
                d[i] = sig
    elif name == "BRK80_EMA200_ATR":
        b80 = feat["BRK80"]
        for i in range(warm, n):
            sig = b80[i]
            if sig and not math.isnan(a14_avg[i]) and a14[i] >= a14_avg[i] and (cl[i] > e200[i] if sig > 0 else cl[i] < e200[i]):
                d[i] = sig
    elif name == "SQZ_BRK_EMA200":
        b20 = feat["BRK20"]
        for i in range(warm, n):
            sig = b20[i]
            if not sig:
                continue
            w = sorted(x for x in bw[max(0, i - 100):i] if not math.isnan(x))
            if w and not math.isnan(bw[i - 1]) and bw[i - 1] <= w[int(len(w) * 0.2)] and (cl[i] > e200[i] if sig > 0 else cl[i] < e200[i]):
                d[i] = sig
    elif name == "VWAP_PULL_ATR":
        for i in range(warm, n):
            if math.isnan(a14_avg[i]) or a14[i] < a14_avg[i] * 0.85:
                continue
            if cl[i] > vwap[i] and e9[i - 1] <= e21[i - 1] and e9[i] > e21[i]:
                d[i] = 1
            elif cl[i] < vwap[i] and e9[i - 1] >= e21[i - 1] and e9[i] < e21[i]:
                d[i] = -1
    elif name == "MACD_EMA200_VOL":
        for i in range(warm, n):
            if math.isnan(vavg[i]) or vols[i] < vavg[i] * 1.2:
                continue
            if cl[i] > e200[i] and macd[i] > 0 and macd[i - 1] <= macd_sig[i - 1] and macd[i] > macd_sig[i]:
                d[i] = 1
            elif cl[i] < e200[i] and macd[i] < 0 and macd[i - 1] >= macd_sig[i - 1] and macd[i] < macd_sig[i]:
                d[i] = -1
    elif name == "PDHL_EMA200":
        dh: dict[int, float] = {}
        dl: dict[int, float] = {}
        for b in bars:
            k = int(b["time"]) // 86400
            dh[k] = max(dh.get(k, -math.inf), b["high"])
            dl[k] = min(dl.get(k, math.inf), b["low"])
        for i in range(warm, n):
            k = (int(bars[i]["time"]) // 86400) - 1
            if k not in dh:
                continue
            if cl[i] > e200[i] and cl[i] > dh[k] and cl[i - 1] <= dh[k]:
                d[i] = 1
            elif cl[i] < e200[i] and cl[i] < dl[k] and cl[i - 1] >= dl[k]:
                d[i] = -1
    else:  # RANDOM control
        s = 777
        for i in range(warm, n):
            s = (s * 1664525 + 1013904223) & 0xFFFFFFFF
            if (s / 4294967296.0) < (1.0 / 30.0):
                s = (s * 1664525 + 1013904223) & 0xFFFFFFFF
                d[i] = 1 if (s / 4294967296.0) < 0.5 else -1
    return d


def run_scenario_sweep(
    bars: list[dict[str, Any]],
    symbol: str,
    fee_profile_id: str = "crypto_futures",
    entry_maker: bool = True,
) -> dict[str, Any]:
    if len(bars) < 250:
        raise ValueError("Need at least 250 bars to run scenario sweep.")

    prof = FEE_PROFILES.get(fee_profile_id, FEE_PROFILES["crypto_futures"])
    gst_mult = 1.0 + prof["gst_pct"] / 100.0
    e_rate = ((prof["entry_maker_pct"] if entry_maker else prof["entry_taker_pct"]) / 100.0) * gst_mult
    m_rate = (prof["exit_maker_pct"] / 100.0) * gst_mult
    t_rate = (prof["exit_taker_pct"] / 100.0) * gst_mult

    # Determine base bar interval so we don't try to aggregate below base TF
    deltas = [int(bars[i]["time"]) - int(bars[i - 1]["time"]) for i in range(1, min(len(bars), 30)) if int(bars[i]["time"]) > int(bars[i - 1]["time"])]
    base_min = max(1, round((sorted(deltas)[len(deltas) // 2] if deltas else 900) / 60))

    tfs = [tf for tf in [15, 30, 60, 120, 240] if tf >= base_min] or [base_min]
    min_stops = [0.5, 0.8, 1.2]
    modes = ["FIXED1.5", "FIXED2", "FIXED3", "TRAIL2.5"]
    sigs = [
        "TRIPLE_EMA_RSI_ATR", "ST_RSI_VOL", "BRK40_EMA200_VOL", "BRK80_EMA200_ATR",
        "SQZ_BRK_EMA200", "VWAP_PULL_ATR", "MACD_EMA200_VOL", "PDHL_EMA200", "RANDOM",
    ]

    mid_t = (int(bars[0]["time"]) + int(bars[-1]["time"])) / 2.0
    days = max(0.1, (int(bars[-1]["time"]) - int(bars[0]["time"])) / 86400.0)
    results: list[dict[str, Any]] = []

    for tf in tfs:
        agg = bars if tf == base_min else _aggregate_bars(bars, tf)
        warm = min(210, max(30, len(agg) // 5))
        if len(agg) <= warm + 10:
            continue
        cl = [b["close"] for b in agg]
        vols = [b["volume"] for b in agg]
        a14 = _atr(agg, 14)
        e12 = _ema(cl, 12)
        e26 = _ema(cl, 26)
        macd = [e12[i] - e26[i] for i in range(len(cl))]
        bm = _sma(cl, 20)
        bsd = _stdev(cl, 20)
        bw = [(4.0 * bsd[i]) / bm[i] if (not math.isnan(bsd[i]) and bm[i]) else math.nan for i in range(len(cl))]
        feat = {
            "cl": cl, "vols": vols, "A14": a14, "A10": _atr(agg, 10), "A14_avg": _sma(a14, 20),
            "E9": _ema(cl, 9), "E21": _ema(cl, 21), "E50": _ema(cl, 50), "E200": _ema(cl, 200),
            "MACD": macd, "MACD_SIG": _ema(macd, 9), "R14": _rsi(cl, 14),
            "VAVG": _sma(vols, 20), "VWAP": _vwap_daily(agg), "BW": bw,
            "BRK20": _brk(agg, 20), "BRK40": _brk(agg, 40), "BRK80": _brk(agg, 80),
        }
        max_bars = max(4, round(1440 / tf))
        sig_cache = {sg: _signals(agg, feat, sg, warm) for sg in sigs}

        for sg in sigs:
            sig_arr = sig_cache[sg]
            for ms in min_stops:
                ms_frac = ms / 100.0
                for md in modes:
                    is_fixed = md.startswith("FIXED")
                    rr = float(md[5:]) if is_fixed else 0.0
                    is_trail = md.startswith("TRAIL")
                    trail_m = float(md[5:]) if is_trail else 0.0

                    trades: list[tuple[float, float, float, int]] = []
                    i = warm
                    n_agg = len(agg)
                    while i < n_agg:
                        d = sig_arr[i]
                        if not d or math.isnan(a14[i]) or a14[i] <= 0:
                            i += 1
                            continue
                        entry = agg[i]["close"]
                        stop0 = max(1.5 * a14[i], entry * ms_frac)
                        sl0 = entry - d * stop0
                        tp = entry + d * rr * stop0
                        tr = sl0
                        ext = entry
                        out = None
                        exit_p = 0.0
                        j = i + 1
                        lim_j = min(n_agg - 1, i + max_bars)
                        while j <= lim_j:
                            b = agg[j]
                            stop_lvl = tr if is_trail else sl0
                            if (d > 0 and b["low"] <= stop_lvl) or (d < 0 and b["high"] >= stop_lvl):
                                out = "STOP"
                                exit_p = b["open"] if ((d > 0 and b["open"] <= stop_lvl) or (d < 0 and b["open"] >= stop_lvl)) else stop_lvl
                                break
                            if is_fixed and ((d > 0 and b["high"] >= tp) or (d < 0 and b["low"] <= tp)):
                                out = "TP"
                                exit_p = tp
                                break
                            if is_trail and not math.isnan(a14[j]):
                                if d > 0:
                                    ext = max(ext, b["high"])
                                    tr = max(tr, ext - trail_m * a14[j])
                                else:
                                    ext = min(ext, b["low"])
                                    tr = min(tr, ext + trail_m * a14[j])
                            if j == lim_j:
                                out = "TIME"
                                exit_p = b["close"]
                                break
                            j += 1
                        if out is None:
                            break
                        gross = rr if out == "TP" else d * (exit_p - entry) / stop0
                        fee = (entry * e_rate + exit_p * (m_rate if out == "TP" else t_rate)) / stop0
                        trades.append((gross, gross - fee, fee, 0 if agg[i]["time"] < mid_t else 1))
                        i = j

                    if len(trades) < 5:
                        continue
                    n_tr = len(trades)
                    gross_sum = sum(t[0] for t in trades)
                    net_sum = sum(t[1] for t in trades)
                    avg_fee = sum(t[2] for t in trades) / n_tr
                    h0 = sum(t[1] for t in trades if t[3] == 0)
                    h1 = sum(t[1] for t in trades if t[3] == 1)
                    wins = sum(1 for t in trades if t[1] > 0)
                    gp = sum(t[1] for t in trades if t[1] > 0)
                    gl = sum(abs(t[1]) for t in trades if t[1] <= 0)
                    pf = (gp / gl) if gl > 0 else (99.0 if gp > 0 else 0.0)
                    eq = pk = dd = 0.0
                    for _, nt, _, _ in trades:
                        eq += nt
                        pk = max(pk, eq)
                        dd = max(dd, pk - eq)
                    best3 = sum(sorted((t[1] for t in trades), reverse=True)[:3])
                    results.append({
                        "signal": sg,
                        "tf_min": tf,
                        "min_stop_pct": ms,
                        "exit": md,
                        "trades": n_tr,
                        "trades_per_wk": round(n_tr / max(days / 7.0, 0.1), 1),
                        "win_pct": round(100.0 * wins / n_tr, 1),
                        "pf": round(pf, 2),
                        "net_R_pct": round(net_sum, 1),
                        "gross_R_pct": round(gross_sum, 1),
                        "avg_fee_R": round(avg_fee, 3),
                        "max_dd_pct": round(dd, 1),
                        "net_1st_half": round(h0, 1),
                        "net_2nd_half": round(h1, 1),
                        "net_no_best3": round(net_sum - best3, 1),
                    })

    results.sort(key=lambda r: (r["net_R_pct"], r["pf"]), reverse=True)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["signal", "tf_min", "min_stop_pct", "exit", "trades", "trades_per_wk", "win_pct", "pf", "net_R_pct", "gross_R_pct", "avg_fee_R", "max_dd_pct", "net_1st_half", "net_2nd_half", "net_no_best3"])
    for r in results:
        w.writerow([r["signal"], r["tf_min"], r["min_stop_pct"], r["exit"], r["trades"], r["trades_per_wk"], r["win_pct"], r["pf"], r["net_R_pct"], r["gross_R_pct"], r["avg_fee_R"], r["max_dd_pct"], r["net_1st_half"], r["net_2nd_half"], r["net_no_best3"]])

    return {
        "meta": {
            "symbol": symbol,
            "bars": len(bars),
            "tfs": tfs,
            "scenarios": len(results),
            "fee_profile": fee_profile_id,
            "entry_mode": "Maker" if entry_maker else "Taker",
            "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        },
        "results": results,
        "csv_log": buf.getvalue(),
        "filename": f"sweep_{symbol}_{len(results)}scenarios.csv",
    }


def run_uploaded_js_sweep(js_code: str, symbols_dir: Path, extra_args: list[str] | None = None) -> dict[str, Any]:
    node_bin = shutil.which("node")
    if not node_bin:
        raise RuntimeError("Node.js is not installed on PATH. Install Node 16+ or use the Built-in Python Scenario Sweep.")
    with tempfile.TemporaryDirectory() as tmp:
        tmp_p = Path(tmp)
        script_p = tmp_p / "user_sweep.js"
        out_p = tmp_p / "sweep_out.csv"
        script_p.write_text(js_code, encoding="utf-8")
        cmd = [node_bin, str(script_p), str(symbols_dir), str(out_p)] + (extra_args or [])
        proc = subprocess.run(cmd, cwd=tmp, capture_output=True, text=True, timeout=90)
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.strip() or proc.stdout.strip() or f"Node exited with code {proc.returncode}")
        csv_text = ""
        if out_p.is_file():
            csv_text = out_p.read_text(encoding="utf-8", errors="replace")
        else:
            csvs = list(tmp_p.glob("*.csv"))
            if csvs:
                csv_text = csvs[0].read_text(encoding="utf-8", errors="replace")
        return {
            "stdout": proc.stdout,
            "csv_log": csv_text,
            "filename": "js_sweep_results.csv",
        }
