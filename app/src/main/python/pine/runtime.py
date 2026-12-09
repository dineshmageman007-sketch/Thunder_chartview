"""Bar-by-bar Pine Script runtime, array/str/drawing/strategy/request.security support."""

from __future__ import annotations

import datetime as dt
import math
from typing import Any, Callable

from .builtins_ta import NAMED_COLORS, SeriesBuffer, StatefulTA, color_new, color_rgb, is_na, nz
from .lexer import PineSyntaxError, tokenize
from .parser import (
    Assign, BinOp, BlockStmt, Call, ExprStmt, FieldAssign, ForInStmt, ForStmt, FuncDef, Ident, IfStmt,
    Index, ImportStmt, Literal, Member, Node, Parser, Program, SwitchStmt, Ternary, TupleAssign, TupleLiteral, TypeDef, UnaryOp, WhileStmt,
)
from .strategy import StrategyEngine


class PineRuntimeError(Exception):
    def __init__(self, message: str, line: int = 1, col: int = 1) -> None:
        super().__init__(message)
        self.message = message
        self.line = line
        self.col = col


def _tf_to_seconds(tf: str) -> int:
    raw = str(tf).strip()
    s = raw.upper()
    if s in ("M", "1M") and raw in ("M", "1M"):
        return -1  # Monthly sentinel
    if s.isdigit():
        return int(s) * 60
    if s.endswith("M") and s[:-1].isdigit():
        return int(s[:-1]) * 60
    if s.endswith("H") and s[:-1].isdigit():
        return int(s[:-1]) * 3600
    if s in ("D", "1D"):
        return 86400
    if s in ("W", "1W"):
        return 604800
    return 3600


def _tf_to_pine_period(tf: str) -> str:
    raw = str(tf or "").strip()
    if not raw:
        return "15"
    u = raw.upper()
    if u in ("M", "1M") and raw in ("M", "1M"):
        return "M"
    if u.endswith("M") and u[:-1].isdigit():
        return u[:-1]
    if u.endswith("H") and u[:-1].isdigit():
        return str(int(u[:-1]) * 60)
    if u in ("D", "1D"):
        return "D"
    if u in ("W", "1W"):
        return "W"
    return raw


def _infer_mintick(bars: list[dict]) -> float:
    if not bars:
        return 0.01
    max_dec = 0
    for b in bars[:200]:
        for k in ("open", "high", "low", "close"):
            v = float(b.get(k, 0.0))
            s = f"{v:.8f}".rstrip("0").rstrip(".")
            if "." in s:
                max_dec = max(max_dec, len(s.split(".")[1]))
    return 10.0 ** (-min(8, max_dec))


