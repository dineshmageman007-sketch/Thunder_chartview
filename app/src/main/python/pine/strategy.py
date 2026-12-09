"""Pine Script strategy.* execution engine with compounding, gap-aware stops, and CoinDCX fees."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fees import calculate_trade_fees


class StrategyEngine:
    def __init__(
        self,
        fee_profile_id: str = "crypto_futures",
        initial_capital: float = 1000.0,
        leverage: float = 1.0,
        default_qty_type: str = "strategy.percent_of_equity",
        default_qty_value: float = 100.0,
        mintick: float = 0.01,
    ) -> None:
        self.fee_profile_id = fee_profile_id
        self.initial_capital = float(initial_capital)
        self.leverage = max(0.01, float(leverage))
        self.default_qty_type = default_qty_type
        self.default_qty_value = float(default_qty_value)
        self.mintick = max(1e-12, float(mintick))

        self.position_size = 0.0
        self.position_side: str | None = None
        self.entry_price = 0.0
        self.entry_bar = 0
        self.entry_id = ""
        self.entry_capital = 0.0
        self.entry_type = "Taker"
        self.trades: list[dict[str, Any]] = []
        self.net_profit = 0.0
        self.total_fees = 0.0
        self.exits: dict[str, dict[str, Any]] = {}

    @property
    def equity(self) -> float:
        return max(0.0, self.initial_capital + self.net_profit)

    def _compute_order_capital(self, price: float, qty: float | None) -> float:
        cur_eq = self.equity
        if cur_eq <= 0:
            return 0.0
        if qty is not None:
            # Explicit qty in strategy.entry is always in units/contracts
            return (max(0.0, float(qty)) * price) / self.leverage
        if self.default_qty_type == "strategy.percent_of_equity":
            return cur_eq * (max(0.0, self.default_qty_value) / 100.0)
        if self.default_qty_type == "strategy.cash":
            return min(cur_eq, max(0.0, self.default_qty_value))
        return (max(0.0, self.default_qty_value) * price) / self.leverage

    def entry(
        self,
        order_id: str,
        direction: str,
        bar_idx: int,
        price: float,
        qty: float | None = None,
        is_limit: bool = False,
    ) -> None:
        side = "Long" if str(direction).lower() in ("strategy.long", "long") else "Short"
        if self.position_side and self.position_side != side:
            self.close_all(bar_idx, price, comment=f"Flip to {order_id}", exit_type="Taker")
        if self.position_side is None:
            cap = self._compute_order_capital(float(price), qty)
            if cap <= 0:
                return
            self.position_side = side
            units = (cap * self.leverage) / max(float(price), 1e-9)
            self.position_size = units if side == "Long" else -units
            self.entry_price = float(price)
            self.entry_bar = bar_idx
            self.entry_id = order_id
            self.entry_capital = cap
            self.entry_type = "Maker" if is_limit else "Taker"

    def register_exit(
        self,
        exit_id: str,
        from_entry: str,
        limit: float | None = None,
        stop: float | None = None,
        profit: float | None = None,
        loss: float | None = None,
    ) -> None:
        tick = self.mintick
        if self.position_side == "Long":
            if limit is None and profit is not None:
                limit = self.entry_price + abs(float(profit)) * tick
            if stop is None and loss is not None:
                stop = self.entry_price - abs(float(loss)) * tick
        elif self.position_side == "Short":
            if limit is None and profit is not None:
                limit = self.entry_price - abs(float(profit)) * tick
            if stop is None and loss is not None:
                stop = self.entry_price + abs(float(loss)) * tick
        self.exits[exit_id] = {"from_entry": from_entry, "limit": limit, "stop": stop}

    def check_bar_exits(self, bar_idx: int, open_px: float, high: float, low: float) -> None:
        if self.position_side is None or not self.exits:
            return
        for ex_id, ex in list(self.exits.items()):
            if ex["from_entry"] and ex["from_entry"] != self.entry_id:
                continue
            lim = ex.get("limit")
            stp = ex.get("stop")
            if self.position_side == "Long":
                # Conservative: check Stop Loss first, and gap-through fills at open_px
                if stp is not None and low <= stp:
                    fill_px = open_px if open_px <= stp else stp
                    self.close_all(bar_idx, fill_px, comment=f"{ex_id} SL", exit_type="Taker")
                    return
                if lim is not None and high >= lim:
                    fill_px = open_px if open_px >= lim else lim
                    self.close_all(bar_idx, fill_px, comment=f"{ex_id} TP", exit_type="Maker")
                    return
            else:
                if stp is not None and high >= stp:
                    fill_px = open_px if open_px >= stp else stp
                    self.close_all(bar_idx, fill_px, comment=f"{ex_id} SL", exit_type="Taker")
                    return
                if lim is not None and low <= lim:
                    fill_px = open_px if open_px <= lim else lim
                    self.close_all(bar_idx, fill_px, comment=f"{ex_id} TP", exit_type="Maker")
                    return

    def close(self, order_id: str, bar_idx: int, price: float, comment: str = "Close") -> None:
        if self.position_side and (not order_id or order_id == self.entry_id):
            self.close_all(bar_idx, price, comment=comment, exit_type="Taker")

    def close_all(self, bar_idx: int, price: float, comment: str = "Close", exit_type: str = "Taker") -> None:
        if self.position_side is None:
            return
        fee_res = calculate_trade_fees(
            profile_id=self.fee_profile_id,
            side=self.position_side,
            capital=self.entry_capital,
            leverage=self.leverage,
            entry_price=self.entry_price,
            exit_price=float(price),
            exit_type=exit_type,
            entry_type=self.entry_type,
        )
        self.net_profit += fee_res["net_pl"]
        self.total_fees += fee_res["total_fees"]
        tp_px = None
        sl_px = None
        for ex in self.exits.values():
            if not ex.get("from_entry") or ex.get("from_entry") == self.entry_id:
                if ex.get("limit") is not None:
                    tp_px = float(ex["limit"])
                if ex.get("stop") is not None:
                    sl_px = float(ex["stop"])
        self.trades.append({
            "id": self.entry_id,
            "side": self.position_side,
            "entry_bar": self.entry_bar,
            "exit_bar": bar_idx,
            "entry_price": self.entry_price,
            "exit_price": float(price),
            "tp_price": tp_px,
            "sl_price": sl_px,
            "capital": self.entry_capital,
            "gross_pl": fee_res["gross_pl"],
            "fees": fee_res["total_fees"],
            "net_pl": fee_res["net_pl"],
            "net_pct": fee_res["net_pct"],
            "comment": comment,
        })
        self.position_side = None
        self.position_size = 0.0
        self.entry_price = 0.0
        self.entry_id = ""
        self.entry_capital = 0.0
        self.exits.clear()
        self.exits.clear()

    def summary(self, last_price: float | None = None, bars: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        wins = sum(1 for t in self.trades if t["net_pl"] > 0)
        losses = sum(1 for t in self.trades if t["net_pl"] <= 0)
        n = len(self.trades)
        open_pl = 0.0
        open_pos = None
        if self.position_side is not None and last_price is not None and self.entry_price > 0:
            dir_s = -1.0 if self.position_side == "Short" else 1.0
            margin = self.entry_capital * self.leverage
            open_pl = dir_s * (float(last_price) - self.entry_price) / self.entry_price * margin
            open_pos = {
                "side": self.position_side,
                "entry_price": self.entry_price,
                "current_price": float(last_price),
                "unrealized_pl": round(open_pl, 2),
            }
        total_eq = max(0.0, self.initial_capital + self.net_profit + open_pl)

        # TradingView-style analytics: gross profit/loss, profit factor, drawdown, long/short breakdown, equity curve
        gross_profit = sum(t["gross_pl"] for t in self.trades if t["gross_pl"] > 0)
        gross_loss = sum(abs(t["gross_pl"]) for t in self.trades if t["gross_pl"] < 0)
        profit_factor = round(gross_profit / gross_loss, 3) if gross_loss > 0 else (999.99 if gross_profit > 0 else 0.0)

        win_pls = [t["net_pl"] for t in self.trades if t["net_pl"] > 0]
        loss_pls = [t["net_pl"] for t in self.trades if t["net_pl"] <= 0]
        avg_win = round(sum(win_pls) / len(win_pls), 2) if win_pls else 0.0
        avg_loss = round(sum(loss_pls) / len(loss_pls), 2) if loss_pls else 0.0
        largest_win = round(max(win_pls), 2) if win_pls else 0.0
        largest_loss = round(min(loss_pls), 2) if loss_pls else 0.0

        max_cw = max_cl = cur_cw = cur_cl = 0
        for t in self.trades:
            if t["net_pl"] > 0:
                cur_cw += 1
                cur_cl = 0
                max_cw = max(max_cw, cur_cw)
            else:
                cur_cl += 1
                cur_cw = 0
                max_cl = max(max_cl, cur_cl)

        def _side_stats(side_name: str) -> dict[str, Any]:
            sub = [t for t in self.trades if t["side"] == side_name]
            sn = len(sub)
            sw = sum(1 for t in sub if t["net_pl"] > 0)
            sgp = sum(t["gross_pl"] for t in sub if t["gross_pl"] > 0)
            sgl = sum(abs(t["gross_pl"]) for t in sub if t["gross_pl"] < 0)
            snet = sum(t["net_pl"] for t in sub)
            return {
                "trades": sn,
                "wins": sw,
                "win_rate": round((sw / sn) * 100.0, 2) if sn else 0.0,
                "gross_profit": round(sgp, 2),
                "gross_loss": round(sgl, 2),
                "net_pl": round(snet, 2),
            }

        first_close = float(bars[0]["close"]) if bars else None
        last_close = float(bars[-1]["close"]) if bars else last_price
        bh_return = 0.0
        bh_pct = 0.0
        if first_close and last_close and first_close > 0:
            bh_pct = ((last_close - first_close) / first_close) * 100.0
            bh_return = self.initial_capital * (bh_pct / 100.0)

        t0_ts = int(bars[0]["time"]) if bars else 0
        equity_curve = [{
            "trade_no": 0,
            "bar_idx": 0,
            "time": t0_ts,
            "equity": round(self.initial_capital, 2),
            "cum_pnl": 0.0,
            "cum_pnl_pct": 0.0,
            "drawdown": 0.0,
            "drawdown_pct": 0.0,
            "buy_hold_pnl": 0.0,
        }]
        cum = 0.0
        peak_eq = self.initial_capital
        max_dd = 0.0
        max_dd_pct = 0.0
        enriched_trades: list[dict[str, Any]] = []
        for idx_t, t in enumerate(self.trades, start=1):
            cum += t["net_pl"]
            eq_now = max(0.0, self.initial_capital + cum)
            if eq_now > peak_eq:
                peak_eq = eq_now
            dd = max(0.0, peak_eq - eq_now)
            dd_pct = (dd / peak_eq * 100.0) if peak_eq > 0 else 0.0
            if dd > max_dd:
                max_dd = dd
            if dd_pct > max_dd_pct:
                max_dd_pct = dd_pct
            eb = t["entry_bar"]
            xb = t["exit_bar"]
            et = int(bars[eb]["time"]) if bars and 0 <= eb < len(bars) else 0
            xt = int(bars[xb]["time"]) if bars and 0 <= xb < len(bars) else 0
            bh_here = 0.0
            if first_close and first_close > 0 and bars and 0 <= xb < len(bars):
                bh_here = self.initial_capital * ((float(bars[xb]["close"]) - first_close) / first_close)
            t_copy = dict(t)
            t_copy["trade_no"] = idx_t
            t_copy["entry_time"] = et
            t_copy["exit_time"] = xt
            t_copy["cum_pnl"] = round(cum, 2)
            enriched_trades.append(t_copy)
            equity_curve.append({
                "trade_no": idx_t,
                "bar_idx": xb,
                "time": xt,
                "equity": round(eq_now, 2),
                "cum_pnl": round(cum, 2),
                "cum_pnl_pct": round((cum / self.initial_capital) * 100.0, 2) if self.initial_capital else 0.0,
                "drawdown": round(-dd, 2),
                "drawdown_pct": round(-dd_pct, 2),
                "buy_hold_pnl": round(bh_here, 2),
            })

        if open_pos is not None:
            eq_open = max(0.0, self.initial_capital + cum + open_pl)
            dd_open = max(0.0, peak_eq - eq_open)
            dd_open_pct = (dd_open / peak_eq * 100.0) if peak_eq > 0 else 0.0
            max_dd = max(max_dd, dd_open)
            max_dd_pct = max(max_dd_pct, dd_open_pct)

        return {
            "initial_capital": round(self.initial_capital, 2),
            "total_trades": n,
            "wins": wins,
            "losses": losses,
            "win_rate": round((wins / n) * 100.0, 2) if n else 0.0,
            "net_profit": round(self.net_profit + open_pl, 2),
            "net_profit_pct": round(((self.net_profit + open_pl) / self.initial_capital) * 100.0, 2) if self.initial_capital else 0.0,
            "realized_profit": round(self.net_profit, 2),
            "open_profit": round(open_pl, 2),
            "open_position": open_pos,
            "gross_profit": round(gross_profit, 2),
            "gross_loss": round(gross_loss, 2),
            "profit_factor": profit_factor,
            "expectancy": round(self.net_profit / n, 2) if n else 0.0,
            "avg_win": avg_win,
            "avg_loss": avg_loss,
            "largest_win": largest_win,
            "largest_loss": largest_loss,
            "max_consec_wins": max_cw,
            "max_consec_losses": max_cl,
            "max_drawdown": round(max_dd, 2),
            "max_drawdown_pct": round(max_dd_pct, 2),
            "buy_hold_return": round(bh_return, 2),
            "buy_hold_pct": round(bh_pct, 2),
            "long_stats": _side_stats("Long"),
            "short_stats": _side_stats("Short"),
            "equity_curve": equity_curve,
            "returns_pct": [round(t["net_pct"], 2) for t in self.trades],
            "total_fees": round(self.total_fees, 2),
            "equity": round(total_eq, 2),
            "leverage": self.leverage,
            "fee_profile": self.fee_profile_id,
            "trades": enriched_trades,
        }
