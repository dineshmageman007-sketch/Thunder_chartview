/** TradingView-style Collapsible Strategy Tester Bottom Drawer */

import { escHtml } from "./api.js";

export function buildStrategyCsv(trades) {
  const headers = [
    "Trade #", "Side", "Entry Time", "Exit Time",
    "Entry Price", "Exit Price", "Capital",
    "Gross PnL", "Fees", "Net PnL", "Net %", "Cum PnL", "Comment",
  ];
  const escCsv = (v) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const fmtTs = (ts) => (ts ? new Date(ts * 1000).toISOString().replace("T", " ").slice(0, 19) : "");
  const rows = [headers.join(",")];
  for (const t of trades || []) {
    rows.push([
      t.trade_no ?? "",
      t.side ?? "",
      fmtTs(t.entry_time),
      fmtTs(t.exit_time),
      t.entry_price ?? "",
      t.exit_price ?? "",
      t.capital ?? "",
      t.gross_pl ?? "",
      t.fees ?? "",
      t.net_pl ?? "",
      t.net_pct ?? "",
      t.cum_pnl ?? "",
      t.comment ?? "",
    ].map(escCsv).join(","));
  }
  return rows.join("\n");
}

function fmtMoney(v) {
  const n = Number(v || 0);
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`;
}

function fmtNum(v, d = 2) {
  return Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

function fmtTimeShort(ts) {
  if (!ts) return "-";
  const d = new Date(ts * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd} ${hh}:${mi}`;
}

export class StrategyTesterPanel {
  constructor() {
    this.drawer = document.getElementById("strategy-drawer");
    this.titleEl = document.getElementById("st-title");
    this.bodyEl = document.getElementById("st-body");
    this.toggleBtn = document.getElementById("btn-strategy-tester");
    this.activeTab = "overview";
    this.strategyTitle = "No Strategy Active";
    this.data = null;
    this._bind();
  }

  _bind() {
    if (this.toggleBtn) {
      this.toggleBtn.onclick = () => this.toggle();
    }
    const closeBtn = document.getElementById("st-close");
    if (closeBtn) closeBtn.onclick = () => this.close();

    document.querySelectorAll("[data-st-tab]").forEach((btn) => {
      btn.onclick = () => {
        this.activeTab = btn.dataset.stTab;
        document.querySelectorAll("[data-st-tab]").forEach((b) => b.classList.toggle("active", b === btn));
        this.render();
      };
    });

    const csvBtn = document.getElementById("st-export-csv");
    if (csvBtn) {
      csvBtn.onclick = () => {
        if (!this.data || !this.data.trades) return;
        const csv = buildStrategyCsv(this.data.trades);
        const fname = `${(this.strategyTitle || "strategy").replace(/[^a-z0-9_-]+/gi, "_")}_trades.csv`;
        if (window.AndroidBridge && window.AndroidBridge.saveDownloadFile) {
          const b64 = btoa(unescape(encodeURIComponent(csv)));
          window.AndroidBridge.saveDownloadFile(fname, "text/csv", b64);
          return;
        }
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = fname;
        a.click();
        URL.revokeObjectURL(url);
      };
    }
    const resizer = document.getElementById("st-resizer");
    if (resizer && this.drawer) {
      resizer.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const startY = e.clientY;
        const startH = this.drawer.getBoundingClientRect().height;
        const onMove = (ev) => {
          const nextH = Math.max(120, Math.min(window.innerHeight * 0.78, startH + (startY - ev.clientY)));
          this.drawer.style.height = `${nextH}px`;
          if (this._resRaf) return;
          this._resRaf = requestAnimationFrame(() => {
            this._resRaf = 0;
            if (this.activeTab === "overview") this._drawEquityCanvas();
            else if (this.activeTab === "trades_analysis") { this._drawDonutCanvas(); this._drawHistCanvas(); }
          });
        };
        const onUp = () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    }
  }

  open() {
    if (!this.drawer) return;
    this.drawer.classList.remove("hidden");
    if (this.toggleBtn) this.toggleBtn.classList.add("active");
    this.render();
    window.dispatchEvent(new Event("resize"));
  }

  close() {
    if (!this.drawer) return;
    this.drawer.classList.add("hidden");
    if (this.toggleBtn) this.toggleBtn.classList.remove("active");
    window.dispatchEvent(new Event("resize"));
  }

  toggle() {
    if (!this.drawer) return;
    if (this.drawer.classList.contains("hidden")) this.open();
    else this.close();
  }