def _infer_chart_tf_sec(bars: list[dict], timeframe: str) -> int:
    if timeframe and str(timeframe).strip():
        return _tf_to_seconds(timeframe)
    deltas = []
    for i in range(1, min(len(bars), 25)):
        d = int(bars[i]["time"]) - int(bars[i - 1]["time"])
        if d > 0:
            deltas.append(d)
    if deltas:
        deltas.sort()
        return deltas[len(deltas) // 2]
    return 900


def _resample_bars(bars: list[dict], tf_sec: int) -> tuple[list[dict], list[int]]:
    if not bars or tf_sec == 0:
        return bars, list(range(len(bars)))
    htf: list[dict] = []
    mapping: list[int] = []
    monday_off = 4 * 86400
    is_monthly = (tf_sec == -1)
    is_weekly = (tf_sec == 604800)
    cur_bucket = None
    for b in bars:
        ts = int(b["time"])
        if is_monthly:
            d = dt.datetime.fromtimestamp(ts, tz=dt.timezone.utc)
            bucket = (d.year, d.month)
        elif is_weekly:
            bucket = ((ts - monday_off) // 604800) * 604800 + monday_off
        else:
            bucket = (ts // tf_sec) * tf_sec
        if bucket != cur_bucket:
            cur_bucket = bucket
            htf.append({
                "time": bucket,
                "open": float(b["open"]),
                "high": float(b["high"]),
                "low": float(b["low"]),
                "close": float(b["close"]),
                "volume": float(b.get("volume", 0.0)),
            })
        else:
            last = htf[-1]
            last["high"] = max(last["high"], float(b["high"]))
            last["low"] = min(last["low"], float(b["low"]))
            last["close"] = float(b["close"])
            last["volume"] += float(b.get("volume", 0.0))
        mapping.append(len(htf) - 1)
    return htf, mapping


class PineInterpreter:
    def __init__(
        self,
        source: str,
        bars: list[dict],
        input_overrides: dict[str, Any] | None = None,
        fee_profile_id: str = "crypto_futures",
        symbol_loader: Callable[[str], list[dict]] | None = None,
        symbol: str = "CHART",
        timeframe: str = "",
        mintick: float | None = None,
    ) -> None:
        self.version, tokens = tokenize(source)
        self.program: Program = Parser(tokens).parse()
        self.bars = bars
        self.input_overrides = input_overrides or {}
        self.fee_profile_id = fee_profile_id
        self.symbol_loader = symbol_loader
        self.symbol = symbol or "CHART"
        self.timeframe = timeframe or ""
        self.chart_tf_sec = _infer_chart_tf_sec(bars, self.timeframe)
        self.mintick = max(1e-12, float(mintick)) if mintick is not None else _infer_mintick(bars)

        self.meta: dict[str, Any] = {
            "title": "Untitled Pine",
            "shorttitle": "Pine",
            "overlay": False,
            "version": self.version,
            "is_strategy": False,
        }
        self.inputs_schema: list[dict[str, Any]] = []
        self._input_seen: set[str] = set()

        self.plots: dict[str, dict[str, Any]] = {}
        self.hlines: dict[str, dict[str, Any]] = {}
        self.fills: list[dict[str, Any]] = []
        self.bgcolors: list[str | None] = []
        self.barcolors: list[str | None] = []
        self.shapes: list[dict[str, Any]] = []
        self.pine_lines: list[dict[str, Any]] = []
        self.pine_labels: list[dict[str, Any]] = []
        self.pine_boxes: list[dict[str, Any]] = []
        self.pine_tables: dict[str, dict[str, Any]] = {}
        self.user_types: dict[str, TypeDef] = {}

        self.strategy = StrategyEngine(fee_profile_id=fee_profile_id, mintick=self.mintick)
        self.ta = StatefulTA()
        self.series_env: dict[str, SeriesBuffer] = {}
        self.var_env: dict[str, Any] = {}
        self.functions: dict[str, FuncDef] = {}
        self._sec_cache: dict[str, tuple[list[Any], list[int]]] = {}
        self.bar_idx = 0
        self._call_stack: list[int] = []
        self._cached_inputs: dict[str, Any] = {}
        self._source_inputs: set[str] = set()

    def run(self) -> dict[str, Any]:
        for idx, bar in enumerate(self.bars):
            self.bar_idx = idx
            self._call_stack: list[int] = []
            self.bgcolors.append(None)
            self.barcolors.append(None)

            o = float(bar["open"])
            h = float(bar["high"])
            l = float(bar["low"])
            c = float(bar["close"])
            v = float(bar.get("volume", 0.0))

            if self.meta["is_strategy"]:
                self.strategy.check_bar_exits(idx, o, h, l)

            local_env: dict[str, Any] = dict(self.var_env)
            local_env.update({
                "open": o,
                "high": h,
                "low": l,
                "close": c,
                "volume": v,
                "hl2": (h + l) / 2.0,
                "hlc3": (h + l + c) / 3.0,
                "ohlc4": (o + h + l + c) / 4.0,
                "hlcc4": (h + l + 2 * c) / 4.0,
                "time": int(bar["time"]) * 1000,
                "time_close": (int(bar["time"]) + self.chart_tf_sec) * 1000,
                "timenow": int(self.bars[-1]["time"]) * 1000 if self.bars else int(bar["time"]) * 1000,
                "bar_index": idx,
                "last_bar_index": len(self.bars) - 1,
                "na": None,
                "year": dt.datetime.fromtimestamp(int(bar["time"]), tz=dt.timezone.utc).year,
                "month": dt.datetime.fromtimestamp(int(bar["time"]), tz=dt.timezone.utc).month,
                "dayofmonth": dt.datetime.fromtimestamp(int(bar["time"]), tz=dt.timezone.utc).day,
                "dayofweek": (dt.datetime.fromtimestamp(int(bar["time"]), tz=dt.timezone.utc).weekday() + 1) % 7 + 1,
                "hour": dt.datetime.fromtimestamp(int(bar["time"]), tz=dt.timezone.utc).hour,
                "minute": dt.datetime.fromtimestamp(int(bar["time"]), tz=dt.timezone.utc).minute,
            })

            for k, val in local_env.items():
                self._record_series(k, val)

            for stmt in self.program.body:
                self._exec_stmt(stmt, local_env)

            for k in list(self.var_env.keys()):
                if k in local_env:
                    self.var_env[k] = local_env[k]

        return {
            "meta": self.meta,
            "inputs_schema": self.inputs_schema,
            "plots": list(self.plots.values()),
            "hlines": list(self.hlines.values()),
            "fills": self.fills,
            "bgcolors": self.bgcolors,
            "barcolors": self.barcolors,
            "shapes": self.shapes,
            "drawings": {
                "lines": self.pine_lines[-300:],
                "labels": self.pine_labels[-300:],
                "boxes": self.pine_boxes[-200:],
                "tables": list(self.pine_tables.values()),
            },
            "strategy": self.strategy.summary(last_price=float(self.bars[-1]["close"]) if self.bars else None, bars=self.bars) if self.meta["is_strategy"] else None,
            "errors": [],
        }

    def _record_series(self, name: str, val: Any) -> None:
        buf = self.series_env.setdefault(name, SeriesBuffer())
        if len(buf.values) <= self.bar_idx:
            buf.push(val)
        else:
            buf.values[self.bar_idx] = val

    def _exec_block(self, stmts: list[Node], env: dict[str, Any]) -> Any:
        res = None
        for s in stmts:
            res = self._exec_stmt(s, env)
        return res

    def _exec_stmt(self, stmt: Node, env: dict[str, Any]) -> Any:
        if isinstance(stmt, ImportStmt):
            if stmt.alias:
                self.var_env[stmt.alias] = f"__lib_{stmt.alias}"
                env[stmt.alias] = f"__lib_{stmt.alias}"
            return None

        if isinstance(stmt, BlockStmt):
            return self._exec_block(stmt.stmts, env)

        if isinstance(stmt, ForInStmt):
            it = self._eval(stmt.iterable, env)
            if isinstance(it, list):
                for idx_i, item in enumerate(it):
                    if len(stmt.targets) == 2:
                        env[stmt.targets[0]] = idx_i
                        env[stmt.targets[1]] = item
                    elif stmt.targets:
                        env[stmt.targets[0]] = item
                    self._exec_block(stmt.body, env)
            return None

        if isinstance(stmt, TypeDef):
            self.user_types[stmt.name] = stmt
            return None

        if isinstance(stmt, FieldAssign):
            obj = env.get(stmt.obj_name)
            if isinstance(obj, dict):
                obj[stmt.attr] = self._eval(stmt.expr, env)
            return None

        if isinstance(stmt, FuncDef):
            self.functions[stmt.name] = stmt
            return None

        if isinstance(stmt, Assign):
            if stmt.is_var and stmt.target in self.var_env and not stmt.is_reassign:
                val = self.var_env[stmt.target]
                env[stmt.target] = val
                self._record_series(stmt.target, val)
                return val
            if self.bar_idx > 0 and stmt.target in self._cached_inputs and stmt.target not in self._source_inputs:
                val = self._cached_inputs[stmt.target]
            else:
                val = self._eval(stmt.expr, env)
                if isinstance(stmt.expr, Call) and self._is_input_call(stmt.expr):
                    val = self._register_input(stmt.target, stmt.expr, val, env)
                    if not any(x.get("id") == stmt.target and x.get("type") == "source" for x in self.inputs_schema):
                        self._cached_inputs[stmt.target] = val
                    else:
                        self._source_inputs.add(stmt.target)
            env[stmt.target] = val
            if stmt.is_var or stmt.target in self.var_env:
                self.var_env[stmt.target] = val
            self._record_series(stmt.target, val)
            return val

        if isinstance(stmt, TupleAssign):
            val = self._eval(stmt.expr, env)
            if not isinstance(val, (list, tuple)):
                val = [val] + [None] * (len(stmt.targets) - 1)
            for i, name in enumerate(stmt.targets):
                v = val[i] if i < len(val) else None
                env[name] = v
                self._record_series(name, v)
            return val

        if isinstance(stmt, SwitchStmt):
            target = self._eval(stmt.expr, env) if stmt.expr is not None else True
            for cond_node, body in stmt.cases:
                if cond_node is None:
                    return self._exec_block(body, env)
                cval = self._eval(cond_node, env)
                if stmt.expr is not None:
                    if cval == target and not (is_na(cval) or is_na(target)):
                        return self._exec_block(body, env)
                else:
                    if cval and not is_na(cval):
                        return self._exec_block(body, env)
            return None

        if isinstance(stmt, IfStmt):
            cond = self._eval(stmt.cond, env)
            if cond and not is_na(cond):
                return self._exec_block(stmt.then_body, env)
            elif stmt.else_body:
                return self._exec_block(stmt.else_body, env)
            return None

        if isinstance(stmt, ForStmt):
            start = int(nz(self._eval(stmt.start, env), 0))
            end = int(nz(self._eval(stmt.end, env), 0))
            step = int(nz(self._eval(stmt.step, env), 1 if end >= start else -1)) if stmt.step else (1 if end >= start else -1)
            if step == 0:
                return None
            cur = start
            guard = 0
            while (cur <= end) if step > 0 else (cur >= end):
                if guard >= 10000:
                    raise PineRuntimeError("For-loop exceeded 10,000 iterations", stmt.line, stmt.col)
                env[stmt.var_name] = cur
                self._exec_block(stmt.body, env)
                cur += step
                guard += 1
            return None

        if isinstance(stmt, WhileStmt):
            guard = 0
            while True:
                if guard >= 10000:
                    raise PineRuntimeError("While-loop exceeded 10,000 iterations", stmt.line, stmt.col)
                cond = self._eval(stmt.cond, env)
                if not cond or is_na(cond):
                    break
                self._exec_block(stmt.body, env)
                guard += 1
            return None

        if isinstance(stmt, ExprStmt):
            return self._eval(stmt.expr, env)

        return None

    def _is_input_call(self, call: Call) -> bool:
        name = self._callee_name(call.callee)
        return name == "input" or name.startswith("input.")

    def _register_input(self, var_name: str, call: Call, computed_val: Any, env: dict[str, Any]) -> Any:
        kw = {k: self._eval(v, env) for k, v in call.kwargs}
        args = [self._eval(a, env) for a in call.args]
        cname = self._callee_name(call.callee)
        itype = cname.split(".")[1] if "." in cname else "auto"
        defval = kw.get("defval", args[0] if args else computed_val)
        schema_defval = defval
        if itype == "source":
            raw_arg = None
            for k, v in call.kwargs:
                if k == "defval":
                    raw_arg = v
                    break
            if raw_arg is None and call.args:
                raw_arg = call.args[0]
            if isinstance(raw_arg, Ident):
                schema_defval = raw_arg.name
        title = kw.get("title", args[1] if len(args) > 1 and isinstance(args[1], str) else var_name)

        if itype == "auto":
            if isinstance(defval, bool):
                itype = "bool"
            elif isinstance(defval, int):
                itype = "int"
            elif isinstance(defval, float):
                itype = "float"
            elif isinstance(defval, str) and defval.startswith("#"):
                itype = "color"
            else:
                itype = "string"

        if var_name not in self._input_seen:
            self._input_seen.add(var_name)
            self.inputs_schema.append({
                "id": var_name,
                "type": itype,
                "title": str(title),
                "defval": schema_defval,
                "minval": kw.get("minval"),
                "maxval": kw.get("maxval"),
                "step": kw.get("step"),
                "options": kw.get("options"),
            })

        if var_name in self.input_overrides:
            ov = self.input_overrides[var_name]
            if itype == "source" and isinstance(ov, str) and ov in env:
                return env[ov]
            if itype == "int":
                return int(ov)
            if itype == "float":
                return float(ov)
            if itype == "bool":
                return bool(ov)
            return ov
        return defval

    def _callee_name(self, node: Node) -> str:
        if isinstance(node, Ident):
            return node.name
        if isinstance(node, Member):
            return f"{self._callee_name(node.obj)}.{node.attr}"
        return "" 

    def _eval(self, node: Node, env: dict[str, Any]) -> Any:
        if isinstance(node, (IfStmt, SwitchStmt)):
            return self._exec_stmt(node, env)

        if isinstance(node, Literal):
            return node.value
        if isinstance(node, TupleLiteral):
            return [self._eval(it, env) for it in node.items]

        if isinstance(node, Ident):
            if node.name in env:
                return env[node.name]
            if node.name in ("color", "ta", "math", "str", "input", "plot", "shape", "location", "size", "hline", "format", "display", "barmerge", "array", "line", "label", "box", "table", "matrix", "map", "position", "strategy", "request", "syminfo", "timeframe", "barstate", "extend", "text", "runtime", "linefill", "earnings", "dividends", "splits"):
                return node.name
            return None

        if isinstance(node, Member):
            if isinstance(node.obj, Ident):
                ns = node.obj.name
                if ns == "color" and node.attr in NAMED_COLORS:
                    return NAMED_COLORS[node.attr]
                if ns == "strategy":
                    if node.attr == "position_size":
                        return self.strategy.position_size
                    if node.attr == "position_avg_price":
                        return self.strategy.entry_price
                    if node.attr == "netprofit":
                        return self.strategy.net_profit
                    if node.attr == "equity":
                        return self.strategy.initial_capital + self.strategy.net_profit
                if ns == "syminfo":
                    if node.attr in ("tickerid", "ticker"):
                        return self.symbol
                    if node.attr == "mintick":
                        return self.mintick
                    if node.attr == "pointvalue":
                        return 1.0
                if ns == "ta" and node.attr == "tr":
                    prev_c = self.series_env.get("close", SeriesBuffer()).get(self.bar_idx, 1)
                    return self.ta.tr("__ta_tr_prop", env["high"], env["low"], prev_c)
                if ns == "barstate":
                    if node.attr in ("islast", "islastconfirmedhistory"):
                        return self.bar_idx == len(self.bars) - 1
                    if node.attr == "isfirst":
                        return self.bar_idx == 0
                    return True
                if ns == "timeframe":
                    if node.attr == "period":
                        return _tf_to_pine_period(self.timeframe)
                    if node.attr == "multiplier":
                        p = _tf_to_pine_period(self.timeframe)
                        return int(p) if p.isdigit() else 1
                    if node.attr == "isintraday":
                        return 0 < self.chart_tf_sec < 86400
                    if node.attr == "isdaily":
                        return self.chart_tf_sec == 86400
                    if node.attr == "isdwm":
                        return self.chart_tf_sec >= 86400 or self.chart_tf_sec == -1
                if ns in ("plot", "shape", "location", "size", "hline", "display", "strategy", "position", "barmerge", "extend", "text", "label", "line", "format", "earnings", "dividends", "splits"):
                    return f"{ns}.{node.attr}"
            obj_val = self._eval(node.obj, env)
            if isinstance(obj_val, dict) and node.attr in obj_val:
                return obj_val[node.attr]
            return f"{self._callee_name(node.obj)}.{node.attr}"

        if isinstance(node, Index):
            offset = int(nz(self._eval(node.index, env), 0))
            if isinstance(node.obj, Ident) and node.obj.name in self.series_env:
                return self.series_env[node.obj.name].get(self.bar_idx, offset)
            key = f"__idx_{id(node.obj)}"
            cur_val = self._eval(node.obj, env)
            buf = self.series_env.setdefault(key, SeriesBuffer())
            if len(buf.values) <= self.bar_idx:
                buf.push(cur_val)
            return buf.get(self.bar_idx, offset)

        if isinstance(node, UnaryOp):
            v = self._eval(node.expr, env)
            if node.op == "not":
                return False if is_na(v) else (not bool(v))
            if is_na(v):
                return None
            return -v if node.op == "-" else +v

        if isinstance(node, Ternary):
            c = self._eval(node.cond, env)
            return self._eval(node.true_expr, env) if (c and not is_na(c)) else self._eval(node.false_expr, env)

        if isinstance(node, BinOp):
            if node.op == "and":
                l = self._eval(node.left, env)
                return bool(l and not is_na(l) and self._eval(node.right, env) and not is_na(self._eval(node.right, env)))
            if node.op == "or":
                l = self._eval(node.left, env)
                if l and not is_na(l):
                    return True
                r = self._eval(node.right, env)
                return bool(r and not is_na(r))

            l = self._eval(node.left, env)
            r = self._eval(node.right, env)
            if node.op == "==":
                return (is_na(l) and is_na(r)) or (l == r)
            if node.op == "!=":
                return not ((is_na(l) and is_na(r)) or (l == r))
            if is_na(l) or is_na(r):
                return None if node.op in ("+", "-", "*", "/", "%") else False
            if node.op == "+":
                return l + r
            if node.op == "-":
                return l - r
            if node.op == "*":
                return l * r
            if node.op == "/":
                return None if r == 0 else l / r
            if node.op == "%":
                return None if r == 0 else l % r
            if node.op == "<":
                return l < r
            if node.op == ">":
                return l > r
            if node.op == "<=":
                return l <= r
            if node.op == ">=":
                return l >= r

        if isinstance(node, Call):
            return self._eval_call(node, env)

        return None

    def _eval_call(self, call: Call, env: dict[str, Any]) -> Any:
        site_key = id(call) if not self._call_stack else (id(call), tuple(self._call_stack))
        name = self._callee_name(call.callee)

        # User-defined function
        if name in self.functions:
            fn = self.functions[name]
            sub_env = dict(env)
            args = [self._eval(a, env) for a in call.args]
            kw = {k: self._eval(v, env) for k, v in call.kwargs}
            for i, (pname, pdef) in enumerate(fn.params):
                if i < len(args):
                    sub_env[pname] = args[i]
                elif pname in kw:
                    sub_env[pname] = kw[pname]
                elif pdef is not None:
                    sub_env[pname] = self._eval(pdef, env)
                else:
                    sub_env[pname] = None
            self._call_stack.append(id(call))
            try:
                return self._exec_block(fn.body, sub_env)
            finally:
                self._call_stack.pop()

        # request.security(sym, tf, expr) — lazy expr evaluation on resampled bars
        if name == "request.security":
            sym_val = str(self._eval(call.args[0], env) if len(call.args) > 0 else "CHART")
            tf_val = str(self._eval(call.args[1], env) if len(call.args) > 1 else "60")
            if site_key not in self._sec_cache:
                sec_bars = self.bars
                if sym_val and sym_val not in ("CHART", "", "syminfo.tickerid", self.symbol):
                    if not self.symbol_loader:
                        raise PineRuntimeError(f"External symbol '{sym_val}' not available in offline mode", call.line, call.col)
                    sec_bars = self.symbol_loader(sym_val)
                    if not sec_bars:
                        raise PineRuntimeError(f"External symbol '{sym_val}' not found in symbols files/", call.line, call.col)
                htf_bars, mapping = _resample_bars(sec_bars, _tf_to_seconds(tf_val))
                if sec_bars is not self.bars:
                    # Align external symbol bars to chart bar timestamps
                    mapping = []
                    si = 0
                    for cb in self.bars:
                        while si + 1 < len(htf_bars) and htf_bars[si + 1]["time"] <= cb["time"]:
                            si += 1
                        mapping.append(si)
                sub_interp = PineInterpreter("", htf_bars, self.input_overrides, self.fee_profile_id, symbol=self.symbol, timeframe=tf_val or self.timeframe, mintick=self.mintick)
                sub_interp.functions = dict(self.functions)
                sub_interp.user_types = dict(self.user_types)
                sub_interp.program = Program(1, 1, [ExprStmt(call.args[2].line, call.args[2].col, call.args[2])]) if len(call.args) > 2 else Program(1, 1, [])
                base_outer = {k: v for k, v in env.items() if k not in ("open", "high", "low", "close", "volume", "hl2", "hlc3", "ohlc4", "bar_index", "time")}
                vals = []
                for bi, hb in enumerate(htf_bars):
                    sub_interp.bar_idx = bi
                    sub_env = dict(base_outer)
                    sub_env.update({
                        "open": float(hb["open"]), "high": float(hb["high"]),
                        "low": float(hb["low"]), "close": float(hb["close"]),
                        "volume": float(hb.get("volume", 0.0)),
                        "hl2": (hb["high"] + hb["low"]) / 2.0,
                        "hlc3": (hb["high"] + hb["low"] + hb["close"]) / 3.0,
                        "ohlc4": (hb["open"] + hb["high"] + hb["low"] + hb["close"]) / 4.0,
                        "bar_index": bi,
                        "time": int(hb["time"]) * 1000,
                    })
                    for k, v in sub_env.items():
                        sub_interp._record_series(k, v)
                    vals.append(sub_interp._eval(call.args[2], sub_env) if len(call.args) > 2 else hb["close"])
                self._sec_cache[site_key] = (vals, mapping)
            vals, mapping = self._sec_cache[site_key]
            htf_idx = mapping[self.bar_idx] if self.bar_idx < len(mapping) else len(vals) - 1
            lookahead_val = None
            for k, v in call.kwargs:
                if k == "lookahead":
                    lookahead_val = self._eval(v, env)
            sec_tf_sec = _tf_to_seconds(tf_val) if tf_val else self.chart_tf_sec
            same_or_lower_tf = (sec_tf_sec == self.chart_tf_sec) or (
                sec_tf_sec != -1 and self.chart_tf_sec != -1 and sec_tf_sec <= self.chart_tf_sec
            )
            use_idx = htf_idx if (same_or_lower_tf or lookahead_val == "barmerge.lookahead_on") else (htf_idx - 1)
            return vals[use_idx] if 0 <= use_idx < len(vals) else None

        args = [self._eval(a, env) for a in call.args]
        kw = {k: self._eval(v, env) for k, v in call.kwargs}

        # Script declaration
        if name in ("indicator", "study", "strategy"):
            if self.bar_idx == 0:
                self.meta["title"] = str(kw.get("title", args[0] if args else "Pine Script"))
                self.meta["shorttitle"] = str(kw.get("shorttitle", self.meta["title"]))
                self.meta["overlay"] = bool(kw.get("overlay", name == "strategy"))
                if name == "strategy":
                    self.meta["is_strategy"] = True
                    if "initial_capital" in kw:
                        self.strategy.initial_capital = float(kw["initial_capital"])
                    if "leverage" in kw:
                        self.strategy.leverage = max(0.01, float(kw["leverage"]))
                    if "default_qty_type" in kw:
                        self.strategy.default_qty_type = str(kw["default_qty_type"])
                    if "default_qty_value" in kw:
                        self.strategy.default_qty_value = float(kw["default_qty_value"])
            return None

        # Strategy orders
        if name == "strategy.entry":
            if "when" in kw and not kw["when"]:
                return None
            oid = str(kw.get("id", args[0] if args else "Entry"))
            direction = str(kw.get("direction", args[1] if len(args) > 1 else "strategy.long"))
            qty = float(kw["qty"]) if "qty" in kw and kw["qty"] is not None else None
            self.strategy.entry(oid, direction, self.bar_idx, env["close"], qty=qty, is_limit=("limit" in kw))
            return None
        if name == "strategy.exit":
            if "when" in kw and not kw["when"]:
                return None
            eid = str(kw.get("id", args[0] if args else "Exit"))
            from_entry = str(kw.get("from_entry", args[1] if len(args) > 1 else ""))
            lim = kw.get("limit")
            stp = kw.get("stop")
            prof = kw.get("profit")
            loss = kw.get("loss")
            self.strategy.register_exit(
                eid,
                from_entry,
                limit=float(lim) if lim is not None else None,
                stop=float(stp) if stp is not None else None,
                profit=float(prof) if prof is not None else None,
                loss=float(loss) if loss is not None else None,
            )
            return None
        if name == "strategy.close":
            if "when" in kw and not kw["when"]:
                return None
            oid = str(kw.get("id", args[0] if args else ""))
            self.strategy.close(oid, self.bar_idx, env["close"])
            return None
        if name == "strategy.close_all":
            if "when" in kw and not kw["when"]:
                return None
            self.strategy.close_all(self.bar_idx, env["close"])
            return None

        # Inputs
        if name == "input" or name.startswith("input."):
            return kw.get("defval", args[0] if args else None)

        # Output plots
        if name == "plot":
            pid = f"plot_{call.line}_{call.col}"
            if pid not in self.plots:
                self.plots[pid] = {
                    "id": pid,
                    "title": str(kw.get("title", args[1] if len(args) > 1 and isinstance(args[1], str) else f"Plot {len(self.plots) + 1}")),
                    "values": [None] * len(self.bars),
                    "colors": [None] * len(self.bars),
                    "color": str(kw.get("color") or (args[2] if len(args) > 2 and isinstance(args[2], str) else "#2962ff")),
                    "linewidth": int(kw.get("linewidth", 2) or 2),
                    "style": str(kw.get("style", "plot.style_line")),
                }
            val = args[0] if args else None
            self.plots[pid]["values"][self.bar_idx] = None if is_na(val) else float(val)
            c_arg = kw.get("color") or (args[2] if len(args) > 2 else None)
            if isinstance(c_arg, str) and c_arg:
                self.plots[pid]["colors"][self.bar_idx] = c_arg
            return pid

        if name == "hline":
            hid = f"hline_{call.line}_{call.col}"
            if hid not in self.hlines:
                self.hlines[hid] = {
                    "id": hid,
                    "price": float(kw.get("price", args[0] if args else 0.0)),
                    "title": str(kw.get("title", args[1] if len(args) > 1 else "")),
                    "color": str(kw.get("color", "#787b86")),
                    "linestyle": str(kw.get("linestyle", "hline.style_dashed")),
                    "linewidth": int(kw.get("linewidth", 1) or 1),
                }
            return hid

        if name == "fill":
            if self.bar_idx == 0 and len(args) >= 2:
                self.fills.append({
                    "plot1": args[0],
                    "plot2": args[1],
                    "color": str(kw.get("color", args[2] if len(args) > 2 else "rgba(41,98,255,0.12)")),
                })
            return None

        if name == "bgcolor":
            c = kw.get("color", args[0] if args else None)
            self.bgcolors[self.bar_idx] = str(c) if c else None
            return None

        if name == "barcolor":
            c = kw.get("color", args[0] if args else None)
            self.barcolors[self.bar_idx] = str(c) if c else None
            return None

        if name == "plotshape":
            cond = kw.get("series", args[0] if args else False)
            if cond and not is_na(cond):
                self.shapes.append({
                    "bar_index": self.bar_idx,
                    "style": str(kw.get("style", "shape.triangleup")),
                    "location": str(kw.get("location", "location.belowbar")),
                    "color": str(kw.get("color", "#089981")),
                    "text": str(kw.get("text", "")),
                })
            return None

        # Drawing primitives: line.new, label.new, box.new
        if name == "line.new":
            ln = {
                "x1": int(nz(kw.get("x1", args[0] if len(args) > 0 else self.bar_idx), self.bar_idx)),
                "y1": float(nz(kw.get("y1", args[1] if len(args) > 1 else env["close"]), env["close"])),
                "x2": int(nz(kw.get("x2", args[2] if len(args) > 2 else self.bar_idx), self.bar_idx)),
                "y2": float(nz(kw.get("y2", args[3] if len(args) > 3 else env["close"]), env["close"])),
                "color": str(kw.get("color", "#2962ff")),
                "width": int(kw.get("width", 1) or 1),
            }
            self.pine_lines.append(ln)
            return ln
        if name == "label.new":
            lb = {
                "x": int(nz(kw.get("x", args[0] if len(args) > 0 else self.bar_idx), self.bar_idx)),
                "y": float(nz(kw.get("y", args[1] if len(args) > 1 else env["close"]), env["close"])),
                "text": str(kw.get("text", args[2] if len(args) > 2 else "")),
                "color": str(kw.get("color", "#2962ff")),
                "textcolor": str(kw.get("textcolor", "#ffffff")),
            }
            self.pine_labels.append(lb)
            return lb
        if name == "box.new":
            bx = {
                "left": int(nz(kw.get("left", args[0] if len(args) > 0 else self.bar_idx), self.bar_idx)),
                "top": float(nz(kw.get("top", args[1] if len(args) > 1 else env["high"]), env["high"])),
                "right": int(nz(kw.get("right", args[2] if len(args) > 2 else self.bar_idx), self.bar_idx)),
                "bottom": float(nz(kw.get("bottom", args[3] if len(args) > 3 else env["low"]), env["low"])),
                "bgcolor": str(kw.get("bgcolor", "rgba(41,98,255,0.18)")),
                "border_color": str(kw.get("border_color", "#2962ff")),
            }
            self.pine_boxes.append(bx)
            return bx

        # User-defined Type constructor: MyType.new(...)
        if name.endswith(".new") and name[:-4] in self.user_types:
            tdef = self.user_types[name[:-4]]
            inst: dict[str, Any] = {"__type__": tdef.name}
            for i, (fname, fdef) in enumerate(tdef.fields):
                if i < len(args):
                    inst[fname] = args[i]
                elif fname in kw:
                    inst[fname] = kw[fname]
                elif fdef is not None:
                    inst[fname] = self._eval(fdef, env)
                else:
                    inst[fname] = None
            return inst

        # table.*
        if name == "table.new":
            tid = f"tbl_{call.line}_{call.col}"
            if tid not in self.pine_tables:
                pos = str(kw.get("position", args[0] if len(args) > 0 else "position.top_right"))
                cols = int(nz(kw.get("columns", args[1] if len(args) > 1 else 2), 2))
                rows = int(nz(kw.get("rows", args[2] if len(args) > 2 else 2), 2))
                self.pine_tables[tid] = {
                    "id": tid,
                    "position": pos,
                    "columns": max(1, cols),
                    "rows": max(1, rows),
                    "bgcolor": str(kw.get("bgcolor", "#1e222d")),
                    "border_color": str(kw.get("border_color", "#2a2e39")),
                    "cells": {},
                }
            return tid
        if name == "table.cell":
            tid = args[0] if len(args) > 0 else None
            if tid in self.pine_tables:
                col = int(nz(kw.get("column", args[1] if len(args) > 1 else 0), 0))
                row = int(nz(kw.get("row", args[2] if len(args) > 2 else 0), 0))
                txt = str(kw.get("text", args[3] if len(args) > 3 else ""))
                self.pine_tables[tid]["cells"][f"{row},{col}"] = {
                    "row": row,
                    "col": col,
                    "text": txt,
                    "text_color": str(kw.get("text_color", "#d1d4dc")),
                    "bgcolor": str(kw.get("bgcolor", "")),
                }
            return None
        if name == "table.clear":
            tid = args[0] if args else None
            if tid in self.pine_tables:
                self.pine_tables[tid]["cells"].clear()
            return None
        if name == "table.delete":
            tid = args[0] if args else None
            self.pine_tables.pop(tid, None)
            return None

        # matrix.*
        if name.startswith("matrix.new"):
            r = max(0, int(nz(args[0], 0))) if len(args) > 0 else 0
            c = max(0, int(nz(args[1], 0))) if len(args) > 1 else 0
            init = args[2] if len(args) > 2 else 0.0
            return [[init for _ in range(c)] for _ in range(r)]
        if name == "matrix.get":
            m, r, c = args[0], int(args[1]), int(args[2])
            return m[r][c] if isinstance(m, list) and 0 <= r < len(m) and 0 <= c < len(m[r]) else None
        if name == "matrix.set":
            m, r, c, v = args[0], int(args[1]), int(args[2]), args[3]
            if isinstance(m, list) and 0 <= r < len(m) and 0 <= c < len(m[r]):
                m[r][c] = v
            return None
        if name == "matrix.rows":
            return len(args[0]) if isinstance(args[0], list) else 0
        if name == "matrix.columns":
            return len(args[0][0]) if isinstance(args[0], list) and args[0] else 0
        if name == "matrix.sum":
            return sum(x for row in (args[0] or []) for x in row if not is_na(x))
        if name == "matrix.avg":
            vals = [x for row in (args[0] or []) for x in row if not is_na(x)]
            return sum(vals) / len(vals) if vals else None
        if name == "matrix.max":
            vals = [x for row in (args[0] or []) for x in row if not is_na(x)]
            return max(vals) if vals else None
        if name == "matrix.min":
            vals = [x for row in (args[0] or []) for x in row if not is_na(x)]
            return min(vals) if vals else None

        # map.*
        if name.startswith("map.new"):
            return {}
        if name == "map.put":
            if isinstance(args[0], dict):
                args[0][args[1]] = args[2]
            return None
        if name == "map.get":
            return args[0].get(args[1]) if isinstance(args[0], dict) else None
        if name == "map.contains":
            return (args[1] in args[0]) if isinstance(args[0], dict) else False
        if name == "map.remove":
            return args[0].pop(args[1], None) if isinstance(args[0], dict) else None
        if name == "map.keys":
            return list(args[0].keys()) if isinstance(args[0], dict) else []
        if name == "map.values":
            return list(args[0].values()) if isinstance(args[0], dict) else []
        if name == "map.size":
            return len(args[0]) if isinstance(args[0], dict) else 0
        if name == "map.clear":
            if isinstance(args[0], dict):
                args[0].clear()
            return None

        # array.*
        if name.startswith("array.new"):
            size = int(nz(args[0], 0)) if args else 0
            init = args[1] if len(args) > 1 else None
            return [init] * max(0, size)
        if name == "array.from":
            return list(args)
        if name == "array.push":
            if isinstance(args[0], list):
                args[0].append(args[1])
            return None
        if name == "array.pop":
            return args[0].pop() if isinstance(args[0], list) and args[0] else None
        if name == "array.shift":
            return args[0].pop(0) if isinstance(args[0], list) and args[0] else None
        if name == "array.unshift":
            if isinstance(args[0], list):
                args[0].insert(0, args[1])
            return None
        if name == "array.get":
            arr, i = args[0], int(args[1])
            return arr[i] if isinstance(arr, list) and 0 <= i < len(arr) else None
        if name == "array.set":
            arr, i, v = args[0], int(args[1]), args[2]
            if isinstance(arr, list) and 0 <= i < len(arr):
                arr[i] = v
            return None
        if name == "array.size":
            return len(args[0]) if isinstance(args[0], list) else 0
        if name == "array.clear":
            if isinstance(args[0], list):
                args[0].clear()
            return None
        if name == "array.sum":
            return sum(x for x in (args[0] or []) if not is_na(x))
        if name == "array.avg":
            vals = [x for x in (args[0] or []) if not is_na(x)]
            return sum(vals) / len(vals) if vals else None
        if name == "array.max":
            vals = [x for x in (args[0] or []) if not is_na(x)]
            return max(vals) if vals else None
        if name == "array.min":
            vals = [x for x in (args[0] or []) if not is_na(x)]
            return min(vals) if vals else None

        # Core helpers
        if name == "nz":
            return nz(args[0] if args else None, args[1] if len(args) > 1 else 0.0)
        if name == "na":
            return is_na(args[0] if args else None)
        if name == "fixnan":
            return self.ta.fixnan(site_key, args[0] if args else None)
        if name == "color.new":
            return color_new(args[0] if args else None, args[1] if len(args) > 1 else 0)
        if name == "color.rgb":
            return color_rgb(args[0], args[1], args[2], args[3] if len(args) > 3 else 0)
        if name in ("str.tostring", "tostring"):
            return "" if is_na(args[0] if args else None) else str(args[0])
        if name == "str.length":
            return len(str(args[0] or ""))
        if name == "str.contains":
            return str(args[1] or "") in str(args[0] or "")
        if name == "str.upper":
            return str(args[0] or "").upper()
        if name == "str.lower":
            return str(args[0] or "").lower()

        # math.*
        ta_or_math = name[5:] if name.startswith("math.") else name
        if ta_or_math == "abs":
            return None if is_na(args[0]) else abs(args[0])
        if ta_or_math == "max":
            valid = [x for x in args if not is_na(x)]
            return max(valid) if valid else None
        if ta_or_math == "min":
            valid = [x for x in args if not is_na(x)]
            return min(valid) if valid else None
        if ta_or_math == "round":
            return None if is_na(args[0]) else round(args[0], int(args[1]) if len(args) > 1 else 0)
        if ta_or_math == "floor":
            return None if is_na(args[0]) else math.floor(args[0])
        if ta_or_math == "ceil":
            return None if is_na(args[0]) else math.ceil(args[0])
        if ta_or_math == "sqrt":
            return None if is_na(args[0]) or args[0] < 0 else math.sqrt(args[0])
        if ta_or_math == "pow":
            return None if is_na(args[0]) or is_na(args[1]) else math.pow(args[0], args[1])
        if ta_or_math == "avg":
            valid = [x for x in args if not is_na(x)]
            return sum(valid) / len(valid) if valid else None
        if ta_or_math == "sum":
            valid = [x for x in args if not is_na(x)]
            return sum(valid)

        # ta.*
        ta_fn = name[3:] if name.startswith("ta.") else name
        if ta_fn == "sma":
            return self.ta.sma(site_key, args[0], int(args[1]))
        if ta_fn == "ema":
            return self.ta.ema(site_key, args[0], int(args[1]))
        if ta_fn == "rma":
            return self.ta.rma(site_key, args[0], int(args[1]))
        if ta_fn == "wma":
            return self.ta.wma(site_key, args[0], int(args[1]))
        if ta_fn == "hma":
            return self.ta.hma(site_key, args[0], int(args[1]))
        if ta_fn == "vwma":
            return self.ta.vwma(site_key, args[0], env["volume"], int(args[1]))
        if ta_fn == "stdev":
            return self.ta.stdev(site_key, args[0], int(args[1]))
        if ta_fn == "highest":
            src = args[0] if len(args) > 1 else env["high"]
            ln = int(args[1] if len(args) > 1 else args[0])
            return self.ta.highest(site_key, src, ln)
        if ta_fn == "lowest":
            src = args[0] if len(args) > 1 else env["low"]
            ln = int(args[1] if len(args) > 1 else args[0])
            return self.ta.lowest(site_key, src, ln)
        if ta_fn == "change":
            return self.ta.change(site_key, args[0], int(args[1]) if len(args) > 1 else 1)
        if ta_fn == "tr":
            pc = self.series_env["close"].get(self.bar_idx, 1)
            return self.ta.tr(site_key, env["high"], env["low"], pc)
        if ta_fn == "atr":
            pc = self.series_env["close"].get(self.bar_idx, 1)
            return self.ta.atr(site_key, env["high"], env["low"], pc, int(args[0]))
        if ta_fn == "rsi":
            return self.ta.rsi(site_key, args[0], int(args[1]))
        if ta_fn == "macd":
            return self.ta.macd(site_key, args[0], int(args[1]), int(args[2]), int(args[3]))
        if ta_fn == "bb":
            return self.ta.bb(site_key, args[0], int(args[1]), float(args[2]))
        if ta_fn == "supertrend":
            pc = self.series_env["close"].get(self.bar_idx, 1)
            return self.ta.supertrend(site_key, float(args[0]), int(args[1]), env["high"], env["low"], env["close"], pc)
        if ta_fn == "stoch":
            return self.ta.stoch(site_key, args[0], args[1], args[2], int(args[3]))
        if ta_fn == "crossover":
            return self.ta.crossover(site_key, args[0], args[1])
        if ta_fn == "crossunder":
            return self.ta.crossunder(site_key, args[0], args[1])
        if ta_fn == "cross":
            return self.ta.cross(site_key, args[0], args[1])
        if ta_fn == "vwap":
            src = args[0] if args else env["hlc3"]
            day_key = int(self.bars[self.bar_idx]["time"]) // 86400
            return self.ta.vwap(site_key, src, env["volume"], day_key=day_key)
        if ta_fn == "cum":
            return self.ta.cum(site_key, args[0])
        if ta_fn == "pivothigh":
            src = args[0] if len(args) >= 3 else env["high"]
            lb = int(args[1] if len(args) >= 3 else args[0])
            rb = int(args[2] if len(args) >= 3 else args[1])
            return self.ta.pivothigh(site_key, src, lb, rb)
        if ta_fn == "pivotlow":
            src = args[0] if len(args) >= 3 else env["low"]
            lb = int(args[1] if len(args) >= 3 else args[0])
            rb = int(args[2] if len(args) >= 3 else args[1])
            return self.ta.pivotlow(site_key, src, lb, rb)
        if ta_fn == "valuewhen":
            return self.ta.valuewhen(site_key, args[0], args[1], int(args[2]) if len(args) > 2 else 0)
        if ta_fn == "barssince":
            return self.ta.barssince(site_key, args[0])
        if ta_fn == "roc":
            return self.ta.roc(site_key, args[0], int(args[1]))
        if ta_fn == "mom":
            return self.ta.mom(site_key, args[0], int(args[1]))
        if ta_or_math == "log":
            return None if is_na(args[0]) or args[0] <= 0 else math.log(args[0])
        if ta_or_math == "exp":
            return None if is_na(args[0]) else math.exp(args[0])
        if ta_or_math == "sign":
            return None if is_na(args[0]) else (1.0 if args[0] > 0 else (-1.0 if args[0] < 0 else 0.0))

        # Type casts / constructors (int, float, bool, string, color, line, box, label)
        if name in ("int", "float", "bool", "string", "color", "line", "box", "label"):
            v = args[0] if args else None
            if is_na(v):
                return None
            if name == "int":
                return int(v)
            if name == "float":
                return float(v)
            if name == "bool":
                return bool(v)
            if name == "string":
                return str(v)
            return v

        # Time / Session / Timeframe / Alert / Runtime helpers
        if name == "timestamp":
            if len(args) >= 6 and isinstance(args[0], str):
                yr, mo, dy, hr, mn = int(args[1]), int(args[2]), int(args[3]), int(args[4]), int(args[5])
                sc = int(args[6]) if len(args) > 6 else 0
                return int(dt.datetime(yr, mo, dy, hr, mn, sc, tzinfo=dt.timezone.utc).timestamp() * 1000)
            if len(args) >= 5:
                yr, mo, dy, hr, mn = int(args[0]), int(args[1]), int(args[2]), int(args[3]), int(args[4])
                sc = int(args[5]) if len(args) > 5 else 0
                return int(dt.datetime(yr, mo, dy, hr, mn, sc, tzinfo=dt.timezone.utc).timestamp() * 1000)
            return env["time"]
        if name == "time":
            ts_sec = int(env["time"] // 1000)
            sess = str(args[1]) if len(args) > 1 and args[1] else ""
            if sess and "-" in sess:
                rng = sess.split(":")[0]
                s_hm, e_hm = rng.split("-")[:2]
                sh, sm = int(s_hm[:2]), int(s_hm[2:4])
                eh, em = int(e_hm[:2]), int(e_hm[2:4])
                d = dt.datetime.fromtimestamp(ts_sec, tz=dt.timezone.utc)
                cur_m = d.hour * 60 + d.minute
                s_m = sh * 60 + sm
                e_m = eh * 60 + em
                in_sess = (s_m <= cur_m < e_m) if s_m <= e_m else (cur_m >= s_m or cur_m < e_m)
                return env["time"] if in_sess else None
            return env["time"]
        if name == "time_close":
            return env.get("time_close", env["time"])
        if name == "timeframe.in_seconds":
            tf_s = str(args[0]) if args else self.timeframe
            sec = _tf_to_seconds(tf_s)
            return 2592000 if sec == -1 else sec
        if name == "timeframe.change":
            tf_s = str(args[0]) if args else "D"
            sec = _tf_to_seconds(tf_s)
            ts_s = int(env["time"] // 1000)
            prev_ts = self.series_env.get("time", SeriesBuffer()).get(self.bar_idx, 1)
            if prev_ts is None:
                return True
            prev_s = int(prev_ts // 1000)
            if sec == -1:
                d1 = dt.datetime.fromtimestamp(ts_s, tz=dt.timezone.utc)
                d0 = dt.datetime.fromtimestamp(prev_s, tz=dt.timezone.utc)
                return (d1.year, d1.month) != (d0.year, d0.month)
            return (ts_s // max(1, sec)) != (prev_s // max(1, sec))
        if name in ("alert", "alertcondition", "plotcandle", "linefill.new"):
            return None
        if name == "runtime.error":
            raise PineRuntimeError(str(args[0] if args else "Runtime error"), call.line, call.col)
        if name in ("request.earnings", "request.dividends", "request.splits"):
            return None
        if name == "request.security_lower_tf":
            return [env["volume"] / 2.0, -env["volume"] / 2.0]

        # String helpers
        if name == "str.split":
            s_val = str(args[0] or "")
            sep = str(args[1]) if len(args) > 1 else ""
            return list(s_val) if sep == "" else s_val.split(sep)
        if name == "str.tonumber":
            try:
                return float(args[0])
            except Exception:
                return None

        # Extra math / array / ta functions
        if name == "math.log10":
            return None if is_na(args[0]) or args[0] <= 0 else math.log10(args[0])
        if name == "array.fill":
            if isinstance(args[0], list):
                v = args[1] if len(args) > 1 else None
                for k_i in range(len(args[0])):
                    args[0][k_i] = v
            return None
        if name in ("box.delete", "line.delete", "label.delete"):
            return None
        if name in ("box.get_top", "box.get_bottom", "box.get_right", "box.set_top", "box.set_bottom", "box.set_right", "box.set_rightbottom", "box.set_bgcolor", "box.set_extend", "box.set_text", "box.set_text_color", "box.set_text_size", "box.set_text_halign", "box.set_text_valign", "box.copy",
                    "line.set_xy1", "line.set_xy2", "line.set_x1", "line.set_x2", "line.set_y1", "line.set_y2", "line.set_color", "line.get_price",
                    "label.set_xy", "label.set_y", "label.set_x", "label.set_text", "label.set_textcolor"):
            obj = args[0] if args else None
            if name == "box.get_top":
                return obj.get("top", env["high"]) if isinstance(obj, dict) else env["high"]
            if name == "box.get_bottom":
                return obj.get("bottom", env["low"]) if isinstance(obj, dict) else env["low"]
            if name == "box.get_right":
                return obj.get("right", self.bar_idx) if isinstance(obj, dict) else self.bar_idx
            if name == "box.copy":
                return dict(obj) if isinstance(obj, dict) else {}
            if name == "box.set_top" and isinstance(obj, dict):
                obj["top"] = args[1]
            elif name == "box.set_bottom" and isinstance(obj, dict):
                obj["bottom"] = args[1]
            elif name == "box.set_right" and isinstance(obj, dict):
                obj["right"] = args[1]
            elif name == "box.set_rightbottom" and isinstance(obj, dict):
                obj["right"], obj["bottom"] = args[1], args[2]
            elif name == "box.set_bgcolor" and isinstance(obj, dict):
                obj["bgcolor"] = args[1]
            elif name == "line.set_x2" and isinstance(obj, dict):
                obj["x2"] = args[1]
            elif name == "line.set_y1" and isinstance(obj, dict):
                obj["y1"] = args[1]
            elif name == "line.set_y2" and isinstance(obj, dict):
                obj["y2"] = args[1]
            elif name == "line.set_xy1" and isinstance(obj, dict):
                obj["x1"], obj["y1"] = args[1], args[2]
            elif name == "line.set_xy2" and isinstance(obj, dict):
                obj["x2"], obj["y2"] = args[1], args[2]
            elif name == "line.set_color" and isinstance(obj, dict):
                obj["color"] = args[1]
            elif name == "line.get_price" and isinstance(obj, dict):
                return obj.get("y2", env["close"])
            elif name == "label.set_y" and isinstance(obj, dict):
                obj["y"] = args[1]
            elif name == "label.set_xy" and isinstance(obj, dict):
                obj["x"], obj["y"] = args[1], args[2]
            elif name == "label.set_text" and isinstance(obj, dict):
                obj["text"] = args[1]
            elif name == "label.set_textcolor" and isinstance(obj, dict):
                obj["textcolor"] = args[1]
            return None

        # External TradingView library shims (Traders_Reality_Lib & ZigZag)
        if name.startswith("trLib."):
            fn_m = name.split(".", 1)[1]
            if fn_m == "calcPvsra":
                vol_i, hi_i, lo_i, cl_i, op_i = float(nz(args[0], 0)), float(nz(args[1], 0)), float(nz(args[2], 0)), float(nz(args[3], 0)), float(nz(args[4], 0))
                av_v = self.ta.sma(f"{site_key}_av", vol_i, 10) or vol_i
                vs = vol_i * max(0.0, hi_i - lo_i)
                hvs = self.ta.highest(f"{site_key}_hvs", vs, 10) or vs
                is_bull = cl_i >= op_i
                col = args[6] if (is_bull and (vol_i >= av_v * 2 or vs >= hvs)) else (args[5] if (not is_bull and (vol_i >= av_v * 2 or vs >= hvs)) else (args[8] if (is_bull and vol_i >= av_v * 1.5) else (args[7] if (not is_bull and vol_i >= av_v * 1.5) else (args[10] if is_bull else args[9]))))
                return [col, 0, av_v, vs, hvs]
            if fn_m == "getPvsraFlagByColor":
                return 0
            return None
        if name.startswith("zigzag."):
            fn_m = name.split(".", 1)[1]
            if fn_m == "Settings.new":
                return {}
            if fn_m == "newInstance":
                return {"__zz__": True}
            return None

        if ta_fn == "tr":
            prev_c = self.series_env.get("close", SeriesBuffer()).get(self.bar_idx, 1)
            return self.ta.tr(site_key, env["high"], env["low"], prev_c)
        if ta_fn == "swma":
            return self.ta.swma(site_key, args[0])
        if ta_fn == "dev":
            return self.ta.dev(site_key, args[0], int(args[1]))
        if ta_fn == "variance":
            return self.ta.variance(site_key, args[0], int(args[1]))
        if ta_fn == "highestbars":
            src_hb = args[0] if len(args) > 1 else env["high"]
            ln_hb = int(args[1] if len(args) > 1 else args[0])
            return self.ta.highestbars(site_key, src_hb, ln_hb)
        if ta_fn == "lowestbars":
            src_lb = args[0] if len(args) > 1 else env["low"]
            ln_lb = int(args[1] if len(args) > 1 else args[0])
            return self.ta.lowestbars(site_key, src_lb, ln_lb)
        if ta_fn == "cum":
            return self.ta.cum(site_key, args[0])
        if ta_fn == "sar":
            return self.ta.sar(site_key, float(args[0]), float(args[1]), float(args[2]), env["high"], env["low"])
        if ta_fn == "pivot_point_levels":
            p = (env["high"] + env["low"] + env["close"]) / 3.0
            return [p, 2 * p - env["low"], 2 * p - env["high"], p + (env["high"] - env["low"]), p - (env["high"] - env["low"]), None, None, None, None, None, None]

        # OOP method call on object (e.g. arr.push(x), bx.set_right(i), mat.rows())
        if isinstance(call.callee, Member):
            recv_val = self._eval(call.callee.obj, env)
            m_attr = call.callee.attr
            if isinstance(recv_val, list):
                if m_attr == "push":
                    recv_val.append(args[0] if args else None)
                    return None
                if m_attr == "pop":
                    return recv_val.pop() if recv_val else None
                if m_attr == "shift":
                    return recv_val.pop(0) if recv_val else None
                if m_attr == "unshift":
                    recv_val.insert(0, args[0] if args else None)
                    return None
                if m_attr == "get":
                    idx_g = int(args[0])
                    return recv_val[idx_g] if 0 <= idx_g < len(recv_val) else None
                if m_attr == "set":
                    idx_s = int(args[0])
                    if 0 <= idx_s < len(recv_val):
                        recv_val[idx_s] = args[1]
                    return None
                if m_attr == "remove":
                    idx_r = int(args[0])
                    return recv_val.pop(idx_r) if 0 <= idx_r < len(recv_val) else None
                if m_attr == "size":
                    return len(recv_val)
                if m_attr == "sum":
                    return sum(x for x in recv_val if not is_na(x))
                if m_attr == "avg":
                    vs = [x for x in recv_val if not is_na(x)]
                    return sum(vs) / len(vs) if vs else None
                if m_attr == "includes":
                    return (args[0] in recv_val) if args else False
                if m_attr == "rows":
                    return len(recv_val)
                if m_attr == "columns":
                    return len(recv_val[0]) if recv_val and isinstance(recv_val[0], list) else 0
                if m_attr == "row":
                    r_i = int(args[0])
                    return recv_val[r_i] if 0 <= r_i < len(recv_val) else []
                if m_attr == "add_row":
                    row_arr = kw.get("array_id", args[-1] if args else [])
                    recv_val.append(row_arr)
                    return None
                if m_attr == "remove_row":
                    r_i = int(args[0])
                    return recv_val.pop(r_i) if 0 <= r_i < len(recv_val) else []
            if isinstance(recv_val, dict):
                if m_attr == "get_top":
                    return recv_val.get("top", env["high"])
                if m_attr == "get_bottom":
                    return recv_val.get("bottom", env["low"])
                if m_attr == "get_right":
                    return recv_val.get("right", self.bar_idx)
                if m_attr == "set_top":
                    recv_val["top"] = args[0]
                    return None
                if m_attr == "set_rightbottom":
                    recv_val["right"], recv_val["bottom"] = args[0], args[1]
                    return None
                if m_attr == "set_right":
                    recv_val["right"] = args[0]
                    return None
                if m_attr == "set_bgcolor":
                    recv_val["bgcolor"] = args[0]
                    return None
                if m_attr == "set_x2":
                    recv_val["x2"] = args[0]
                    return None
                if m_attr == "set_y1":
                    recv_val["y1"] = args[0]
                    return None
                if m_attr == "set_xy2":
                    recv_val["x2"], recv_val["y2"] = args[0], args[1]
                    return None
                if m_attr == "set_color":
                    recv_val["color"] = args[0]
                    return None
                if m_attr == "get_price":
                    return recv_val.get("y2", env["close"])
                if m_attr in ("update", "lastPivot"):
                    return None
                if m_attr in self.functions:
                    fn = self.functions[m_attr]
                    sub_env = dict(env)
                    if fn.params:
                        sub_env[fn.params[0][0]] = recv_val
                    self._call_stack.append(id(call))
                    try:
                        return self._exec_block(fn.body, sub_env)
                    finally:
                        self._call_stack.pop()

        raise PineRuntimeError(f"Unsupported or unknown function: '{name}'", call.line, call.col)


def run_pine_script(
    source: str,
    bars: list[dict],
    inputs: dict[str, Any] | None = None,
    fee_profile_id: str = "crypto_futures",
    symbol_loader: Callable[[str], list[dict]] | None = None,
    symbol: str = "CHART",
    timeframe: str = "",
    mintick: float | None = None,
) -> dict[str, Any]:
    try:
        return PineInterpreter(
            source, bars, inputs,
            fee_profile_id=fee_profile_id,
            symbol_loader=symbol_loader,
            symbol=symbol,
            timeframe=timeframe,
            mintick=mintick,
        ).run()
    except (PineSyntaxError, PineRuntimeError) as exc:
        return {
            "meta": {"title": "Pine Error", "shorttitle": "Error", "overlay": True, "version": 5},
            "inputs_schema": [],
            "plots": [],
            "hlines": [],
            "fills": [],
            "bgcolors": [],
            "barcolors": [],
            "shapes": [],
            "drawings": {"lines": [], "labels": [], "boxes": [], "tables": []},
            "strategy": None,
            "errors": [{"line": exc.line, "col": exc.col, "message": exc.message}],
        }
    except Exception as exc:
        return {
            "meta": {"title": "Pine Error", "shorttitle": "Error", "overlay": True, "version": 5},
            "inputs_schema": [],
            "plots": [],
            "hlines": [],
            "fills": [],
            "bgcolors": [],
            "barcolors": [],
            "shapes": [],
            "drawings": {"lines": [], "labels": [], "boxes": [], "tables": []},
            "strategy": None,
            "errors": [{"line": 1, "col": 1, "message": str(exc)}],
        }
