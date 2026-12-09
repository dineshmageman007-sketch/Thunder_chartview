"""ChartView local HTTP server (Python stdlib, localhost-only)."""

from __future__ import annotations

import json
import mimetypes
import os
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

BACKEND_DIR = Path(__file__).resolve().parent
ROOT_DIR = BACKEND_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from binance_client import catchup_binance_tail, download_klines, fetch_derivatives_series, search_symbols
from fees import calculate_trade_fees, get_fee_profiles
from folder_watcher import FolderWatcher
from pine import run_pine_script
from sweep_runner import run_scenario_sweep, run_uploaded_js_sweep

HOST = "127.0.0.1"
_LAST_PING = time.time()
_BYE_AT: float | None = None
PORT = int(os.environ.get("CHARTVIEW_PORT", "8765"))
STATE_FILE = BACKEND_DIR / "workspace_state.json"
PID_FILE = BACKEND_DIR / "server.pid"

mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("application/json", ".json")


class ChartViewHandler(BaseHTTPRequestHandler):
    watcher = FolderWatcher(ROOT_DIR)

    def log_message(self, format: str, *args: Any) -> None:
        if sys.stderr is not None:
            sys.stderr.write(f"[ChartView] {self.address_string()} - {format % args}\n")

    def _send_json(self, payload: Any, status: int = HTTPStatus.OK) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_error(self, message: str, status: int = HTTPStatus.BAD_REQUEST) -> None:
        self._send_json({"ok": False, "error": message}, status=status)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _serve_static(self, rel_path: str) -> None:
        if rel_path in ("", "/"):
            target = ROOT_DIR / "index.html"
        else:
            clean = unquote(rel_path).lstrip("/")
            target = (ROOT_DIR / clean).resolve()
            if ROOT_DIR.resolve() not in target.parents:
                self._send_error("Forbidden", HTTPStatus.FORBIDDEN)
                return
            frontend_dir = (ROOT_DIR / "frontend").resolve()
            if target != (ROOT_DIR / "index.html").resolve() and frontend_dir not in target.parents:
                self._send_error("Forbidden", HTTPStatus.FORBIDDEN)
                return
        if not target.is_file():
            self._send_error("Not found", HTTPStatus.NOT_FOUND)
            return
        ext = target.suffix.lower()
        if ext in (".js", ".mjs"):
            mime = "application/javascript"
        elif ext == ".css":
            mime = "text/css"
        elif ext == ".html":
            mime = "text/html"
        elif ext == ".json":
            mime = "application/json"
        else:
            mime, _ = mimetypes.guess_type(str(target))
        data = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", f"{mime or 'application/octet-stream'}; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _check_origin_host(self) -> bool:
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        if host and host not in ("127.0.0.1", "localhost"):
            self._send_error("Forbidden Host", HTTPStatus.FORBIDDEN)
            return False
        origin = self.headers.get("Origin")
        if origin:
            o_host = urlparse(origin).hostname or ""
            if o_host.lower() not in ("127.0.0.1", "localhost"):
                self._send_error("Forbidden Origin", HTTPStatus.FORBIDDEN)
                return False
        return True

    def do_GET(self) -> None:
        if not self._check_origin_host():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path == "/api/health":
            self._send_json({"ok": True, "version": "0.4.0", "host": HOST, "port": PORT})
            return

        if path == "/api/workspace":
            data = self.watcher.scan_workspace()
            data["fee_profiles"] = get_fee_profiles()
            self._send_json({"ok": True, **data})
            return

        if path == "/api/pine/source":
            folder = qs.get("folder", ["pine"])[0]
            file_id = qs.get("id", [""])[0]
            base = self.watcher.indicators_dir if folder == "indicator" else self.watcher.pine_dir
            try:
                p = self.watcher._safe_resolve(base, file_id)
                if not p.is_file():
                    self._send_error("Script not found", HTTPStatus.NOT_FOUND)
                    return
                self._send_json({"ok": True, "id": p.name, "code": p.read_text(encoding="utf-8", errors="replace")})
            except ValueError as exc:
                self._send_error(str(exc), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/binance/derivatives":
            symbol = qs.get("symbol", ["BTCUSDT"])[0]
            metric = qs.get("metric", ["funding"])[0]
            period = qs.get("period", ["15m"])[0]
            symbol_id = qs.get("symbol_id", [""])[0]
            limit = int(qs.get("limit", ["500"])[0])
            bar_limit = int(qs.get("bar_limit", ["50000"])[0])
            resample_to = qs.get("resample", [None])[0]
            try:
                raw = fetch_derivatives_series(symbol=symbol, metric=metric, period=period, limit=limit)
                pts = raw["points"]
                if symbol_id:
                    bars = self.watcher.load_symbol_bars(symbol_id, limit=bar_limit, resample_to=resample_to)["bars"]
                    values = []
                    pi = 0
                    cur_val = None
                    for b in bars:
                        bt_sec = int(b["time"])
                        while pi < len(pts) and pts[pi]["time"] <= bt_sec:
                            cur_val = pts[pi]["value"]
                            pi += 1
                        values.append(cur_val)
                else:
                    values = [pt["value"] for pt in pts]
                hlines = [{"id": "hl_0", "price": raw["hline"], "title": "", "color": "#787b86", "linewidth": 1}] if raw["hline"] is not None else []
                self._send_json({
                    "ok": True,
                    "meta": {"title": raw["title"], "shorttitle": raw["shorttitle"], "overlay": False},
                    "inputs_schema": [],
                    "plots": [{"id": f"deriv_{metric}", "title": raw["shorttitle"], "values": values, "colors": [], "color": raw["color"], "linewidth": 2, "style": raw["style"]}],
                    "hlines": hlines,
                    "fills": [],
                    "bgcolors": [],
                    "barcolors": [],
                    "shapes": [],
                    "errors": [],
                })
            except ValueError as exc:
                self._send_error(str(exc), HTTPStatus.BAD_REQUEST)
            except Exception as exc:
                self._send_error(f"Binance derivatives fetch failed: {exc}", HTTPStatus.BAD_GATEWAY)
            return

        if path == "/api/binance/search":
            market = qs.get("market", ["usdm"])[0]
            q = qs.get("q", [""])[0]
            limit = int(qs.get("limit", ["30"])[0])
            try:
                results = search_symbols(market=market, query=q, limit=limit)
                self._send_json({"ok": True, "results": results})
            except Exception as exc:
                self._send_error(f"Binance search failed: {exc}", HTTPStatus.BAD_GATEWAY)
            return

        if path.startswith("/api/symbols/") and path.endswith("/bars"):
            symbol_id = unquote(path[len("/api/symbols/"):-len("/bars")])
            limit = int(qs.get("limit", ["0"])[0])
            resample_to = qs.get("resample", [None])[0]
            try:
                result = self.watcher.load_symbol_bars(symbol_id, limit=limit, resample_to=resample_to)
                self._send_json({"ok": True, **result})
            except FileNotFoundError as exc:
                self._send_error(str(exc), HTTPStatus.NOT_FOUND)
            except ValueError as exc:
                self._send_error(str(exc), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/workspace/state":
            if STATE_FILE.is_file():
                try:
                    state = json.loads(STATE_FILE.read_text(encoding="utf-8"))
                except Exception:
                    state = {}
            else:
                state = {}
            self._send_json({"ok": True, "state": state})
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        if not self._check_origin_host():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            body = self._read_json_body()
        except Exception as exc:
            self._send_error(f"Invalid JSON body: {exc}", HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/pine/run":
            try:
                symbol_id = str(body["symbol_id"])
                limit = int(body.get("limit", 0))
                resample_to = body.get("resample")
                loaded = self.watcher.load_symbol_bars(symbol_id, limit=limit, resample_to=resample_to)
                bars = list(loaded["bars"])
                sym_meta = loaded.get("meta", {})
                max_ts = body.get("max_ts")
                live_bars = body.get("live_bars")
                if max_ts is None and isinstance(live_bars, list) and live_bars:
                    by_ts = {int(b["time"]): b for b in bars}
                    for lb in live_bars:
                        if isinstance(lb, dict) and "time" in lb:
                            by_ts[int(lb["time"])] = {
                                "time": int(lb["time"]),
                                "open": float(lb["open"]),
                                "high": float(lb["high"]),
                                "low": float(lb["low"]),
                                "close": float(lb["close"]),
                                "volume": float(lb.get("volume", 0.0)),
                            }
                    bars = [by_ts[t] for t in sorted(by_ts.keys())]
                    if limit > 0 and len(bars) > limit:
                        bars = bars[-limit:]
                if max_ts is not None:
                    mts = int(max_ts)
                    bars = [b for b in bars if int(b["time"]) <= mts]
                code = body.get("code")
                if code is None:
                    folder = body.get("folder", "pine")
                    file_id = str(body["id"])
                    base = self.watcher.indicators_dir if folder == "indicator" else self.watcher.pine_dir
                    p = self.watcher._safe_resolve(base, file_id)
                    code = p.read_text(encoding="utf-8", errors="replace")
                def _ext_loader(sym_name: str):
                    clean_sym = sym_name.split(":")[-1].replace(".P", "").upper()
                    for item in self.watcher.scan_workspace()["symbols"]:
                        if item["symbol"].upper() == clean_sym:
                            return self.watcher.load_symbol_bars(item["id"], limit=limit)["bars"]
                    return []
                result = run_pine_script(
                    code, bars, body.get("inputs") or {},
                    fee_profile_id=str(body.get("fee_profile", "crypto_futures")),
                    symbol_loader=_ext_loader,
                    symbol=str(sym_meta.get("symbol", "CHART")),
                    timeframe=str(sym_meta.get("timeframe", "")),
                )
                self._send_json({"ok": True, **result})
            except Exception as exc:
                self._send_error(str(exc), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/sweep/run":
            try:
                symbol_id = str(body["symbol_id"])
                limit = int(body.get("limit", 0))
                loaded = self.watcher.load_symbol_bars(symbol_id, limit=limit)
                sym = loaded.get("meta", {}).get("symbol", symbol_id)
                res = run_scenario_sweep(
                    loaded["bars"],
                    symbol=str(sym),
                    fee_profile_id=str(body.get("fee_profile", "crypto_futures")),
                    entry_maker=bool(body.get("entry_maker", True)),
                )
                self._send_json({"ok": True, **res})
            except Exception as exc:
                self._send_error(str(exc), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/sweep/run_js":
            try:
                js_code = str(body.get("code", ""))
                extra = ["--taker-entry"] if body.get("taker_entry") else []
                res = run_uploaded_js_sweep(js_code, self.watcher.symbols_dir, extra_args=extra)
                self._send_json({"ok": True, **res})
            except Exception as exc:
                self._send_error(str(exc), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/pine/save":
            try:
                fname = str(body["filename"]).strip()
                if not fname.endswith(".pine"):
                    fname += ".pine"
                p = self.watcher._safe_resolve(self.watcher.pine_dir, fname)
                p.write_text(str(body.get("code", "")), encoding="utf-8")
                self._send_json({"ok": True, "id": p.name})
            except Exception as exc:
                self._send_error(str(exc), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/binance/catchup":
            try:
                symbol_id = str(body["symbol_id"])
                res = catchup_binance_tail(self.watcher.symbols_dir, symbol_id)
                if res.get("updated"):
                    sym_path = str((self.watcher.symbols_dir / symbol_id).resolve())
                    for k in [k for k in self.watcher._RESAMPLE_CACHE if k[0] == sym_path]:
                        self.watcher._RESAMPLE_CACHE.pop(k, None)
                self._send_json({"ok": True, **res})
            except FileNotFoundError as exc:
                self._send_error(str(exc), HTTPStatus.NOT_FOUND)
            except Exception as exc:
                self._send_error(f"Binance catchup failed: {exc}", HTTPStatus.BAD_GATEWAY)
            return

        if path == "/api/binance/download":
            try:
                res = download_klines(
                    market=str(body.get("market", "usdm")),
                    symbol=str(body["symbol"]),
                    interval=str(body.get("interval", "15m")),
                    symbols_dir=self.watcher.symbols_dir,
                    total_bars=int(body.get("bars", 1500)),
                )
                self._send_json({"ok": True, **res})
            except ValueError as exc:
                self._send_error(str(exc), HTTPStatus.BAD_REQUEST)
            except Exception as exc:
                self._send_error(f"Binance download failed: {exc}", HTTPStatus.BAD_GATEWAY)
            return

        if path == "/api/fees/calc":
            try:
                res = calculate_trade_fees(
                    profile_id=str(body.get("profile_id", "crypto_futures")),
                    side=str(body.get("side", "Long")),
                    capital=float(body.get("capital", 1000.0)),
                    leverage=float(body.get("leverage", 5.0)),
                    entry_price=float(body["entry_price"]),
                    exit_price=float(body["exit_price"]),
                    exit_type=str(body.get("exit_type", "Auto")),
                    funding=float(body.get("funding", 0.0)),
                )
                self._send_json({"ok": True, "result": res})
            except Exception as exc:
                self._send_error(str(exc), HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/ping":
            global _LAST_PING, _BYE_AT
            _LAST_PING = time.time()
            _BYE_AT = None
            self._send_json({"ok": True})
            return

        if path == "/api/bye":
            _BYE_AT = time.time()
            self._send_json({"ok": True})
            return

        if path == "/api/workspace/state":
            STATE_FILE.write_text(json.dumps(body.get("state", {}), indent=2), encoding="utf-8")
            self._send_json({"ok": True})
            return

        self._send_error("Unknown endpoint", HTTPStatus.NOT_FOUND)


def create_server(host: str = HOST, port: int = PORT) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((host, port), ChartViewHandler)


def main() -> None:
    global _LAST_PING
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(BACKEND_DIR / "server.log", "a", encoding="utf-8")
    _LAST_PING = time.time()
    PID_FILE.write_text(str(os.getpid()), encoding="utf-8")
    server = create_server(HOST, PORT)

    def _watchdog() -> None:
        while True:
            time.sleep(1.0)
            now = time.time()
            if _BYE_AT is not None and (now - _BYE_AT) >= 3.0 and _LAST_PING < _BYE_AT:
                server.shutdown()
                return
            if (now - _LAST_PING) >= 180.0:
                server.shutdown()
                return

    threading.Thread(target=_watchdog, daemon=True).start()
    print(f"ChartView running at http://{HOST}:{PORT} (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        try:
            if PID_FILE.is_file():
                PID_FILE.unlink()
        except Exception:
            pass


if __name__ == "__main__":
    main()