  setStrategy(title, strategySummary, autoOpen = false) {
    this.strategyTitle = title || "Pine Strategy";
    this.data = strategySummary || null;
    const sig = this.data ? `${this.strategyTitle}|${this.data.total_trades}|${this.data.realized_profit}|${this.data.open_profit}` : "none";
    if (this.titleEl) {
      const tag = this.data ? ` · ${this.data.total_trades} trades · ${fmtMoney(this.data.net_profit)}` : "";
      this.titleEl.textContent = `${this.strategyTitle}${tag}`;
    }
    if (this.toggleBtn) {
      this.toggleBtn.classList.toggle("has-data", !!this.data);
    }
    if (autoOpen && this.data) {
      this._lastSig = sig;
      this.open();
    } else if (this.drawer && !this.drawer.classList.contains("hidden") && sig !== this._lastSig) {
      this._lastSig = sig;
      this.render();
    } else {
      this._lastSig = sig;
    }
  }

  render() {
    if (!this.bodyEl) return;
    if (!this.data) {
      this.bodyEl.innerHTML = `<div class="st-empty muted">Run a Pine Script with <code>strategy(...)</code> (for example <code>EMA_Crossover_Example.pine</code>) to inspect Equity Curve, Drawdown, Performance, and Trades.</div>`;
      return;
    }

    if (this.activeTab === "overview") this._renderOverview();
    else if (this.activeTab === "performance") this._renderPerformance();
    else if (this.activeTab === "trades_analysis") this._renderTradesAnalysis();
    else if (this.activeTab === "list_of_trades") this._renderTradesList();
  }

  _renderOverview() {
    const s = this.data;
    const pnlCls = s.net_profit >= 0 ? "up" : "dn";
    const bhCls = s.buy_hold_return >= 0 ? "up" : "dn";
    this.bodyEl.innerHTML = `
      <div class="st-kpi-grid">
        <div class="st-kpi"><div class="st-kpi-lbl">Total P&amp;L</div><div class="st-kpi-val ${pnlCls}">${fmtMoney(s.net_profit)}</div><div class="st-kpi-sub ${pnlCls}">${s.net_profit_pct >= 0 ? "+" : ""}${fmtNum(s.net_profit_pct)}%</div></div>
        <div class="st-kpi"><div class="st-kpi-lbl">Max Drawdown</div><div class="st-kpi-val dn">-${fmtNum(s.max_drawdown)} USDT</div><div class="st-kpi-sub dn">-${fmtNum(s.max_drawdown_pct)}%</div></div>
        <div class="st-kpi"><div class="st-kpi-lbl">Total Trades</div><div class="st-kpi-val">${s.total_trades}</div><div class="st-kpi-sub muted">${s.wins}W / ${s.losses}L</div></div>
        <div class="st-kpi"><div class="st-kpi-lbl">Profitable Trades</div><div class="st-kpi-val">${fmtNum(s.win_rate)}%</div><div class="st-kpi-sub muted">${s.wins}/${s.total_trades}</div></div>
        <div class="st-kpi"><div class="st-kpi-lbl">Profit Factor</div><div class="st-kpi-val">${fmtNum(s.profit_factor, 3)}</div><div class="st-kpi-sub muted">Exp: ${fmtNum(s.expectancy)} USDT</div></div>
        <div class="st-kpi"><div class="st-kpi-lbl">Buy &amp; Hold</div><div class="st-kpi-val ${bhCls}">${fmtMoney(s.buy_hold_return)}</div><div class="st-kpi-sub ${bhCls}">${s.buy_hold_pct >= 0 ? "+" : ""}${fmtNum(s.buy_hold_pct)}%</div></div>
      </div>
      <div class="st-chart-box">
        <div class="st-chart-hdr">
          <span>Cumulative P&amp;L (<span class="up">Strategy</span> vs <span style="color:#ff9800">Buy &amp; Hold</span>) &amp; Drawdown</span>
          <span class="muted">Initial Capital: ${fmtNum(s.initial_capital)} USDT · Leverage: ${s.leverage}x · Equity: ${fmtNum(s.equity)} USDT</span>
        </div>
        <canvas id="st-equity-canvas" class="st-canvas"></canvas>
      </div>
    `;
    requestAnimationFrame(() => this._drawEquityCanvas());
  }

