"""Android entrypoint for ChartView local HTTP + Pine Script engine."""

from __future__ import annotations

import os
import sys
from pathlib import Path

PY_DIR = Path(__file__).resolve().parent
if str(PY_DIR) not in sys.path:
    sys.path.insert(0, str(PY_DIR))

import server
from folder_watcher import FolderWatcher


def start_server(workspace_dir: str, port: int = 8765) -> None:
    ws_path = Path(workspace_dir).resolve()
    web_root = ws_path / "web"

    # Point ChartView's static root and workspace folders to Android internal storage
    server.ROOT_DIR = web_root
    server.BACKEND_DIR = ws_path
    server.STATE_FILE = ws_path / "workspace_state.json"
    server.PID_FILE = ws_path / "server.pid"
    server.PORT = int(port)

    watcher = FolderWatcher(ws_path)
    server.ChartViewHandler.watcher = watcher

    httpd = server.create_server("127.0.0.1", int(port))
    print(f"[ChartView-Android] Serving {web_root} on 127.0.0.1:{port}")
    httpd.serve_forever()