  _drawEquityCanvas() {
    const canvas = document.getElementById("st-equity-canvas");
    if (!canvas || !this.data) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(300, Math.floor(rect.width));
    const h = Math.max(140, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.fillStyle = "#0b0e14";
    ctx.fillRect(0, 0, w, h);

    const curve = this.data.equity_curve || [];
    if (curve.length < 2) {
      ctx.fillStyle = "#787b86";
      ctx.font = "12px sans-serif";
      ctx.fillText("Not enough closed trades to plot equity curve.", 16, h / 2);
      return;
    }

    const padL = 58, padR = 14, padT = 10, padB = 18;
    const plotW = w - padL - padR;
    const eqH = Math.floor((h - padT - padB) * 0.68);
    const ddTop = padT + eqH + 10;
    const ddH = Math.max(28, h - ddTop - padB);

    const vals = curve.flatMap((p) => [p.cum_pnl, p.buy_hold_pnl, 0]);
    const minY = Math.min(...vals);
    const maxY = Math.max(...vals);
    const spanY = Math.max(maxY - minY, 1);

    const xOf = (i) => padL + (i / (curve.length - 1)) * plotW;
    const yOf = (v) => padT + eqH - ((v - minY) / spanY) * eqH;

    // Zero baseline
    const zy = yOf(0);
    ctx.strokeStyle = "#2a2e39";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(padL, zy); ctx.lineTo(w - padR, zy);
    ctx.stroke();
    ctx.setLineDash([]);

    // Buy & Hold dashed line
    ctx.strokeStyle = "#ff9800";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    curve.forEach((p, i) => (i === 0 ? ctx.moveTo(xOf(i), yOf(p.buy_hold_pnl)) : ctx.lineTo(xOf(i), yOf(p.buy_hold_pnl))));
    ctx.stroke();
    ctx.setLineDash([]);

    // Strategy Cumulative PnL line + fill
    ctx.beginPath();
    curve.forEach((p, i) => (i === 0 ? ctx.moveTo(xOf(i), yOf(p.cum_pnl)) : ctx.lineTo(xOf(i), yOf(p.cum_pnl))));
    const lastPnl = curve[curve.length - 1].cum_pnl;
    ctx.strokeStyle = lastPnl >= 0 ? "#089981" : "#f23645";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.lineTo(xOf(curve.length - 1), zy);
    ctx.lineTo(xOf(0), zy);
    ctx.closePath();
    ctx.fillStyle = lastPnl >= 0 ? "rgba(8,153,129,0.16)" : "rgba(242,54,69,0.16)";
    ctx.fill();

    // Drawdown bars
    const maxDd = Math.max(1, ...curve.map((p) => Math.abs(p.drawdown)));
    const bw = Math.max(2, plotW / curve.length * 0.7);
    ctx.fillStyle = "rgba(242,54,69,0.65)";
    curve.forEach((p, i) => {
      const bh = (Math.abs(p.drawdown) / maxDd) * ddH;
      if (bh > 0.5) ctx.fillRect(xOf(i) - bw / 2, ddTop, bw, bh);
    });

    // Y-axis labels
    ctx.fillStyle = "#787b86";
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.fillText(fmtNum(maxY, 1), padL - 6, padT + 8);
    ctx.fillText(fmtNum(minY, 1), padL - 6, padT + eqH);
    ctx.fillText(`-${fmtNum(maxDd, 1)}`, padL - 6, ddTop + ddH);
  }

  _renderPerformance() {
    const s = this.data;
    const L = s.long_stats || { trades: 0, wins: 0, win_rate: 0, gross_profit: 0, gross_loss: 0, net_pl: 0 };
    const S = s.short_stats || { trades: 0, wins: 0, win_rate: 0, gross_profit: 0, gross_loss: 0, net_pl: 0 };
    const maxMag = Math.max(1, Math.abs(s.gross_profit), Math.abs(s.gross_loss), Math.abs(s.net_profit));
    const barRow = (lbl, val, cls) => {
      const pct = Math.min(100, (Math.abs(val) / maxMag) * 100);
      return `
        <div class="st-bar-row">
          <span class="st-bar-lbl">${lbl}</span>
          <div class="st-bar-track"><div class="st-bar-fill ${cls}" style="width:${pct}%"></div></div>
          <span class="st-bar-val ${cls}">${fmtMoney(val)}</span>
        </div>
      `;
    };
    this.bodyEl.innerHTML = `
      <div class="st-perf-grid">
        <div class="st-card">
          <h4>Summary Breakdown</h4>
          ${barRow("Net Profit", s.net_profit, s.net_profit >= 0 ? "up" : "dn")}
          ${barRow("Gross Profit", s.gross_profit, "up")}
          ${barRow("Gross Loss", -s.gross_loss, "dn")}
          ${barRow("Commission &amp; GST", s.total_fees, "dn")}
          <div class="st-kv-list">
            <div><span class="muted">Profit Factor</span><b>${fmtNum(s.profit_factor, 3)}</b></div>
            <div><span class="muted">Expectancy / Trade</span><b>${fmtMoney(s.expectancy)}</b></div>
            <div><span class="muted">Open P&amp;L</span><b class="${s.open_profit >= 0 ? "up" : "dn"}">${fmtMoney(s.open_profit)}</b></div>
            <div><span class="muted">Fee Profile</span><b>${escHtml(s.fee_profile)}</b></div>
          </div>
        </div>
        <div class="st-card">
          <h4>Long vs Short Performance</h4>
          <table class="st-mini-tbl">
            <thead><tr><th>Metric</th><th class="up">Long</th><th class="dn">Short</th></tr></thead>
            <tbody>
              <tr><td>Trades</td><td>${L.trades} (${L.wins}W)</td><td>${S.trades} (${S.wins}W)</td></tr>
              <tr><td>Win Rate</td><td>${fmtNum(L.win_rate)}%</td><td>${fmtNum(S.win_rate)}%</td></tr>
              <tr><td>Gross Profit</td><td class="up">${fmtMoney(L.gross_profit)}</td><td class="up">${fmtMoney(S.gross_profit)}</td></tr>
              <tr><td>Gross Loss</td><td class="dn">-${fmtNum(L.gross_loss)} USDT</td><td class="dn">-${fmtNum(S.gross_loss)} USDT</td></tr>
              <tr><td>Net P&amp;L</td><td class="${L.net_pl >= 0 ? "up" : "dn"}">${fmtMoney(L.net_pl)}</td><td class="${S.net_pl >= 0 ? "up" : "dn"}">${fmtMoney(S.net_pl)}</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  _renderTradesAnalysis() {
    const s = this.data;
    this.bodyEl.innerHTML = `
      <div class="st-ta-grid">
        <div class="st-card">
          <h4>Trade Statistics</h4>
          <div class="st-kv-list">
            <div><span class="muted">Total Closed Trades</span><b>${s.total_trades}</b></div>
            <div><span class="muted">Winning / Losing</span><b><span class="up">${s.wins}</span> / <span class="dn">${s.losses}</span></b></div>
            <div><span class="muted">Avg Winning Trade</span><b class="up">${fmtMoney(s.avg_win)}</b></div>
            <div><span class="muted">Avg Losing Trade</span><b class="dn">${fmtMoney(s.avg_loss)}</b></div>
            <div><span class="muted">Largest Win</span><b class="up">${fmtMoney(s.largest_win)}</b></div>
            <div><span class="muted">Largest Loss</span><b class="dn">${fmtMoney(s.largest_loss)}</b></div>
            <div><span class="muted">Max Consec. Wins</span><b>${s.max_consec_wins}</b></div>
            <div><span class="muted">Max Consec. Losses</span><b>${s.max_consec_losses}</b></div>
          </div>
        </div>
        <div class="st-card">
          <h4>Win / Loss Ratio</h4>
          <canvas id="st-donut-canvas" class="st-canvas-sm"></canvas>
        </div>
        <div class="st-card">
          <h4>Returns Distribution (%)</h4>
          <canvas id="st-hist-canvas" class="st-canvas-sm"></canvas>
        </div>
      </div>
    `;
    requestAnimationFrame(() => {
      this._drawDonutCanvas();
      this._drawHistCanvas();
    });
  }

  _drawDonutCanvas() {
    const canvas = document.getElementById("st-donut-canvas");
    if (!canvas || !this.data) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(180, Math.floor(rect.width));
    const h = Math.max(140, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);

    const wins = this.data.wins || 0;
    const losses = this.data.losses || 0;
    const total = Math.max(1, wins + losses);
    const cx = w / 2, cy = h / 2;
    const rad = Math.min(w, h) * 0.36;
    const winAngle = (wins / total) * Math.PI * 2;

    ctx.lineWidth = 16;
    ctx.strokeStyle = "#f23645";
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.stroke();

    if (wins > 0) {
      ctx.strokeStyle = "#089981";
      ctx.beginPath();
      ctx.arc(cx, cy, rad, -Math.PI / 2, -Math.PI / 2 + winAngle);
      ctx.stroke();
    }

    ctx.fillStyle = "#d1d4dc";
    ctx.font = "bold 14px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`${fmtNum(this.data.win_rate, 1)}%`, cx, cy - 6);
    ctx.fillStyle = "#787b86";
    ctx.font = "10px sans-serif";
    ctx.fillText(`${wins}W / ${losses}L`, cx, cy + 10);
  }

  _drawHistCanvas() {
    const canvas = document.getElementById("st-hist-canvas");
    if (!canvas || !this.data) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(200, Math.floor(rect.width));
    const h = Math.max(140, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);

    const rets = this.data.returns_pct || [];
    if (!rets.length) {
      ctx.fillStyle = "#787b86";
      ctx.font = "11px sans-serif";
      ctx.fillText("No closed trades.", 16, h / 2);
      return;
    }
    const minR = Math.min(...rets, -1);
    const maxR = Math.max(...rets, 1);
    const bins = 10;
    const span = Math.max(maxR - minR, 0.5);
    const counts = new Array(bins).fill(0);
    for (const r of rets) {
      const idx = Math.min(bins - 1, Math.max(0, Math.floor(((r - minR) / span) * bins)));
      counts[idx]++;
    }
    const maxC = Math.max(1, ...counts);
    const padX = 12, padB = 18, padT = 10;
    const bw = (w - padX * 2) / bins;
    for (let i = 0; i < bins; i++) {
      const bh = (counts[i] / maxC) * (h - padB - padT);
      const midVal = minR + ((i + 0.5) / bins) * span;
      ctx.fillStyle = midVal >= 0 ? "rgba(8,153,129,0.75)" : "rgba(242,54,69,0.75)";
      ctx.fillRect(padX + i * bw + 2, h - padB - bh, Math.max(2, bw - 4), bh);
    }
    ctx.fillStyle = "#787b86";
    ctx.font = "9px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.fillText(`${fmtNum(minR, 1)}%`, padX, h - 4);
    ctx.textAlign = "right";
    ctx.fillText(`${fmtNum(maxR, 1)}%`, w - padX, h - 4);
  }

  _renderTradesList(showAll = false) {
    const allTrades = (this.data.trades || []).slice().reverse();
    if (!allTrades.length) {
      this.bodyEl.innerHTML = `<div class="st-empty muted">No closed trades yet.</div>`;
      return;
    }
    const limit = showAll ? allTrades.length : 300;
    const trades = allTrades.slice(0, limit);
    const rows = trades.map((t) => {
      const sideCls = t.side === "Long" ? "up" : "dn";
      const netCls = t.net_pl >= 0 ? "up" : "dn";
      return `
        <tr>
          <td>#${t.trade_no}</td>
          <td class="${sideCls}">${escHtml(t.side)}</td>
          <td>${fmtTimeShort(t.entry_time)}</td>
          <td>${fmtTimeShort(t.exit_time)}</td>
          <td>${fmtNum(t.entry_price, 2)}</td>
          <td>${fmtNum(t.exit_price, 2)}</td>
          <td>${fmtNum(t.capital, 2)}</td>
          <td>${fmtNum(t.gross_pl, 2)}</td>
          <td class="dn">${fmtNum(t.fees, 2)}</td>
          <td class="${netCls}">${t.net_pl >= 0 ? "+" : ""}${fmtNum(t.net_pl, 2)}</td>
          <td class="${netCls}">${t.net_pct >= 0 ? "+" : ""}${fmtNum(t.net_pct, 2)}%</td>
          <td>${fmtNum(t.cum_pnl, 2)}</td>
          <td class="muted">${escHtml(t.comment || "")}</td>
        </tr>
      `;
    }).join("");
    this.bodyEl.innerHTML = `
      <div class="st-table-wrap">
        <table class="st-trades-tbl">
          <thead>
            <tr>
              <th>#</th><th>Side</th><th>Entry Time</th><th>Exit Time</th>
              <th>Entry</th><th>Exit</th><th>Capital</th><th>Gross</th>
              <th>Fees</th><th>Net P&amp;L</th><th>Net %</th><th>Cum. P&amp;L</th><th>Comment</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
        ${allTrades.length > limit ? `<div style="padding:8px;text-align:center;"><button id="st-show-all-trades" class="tv-btn">Show all ${allTrades.length} trades (showing latest ${limit})</button></div>` : ""}
      </div>
    `;
    const showAllBtn = document.getElementById("st-show-all-trades");
    if (showAllBtn) showAllBtn.onclick = () => this._renderTradesList(true);
  }
}
