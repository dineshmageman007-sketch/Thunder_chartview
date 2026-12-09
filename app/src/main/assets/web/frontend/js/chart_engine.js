/** High-DPI TradingView-style HTML5 Canvas Chart Engine with Stacked Indicator Sub-Panes */

const BULL = "#089981";
const BEAR = "#f23645";
const GRID = "rgba(42, 46, 57, 0.45)";
const AXIS_TEXT = "#787b86";
const CROSSHAIR = "rgba(120, 123, 134, 0.7)";
const isMobileViewport = () => window.innerWidth <= 900;
const getAxisW = () => (isMobileViewport() ? 54 : 72);
const TIME_H = 24;

export class ChartEngine {
  constructor(canvas, onHoverBar) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onHoverBar = onHoverBar;
    this.onContextMenu = null;
    this.drawings = null;
    this.replayAlerts = null;
    this.indicators = []; // Active indicator instances from IndicatorManager

    this.bars = [];
    this.style = "candles";
    this.scaleMode = "linear"; // linear | log | percent
    this.startIdx = 0;
    this.visibleCount = 120;
    this.yScalePadding = 0.08;
    this.manualPriceRange = null;

    this.mouse = { x: -1, y: -1, inside: false };
    this.drag = null;
    this._rafPending = false;

    this._bindEvents();
    this._bindTouchEvents();
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(this.canvas.parentElement);
    this.resize();
  }

  attachDrawings(drawingManager) { this.drawings = drawingManager; }
  attachReplayAlerts(ra) { this.replayAlerts = ra; }
  setIndicators(list) { this.indicators = list || []; this.render(); }

  scheduleRender() {
    if (this._rafPending) return;
    this._rafPending = true;
    requestAnimationFrame(() => {
      this._rafPending = false;
      this.render();
    });
  }

  resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.width = Math.max(300, Math.floor(rect.width));
    this.height = Math.max(200, Math.floor(rect.height));
    this.canvas.width = Math.floor(this.width * dpr);
    this.canvas.height = Math.floor(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.render();
  }

  setBars(bars) {
    this.bars = bars || [];
    this.manualPriceRange = null;
    this.fitRecent(120);
  }

  setStyle(style) {
    this.style = style;
    this.render();
  }

  setScaleMode(mode) {
    this.scaleMode = mode;
    this.render();
  }

  fitRecent(count = 0) {
    if (!this.bars.length) {
      this.startIdx = 0;
      this.visibleCount = 100;
      this.render();
      return;
    }
    const target = count > 0 ? Math.min(count, this.bars.length) : this.bars.length;
    this.visibleCount = Math.max(15, target);
    this.startIdx = Math.max(0, this.bars.length - this.visibleCount + 4);
    this.manualPriceRange = null;
    this.render();
  }

  get subPanes() {
    return this.indicators.filter((ind) => ind.visible && ind.result && !ind.result.meta.overlay);
  }

  get totalPlotsH() { return Math.max(80, this.height - TIME_H); }
  get plotW() { return Math.max(100, this.width - getAxisW()); }
  get plotH() {
    const subs = this.subPanes.length;
    if (!subs) return this.totalPlotsH;
    const subShare = Math.min(0.5, subs * 0.18);
    return Math.max(100, Math.floor(this.totalPlotsH * (1 - subShare)));
  }

  _computeBars() {
    if (this.style !== "heikin") return this.bars;
    const ha = [];
    for (let i = 0; i < this.bars.length; i++) {
      const b = this.bars[i];
      const haClose = (b.open + b.high + b.low + b.close) / 4;
      const haOpen = i === 0 ? (b.open + b.close) / 2 : (ha[i - 1].open + ha[i - 1].close) / 2;
      ha.push({
        time: b.time,
        open: haOpen,
        high: Math.max(b.high, haOpen, haClose),
        low: Math.min(b.low, haOpen, haClose),
        close: haClose,
        volume: b.volume,
      });
    }
    return ha;
  }

  _priceRange(series) {
    if (this.manualPriceRange) return this.manualPriceRange;
    const i0 = Math.max(0, Math.floor(this.startIdx));
    const i1 = Math.min(series.length - 1, Math.ceil(this.startIdx + this.visibleCount));
    let minP = Infinity, maxP = -Infinity, maxV = 0;
    for (let i = i0; i <= i1; i++) {
      const b = series[i];
      if (!b) continue;
      if (b.low < minP) minP = b.low;
      if (b.high > maxP) maxP = b.high;
      if (b.volume > maxV) maxV = b.volume;
    }
    if (!Number.isFinite(minP) || !Number.isFinite(maxP)) return { min: 0, max: 100, maxV: 1 };
    const span = Math.max(maxP - minP, maxP * 0.002 || 1);
    return {
      min: minP - span * this.yScalePadding,
      max: maxP + span * this.yScalePadding,
      maxV: maxV || 1,
    };
  }

  _subPaneRange(ind, i0, i1) {
    let minP = Infinity, maxP = -Infinity;
    for (const pl of ind.result.plots || []) {
      const st = (ind.plotStyles && ind.plotStyles[pl.id]) || {};
      if (st.visible === false) continue;
      for (let i = i0; i <= i1; i++) {
        const v = pl.values[i];
        if (v !== null && v !== undefined && Number.isFinite(v)) {
          if (v < minP) minP = v;
          if (v > maxP) maxP = v;
        }
      }
    }
    for (const hl of ind.result.hlines || []) {
      if (hl.price < minP) minP = hl.price;
      if (hl.price > maxP) maxP = hl.price;
    }
    if (!Number.isFinite(minP) || !Number.isFinite(maxP)) return { min: 0, max: 100 };
    const span = Math.max(maxP - minP, 1e-4);
    return { min: minP - span * 0.12, max: maxP + span * 0.12 };
  }

  timeToBarIndex(ts) {
    const n = this.bars.length;
    if (!n) return 0;
    if (ts <= this.bars[0].time) return 0;
    if (ts >= this.bars[n - 1].time) return n - 1;
    let lo = 0, hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const mt = this.bars[mid].time;
      if (mt === ts) return mid;
      if (mt < ts) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, lo - 1);
  }

  barIndexToX(idx) {
    const step = this.plotW / this.visibleCount;
    return (idx - this.startIdx + 0.5) * step;
  }

  xToBarIndex(x) {
    const step = this.plotW / this.visibleCount;
    return Math.floor(x / step + this.startIdx);
  }

  priceToY(price, range) {
    if (this.scaleMode === "log") {
      const lMin = Math.log(Math.max(range.min, 1e-9));
      const lMax = Math.log(Math.max(range.max, 1e-9));
      const lP = Math.log(Math.max(price, 1e-9));
      const ratio = (lP - lMin) / Math.max(lMax - lMin, 1e-9);
      return this.plotH - ratio * this.plotH;
    }
    const ratio = (price - range.min) / Math.max(range.max - range.min, 1e-9);
    return this.plotH - ratio * this.plotH;
  }

  yToPrice(y, range) {
    const ratio = (this.plotH - y) / this.plotH;
    if (this.scaleMode === "log") {
      const lMin = Math.log(Math.max(range.min, 1e-9));
      const lMax = Math.log(Math.max(range.max, 1e-9));
      return Math.exp(lMin + ratio * (lMax - lMin));
    }
    return range.min + ratio * (range.max - range.min);
  }

  _panePriceToY(price, range, topY, paneH, useLog = false) {
    if (useLog) {
      const lMin = Math.log(Math.max(range.min, 1e-9));
      const lMax = Math.log(Math.max(range.max, 1e-9));
      const lP = Math.log(Math.max(price, 1e-9));
      const ratio = (lP - lMin) / Math.max(lMax - lMin, 1e-9);
      return topY + paneH - ratio * paneH;
    }
    const ratio = (price - range.min) / Math.max(range.max - range.min, 1e-9);
    return topY + paneH - ratio * paneH;
  }

  _formatPrice(p) {
    if (this.scaleMode === "percent" && this.bars.length) {
      const i0 = Math.max(0, Math.floor(this.startIdx));
      const base = (this.bars[i0] && this.bars[i0].open) || this.bars[0].open || 1;
      const pct = ((p - base) / base) * 100;
      return `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
    }
    if (Math.abs(p) >= 1000) return p.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    if (Math.abs(p) >= 1) return p.toFixed(2);
    return p.toFixed(5);
  }

  _formatTime(ts, spanSec = 0) {
    const d = new Date(ts * 1000);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const mon = d.toLocaleString("en-US", { month: "short" });
    const yr = String(d.getFullYear()).slice(-2);
    if (spanSec >= 86400 * 60) {
      return `${d.getDate()} ${mon} '${yr}`;
    }
    if ((hh === "00" && mm === "00") || spanSec >= 86400 * 2) {
      return `${d.getDate()} ${mon}`;
    }
    return `${hh}:${mm}`;
  }

  _formatCrosshairTime(ts) {
    const d = new Date(ts * 1000);
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const dow = days[d.getDay()];
    const dd = String(d.getDate()).padStart(2, "0");
    const mon = d.toLocaleString("en-US", { month: "short" });
    const yr = String(d.getFullYear()).slice(-2);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${dow} ${dd} ${mon} '${yr}  ${hh}:${mm}`;
  }


  _renderPineTables(ctx, res, topY, paneH) {
    const tables = res && res.drawings && res.drawings.tables;
    if (!tables || !tables.length) return;
    const pw = this.plotW;
    ctx.save();
    ctx.font = "11px ui-monospace, Menlo, Consolas, monospace";
    for (const tbl of tables) {
      const cols = tbl.columns || 1;
      const rows = tbl.rows || 1;
      const colW = new Array(cols).fill(48);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const cell = tbl.cells[`${r},${c}`];
          if (cell && cell.text) {
            colW[c] = Math.max(colW[c], ctx.measureText(cell.text).width + 16);
          }
        }
      }
      const totalW = colW.reduce((a, b) => a + b, 0);
      const rowH = 22;
      const totalH = rows * rowH;
      const pos = tbl.position || "position.top_right";
      let x0 = pw - totalW - 12;
      let y0 = topY + 12;
      if (pos.includes("left")) x0 = 12;
      else if (pos.includes("center")) x0 = (pw - totalW) / 2;
      if (pos.includes("bottom")) y0 = topY + paneH - totalH - 12;
      else if (pos.includes("middle")) y0 = topY + (paneH - totalH) / 2;

      ctx.fillStyle = tbl.bgcolor || "#1e222d";
      ctx.fillRect(x0, y0, totalW, totalH);
      let cy = y0;
      for (let r = 0; r < rows; r++) {
        let cx = x0;
        for (let c = 0; c < cols; c++) {
          const cell = tbl.cells[`${r},${c}`];
          if (cell && cell.bgcolor) {
            ctx.fillStyle = cell.bgcolor;
            ctx.fillRect(cx, cy, colW[c], rowH);
          }
          ctx.strokeStyle = tbl.border_color || "#2a2e39";
          ctx.lineWidth = 1;
          ctx.strokeRect(cx + 0.5, cy + 0.5, colW[c], rowH);
          if (cell && cell.text) {
            ctx.fillStyle = cell.text_color || "#d1d4dc";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(cell.text, cx + colW[c] / 2, cy + rowH / 2);
          }
          cx += colW[c];
        }
        cy += rowH;
      }
    }
    ctx.restore();
  }

  _renderPineOutputs(ctx, ind, range, topY, paneH, i0, i1, step, useLog = false) {
    const res = ind.result;
    if (!res) return;

    // Background colors
    if (res.bgcolors && res.bgcolors.length) {
      for (let i = i0; i <= i1; i++) {
        const bg = res.bgcolors[i];
        if (!bg) continue;
        const x = this.barIndexToX(i);
        ctx.fillStyle = bg;
        ctx.fillRect(x - step / 2, topY, step, paneH);
      }
    }

    // Fills between two plots
    for (const f of res.fills || []) {
      const p1 = res.plots.find((p) => p.id === f.plot1);
      const p2 = res.plots.find((p) => p.id === f.plot2);
      if (!p1 || !p2) continue;
      ctx.beginPath();
      const pts1 = [];
      const pts2 = [];
      for (let i = i0; i <= i1; i++) {
        const v1 = p1.values[i];
        const v2 = p2.values[i];
        if (v1 == null || v2 == null) continue;
        const x = this.barIndexToX(i);
        pts1.push([x, this._panePriceToY(v1, range, topY, paneH, useLog)]);
        pts2.push([x, this._panePriceToY(v2, range, topY, paneH, useLog)]);
      }
      if (pts1.length > 1) {
        pts1.forEach(([x, y], idx) => (idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        for (let k = pts2.length - 1; k >= 0; k--) ctx.lineTo(pts2[k][0], pts2[k][1]);
        ctx.closePath();
        ctx.fillStyle = f.color || "rgba(41,98,255,0.12)";
        ctx.fill();
      }
    }

    // Horizontal lines
    for (const hl of res.hlines || []) {
      const y = Math.round(this._panePriceToY(hl.price, range, topY, paneH, useLog)) + 0.5;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = hl.color || "#787b86";
      ctx.lineWidth = hl.linewidth || 1;
      ctx.beginPath();
      ctx.moveTo(0, y); ctx.lineTo(this.plotW, y);
      ctx.stroke();
      ctx.restore();
    }

    // Plots
    for (const pl of res.plots || []) {
      const st = (ind.plotStyles && ind.plotStyles[pl.id]) || {};
      if (st.visible === false) continue;
      const baseColor = st.color || pl.color || "#2962ff";
      const lw = st.linewidth || pl.linewidth || 2;

      if (pl.style === "plot.style_histogram") {
        const zeroY = this._panePriceToY(0, range, topY, paneH, useLog);
        const bw = Math.max(1.5, step * 0.6);
        for (let i = i0; i <= i1; i++) {
          const v = pl.values[i];
          if (v == null) continue;
          const x = this.barIndexToX(i);
          const y = this._panePriceToY(v, range, topY, paneH, useLog);
          ctx.fillStyle = st.color || (pl.colors && pl.colors[i]) || baseColor;
          ctx.fillRect(x - bw / 2, Math.min(y, zeroY), bw, Math.max(1, Math.abs(zeroY - y)));
        }
      } else {
        ctx.lineWidth = lw;
        for (let i = i0 + 1; i <= i1; i++) {
          const v0 = pl.values[i - 1];
          const v1 = pl.values[i];
          if (v0 == null || v1 == null) continue;
          ctx.strokeStyle = st.color || (pl.colors && pl.colors[i]) || baseColor;
          ctx.beginPath();
          ctx.moveTo(this.barIndexToX(i - 1), this._panePriceToY(v0, range, topY, paneH, useLog));
          ctx.lineTo(this.barIndexToX(i), this._panePriceToY(v1, range, topY, paneH, useLog));
          ctx.stroke();
        }
      }
    }

    // Pine line.new / box.new / label.new
    if (res.drawings) {
      for (const bx of res.drawings.boxes || []) {
        const x1 = this.barIndexToX(bx.left);
        const x2 = this.barIndexToX(bx.right);
        const y1 = this._panePriceToY(bx.top, range, topY, paneH, useLog);
        const y2 = this._panePriceToY(bx.bottom, range, topY, paneH, useLog);
        ctx.fillStyle = bx.bgcolor || "rgba(41,98,255,0.18)";
        ctx.strokeStyle = bx.border_color || "#2962ff";
        ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
      }
      for (const ln of res.drawings.lines || []) {
        ctx.strokeStyle = ln.color || "#2962ff";
        ctx.lineWidth = ln.width || 1;
        ctx.beginPath();
        ctx.moveTo(this.barIndexToX(ln.x1), this._panePriceToY(ln.y1, range, topY, paneH, useLog));
        ctx.lineTo(this.barIndexToX(ln.x2), this._panePriceToY(ln.y2, range, topY, paneH, useLog));
        ctx.stroke();
      }
      for (const lb of res.drawings.labels || []) {
        if (lb.x < i0 || lb.x > i1) continue;
        const lx = this.barIndexToX(lb.x);
        const ly = this._panePriceToY(lb.y, range, topY, paneH, useLog);
        ctx.font = "10px -apple-system, sans-serif";
        const tw = ctx.measureText(lb.text).width + 8;
        ctx.fillStyle = lb.color || "#2962ff";
        ctx.fillRect(lx - tw / 2, ly - 18, tw, 15);
        ctx.fillStyle = lb.textcolor || "#ffffff";
        ctx.textAlign = "center";
        ctx.fillText(lb.text, lx, ly - 10);
      }
    }

    this._renderPineTables(ctx, res, topY, paneH);

    // Strategy trades drawn as Long/Short Position R:R boxes
    if (res.strategy && res.strategy.trades) {
      ctx.save();
      ctx.font = "10px ui-monospace, monospace";
      for (const tr of res.strategy.trades) {
        if (tr.exit_bar < i0 || tr.entry_bar > i1) continue;
        const x1 = this.barIndexToX(tr.entry_bar);
        const x2 = Math.max(x1 + Math.max(8, step * 0.8), this.barIndexToX(tr.exit_bar));
        const bw = x2 - x1;
        const yE = this._panePriceToY(tr.entry_price, range, topY, paneH, useLog);
        const yX = this._panePriceToY(tr.exit_price, range, topY, paneH, useLog);
        const isLong = tr.side === "Long";
        const tpPx = tr.tp_price != null ? tr.tp_price : (tr.net_pl >= 0 ? tr.exit_price : tr.entry_price);
        const slPx = tr.sl_price != null ? tr.sl_price : (tr.net_pl < 0 ? tr.exit_price : tr.entry_price);
        const yTP = this._panePriceToY(tpPx, range, topY, paneH, useLog);
        const ySL = this._panePriceToY(slPx, range, topY, paneH, useLog);

        if (bw < 3) {
          ctx.fillStyle = tr.net_pl >= 0 ? "rgba(8, 153, 129, 0.65)" : "rgba(242, 54, 69, 0.65)";
          ctx.fillRect(x1, Math.min(yE, yX), Math.max(1.5, bw), Math.max(2, Math.abs(yX - yE)));
          continue;
        }
        // Profit zone (green)
        if (Math.abs(yTP - yE) > 1) {
          ctx.fillStyle = "rgba(8, 153, 129, 0.16)";
          ctx.fillRect(x1, Math.min(yE, yTP), bw, Math.abs(yTP - yE));
          if (bw >= 8) {
            ctx.strokeStyle = "rgba(8, 153, 129, 0.55)";
            ctx.lineWidth = 1;
            ctx.strokeRect(x1, Math.min(yE, yTP), bw, Math.abs(yTP - yE));
          }
        }
        // Loss zone (red)
        if (Math.abs(ySL - yE) > 1) {
          ctx.fillStyle = "rgba(242, 54, 69, 0.16)";
          ctx.fillRect(x1, Math.min(yE, ySL), bw, Math.abs(ySL - yE));
          if (bw >= 8) {
            ctx.strokeStyle = "rgba(242, 54, 69, 0.55)";
            ctx.lineWidth = 1;
            ctx.strokeRect(x1, Math.min(yE, ySL), bw, Math.abs(ySL - yE));
          }
        }
        if (bw >= 8) {
          ctx.strokeStyle = "#787b86";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x1, yE); ctx.lineTo(x2, yE);
          ctx.stroke();
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = tr.net_pl >= 0 ? "#089981" : "#f23645";
          ctx.beginPath();
          ctx.moveTo(x1, yE); ctx.lineTo(x2, yX);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        if (bw >= 24 && step >= 2) {
          const badge = `${isLong ? "L" : "S"} ${tr.net_pl >= 0 ? "+" : ""}${tr.net_pl.toFixed(1)}`;
          const tw = ctx.measureText(badge).width + 8;
          const bx = x1 + Math.max(0, (bw - tw) / 2);
          const rawBy = isLong ? Math.min(yE, yTP) - 16 : Math.max(yE, yTP) + 3;
          const by = Math.max(topY + 2, Math.min(topY + paneH - 16, rawBy));
          ctx.fillStyle = tr.net_pl >= 0 ? "#089981" : "#f23645";
          ctx.fillRect(bx, by, tw, 14);
          ctx.fillStyle = "#ffffff";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(badge, bx + tw / 2, by + 7);
        }
      }
      ctx.restore();
    }

    // Plotshapes
    for (const sh of res.shapes || []) {
      if (sh.bar_index < i0 || sh.bar_index > i1) continue;
      const b = this.bars[sh.bar_index];
      if (!b) continue;
      const x = this.barIndexToX(sh.bar_index);
      const isAbove = sh.location === "location.abovebar";
      const y = this._panePriceToY(isAbove ? b.high : b.low, range, topY, paneH, useLog) + (isAbove ? -12 : 12);
      ctx.fillStyle = sh.color || "#089981";
      ctx.beginPath();
      if (isAbove) {
        ctx.moveTo(x, y + 5); ctx.lineTo(x - 5, y - 4); ctx.lineTo(x + 5, y - 4);
      } else {
        ctx.moveTo(x, y - 5); ctx.lineTo(x - 5, y + 4); ctx.lineTo(x + 5, y + 4);
      }
      ctx.closePath();
      ctx.fill();
      if (sh.text) {
        ctx.font = "10px -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(sh.text, x, y + (isAbove ? -9 : 14));
      }
    }
  }

  render() {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, this.width, this.height);

    const series = this._computeBars();
    const range = this._priceRange(series);
    const pw = this.plotW;
    const ph = this.plotH;
    const totalH = this.totalPlotsH;
    const step = pw / this.visibleCount;
    const i0 = Math.max(0, Math.floor(this.startIdx));
    const i1 = Math.min(series.length - 1, Math.ceil(this.startIdx + this.visibleCount));

    // Main pane Y grid
    ctx.strokeStyle = GRID;
    ctx.lineWidth = 1;
    ctx.font = "11px ui-monospace, Menlo, Consolas, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let i = 1; i < 8; i++) {
      const y = Math.round((ph / 8) * i) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y); ctx.lineTo(pw, y);
      ctx.stroke();
      ctx.fillStyle = AXIS_TEXT;
      ctx.fillText(this._formatPrice(this.yToPrice(y, range)), pw + 6, y);
    }

    // Time grid + labels at bottom
    const labelEvery = Math.max(1, Math.floor(95 / Math.max(step, 1)));
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = i0; i <= i1; i++) {
      if (i % labelEvery !== 0) continue;
      const x = Math.round(this.barIndexToX(i)) + 0.5;
      if (x < 20 || x > pw - 20) continue;
      ctx.strokeStyle = GRID;
      ctx.beginPath();
      ctx.moveTo(x, 0); ctx.lineTo(x, totalH);
      ctx.stroke();
      ctx.fillStyle = AXIS_TEXT;
      const visSpan = (series[i1] && series[i0]) ? (series[i1].time - series[i0].time) : 0;
      ctx.fillText(this._formatTime(series[i].time, visSpan), x, totalH + TIME_H / 2);
    }

    // Main plot clipped
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, pw, ph);
    ctx.clip();

    const bodyW = Math.max(1, Math.min(18, step * 0.7));
    const volH = ph * 0.16;

    for (let i = i0; i <= i1; i++) {
      const b = series[i];
      if (!b) continue;
      const x = this.barIndexToX(i);
      const vh = (b.volume / range.maxV) * volH;
      ctx.fillStyle = b.close >= b.open ? "rgba(8, 153, 129, 0.25)" : "rgba(242, 54, 69, 0.25)";
      ctx.fillRect(x - bodyW / 2, ph - vh, bodyW, vh);
    }

    if (this.style === "line" || this.style === "area") {
      ctx.beginPath();
      let started = false;
      for (let i = i0; i <= i1; i++) {
        const b = series[i];
        if (!b) continue;
        const x = this.barIndexToX(i);
        const y = this.priceToY(b.close, range);
        if (!started) { ctx.moveTo(x, y); started = true; } else { ctx.lineTo(x, y); }
      }
      ctx.strokeStyle = "#2962ff";
      ctx.lineWidth = 2;
      ctx.stroke();
      if (this.style === "area" && started) {
        ctx.lineTo(this.barIndexToX(i1), ph);
        ctx.lineTo(this.barIndexToX(i0), ph);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, 0, 0, ph);
        grad.addColorStop(0, "rgba(41, 98, 255, 0.28)");
        grad.addColorStop(1, "rgba(41, 98, 255, 0.0)");
        ctx.fillStyle = grad;
        ctx.fill();
      }
    } else {
      for (let i = i0; i <= i1; i++) {
        const b = series[i];
        if (!b) continue;
        const x = this.barIndexToX(i);
        const isUp = b.close >= b.open;
        const color = isUp ? BULL : BEAR;
        const yH = this.priceToY(b.high, range);
        const yL = this.priceToY(b.low, range);
        const yO = this.priceToY(b.open, range);
        const yC = this.priceToY(b.close, range);

        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, yH);
        ctx.lineTo(Math.round(x) + 0.5, yL);
        ctx.stroke();

        const top = Math.min(yO, yC);
        const h = Math.max(1.5, Math.abs(yC - yO));
        if (this.style === "hollow" && isUp) {
          ctx.fillStyle = "#000000";
          ctx.fillRect(x - bodyW / 2, top, bodyW, h);
          ctx.strokeRect(x - bodyW / 2, top, bodyW, h);
        } else {
          ctx.fillStyle = color;
          ctx.fillRect(x - bodyW / 2, top, bodyW, h);
        }
      }
    }

    // Overlay indicators
    for (const ind of this.indicators) {
      if (ind.visible && ind.result && ind.result.meta.overlay) {
        this._renderPineOutputs(ctx, ind, range, 0, ph, i0, i1, step, this.scaleMode === "log");
      }
    }

    if (this.drawings) this.drawings.render(ctx, range);
    if (this.replayAlerts) this.replayAlerts.renderOverlay(ctx, range);

    const last = series[series.length - 1];
    if (last) {
      const ly = Math.round(this.priceToY(last.close, range)) + 0.5;
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = last.close >= last.open ? BULL : BEAR;
      ctx.beginPath();
      ctx.moveTo(0, ly); ctx.lineTo(pw, ly);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    // Stacked Sub-Panes
    const subs = this.subPanes;
    if (subs.length) {
      const eachH = Math.floor((totalH - ph) / subs.length);
      subs.forEach((ind, idx) => {
        const topY = ph + idx * eachH;
        const sRange = this._subPaneRange(ind, i0, i1);
        ctx.strokeStyle = "#2a2e39";
        ctx.beginPath();
        ctx.moveTo(0, topY + 0.5); ctx.lineTo(this.width, topY + 0.5);
        ctx.stroke();

        ctx.save();
        ctx.beginPath();
        ctx.rect(0, topY, pw, eachH);
        ctx.clip();
        this._renderPineOutputs(ctx, ind, sRange, topY, eachH, i0, i1, step);
        ctx.restore();

        // Sub-pane title + Y-axis labels
        ctx.fillStyle = AXIS_TEXT;
        ctx.font = "11px ui-monospace, monospace";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(ind.result.meta.shorttitle || ind.title, 10, topY + 14);
        ctx.fillText(this._formatPrice(sRange.max), pw + 6, topY + 12);
        ctx.fillText(this._formatPrice(sRange.min), pw + 6, topY + eachH - 12);
      });
    }

    // Crosshair across all panes
    if (this.mouse.inside && this.mouse.x < pw && this.mouse.y < totalH) {
      const cx = Math.round(this.mouse.x) + 0.5;
      const cy = Math.round(this.mouse.y) + 0.5;
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = CROSSHAIR;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, 0); ctx.lineTo(cx, totalH);
      ctx.moveTo(0, cy); ctx.lineTo(pw, cy);
      ctx.stroke();
      ctx.setLineDash([]);
    }


    // Touch Precision Magnifier Loupe (prevents finger occlusion when drawing/inspecting)
    if (this.mouse.inside && this.mouse.touchLoupe && this.mouse.x < pw && this.mouse.y < ph) {
      const rLoupe = 44;
      const lx = pw - rLoupe - 14;
      const ly = ph - rLoupe - 14;
      ctx.save();
      ctx.beginPath();
      ctx.arc(lx, ly, rLoupe, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = "#0b0e14";
      ctx.fillRect(lx - rLoupe, ly - rLoupe, rLoupe * 2, rLoupe * 2);
      ctx.drawImage(
        this.canvas,
        (this.mouse.x - rLoupe * 0.5) * (window.devicePixelRatio || 1),
        (this.mouse.y - rLoupe * 0.5) * (window.devicePixelRatio || 1),
        rLoupe * (window.devicePixelRatio || 1),
        rLoupe * (window.devicePixelRatio || 1),
        lx - rLoupe,
        ly - rLoupe,
        rLoupe * 2,
        rLoupe * 2
      );
      ctx.strokeStyle = "#2962ff";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(lx - rLoupe, ly); ctx.lineTo(lx + rLoupe, ly);
      ctx.moveTo(lx, ly - rLoupe); ctx.lineTo(lx, ly + rLoupe);
      ctx.stroke();
      ctx.restore();
      ctx.save();
      ctx.strokeStyle = "#2962ff";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(lx, ly, rLoupe, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Axis borders
    ctx.strokeStyle = "#2a2e39";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pw + 0.5, 0); ctx.lineTo(pw + 0.5, this.height);
    ctx.moveTo(0, totalH + 0.5); ctx.lineTo(this.width, totalH + 0.5);
    ctx.stroke();

    if (this.drawings) this.drawings.renderAxisTags(ctx, range);

    if (last) {
      const ly = this.priceToY(last.close, range);
      if (ly >= 8 && ly <= ph - 8) {
        ctx.fillStyle = last.close >= last.open ? BULL : BEAR;
        ctx.fillRect(pw + 1, ly - 10, getAxisW() - 2, 20);
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(this._formatPrice(last.close), pw + 6, ly);
      }
    }

    if (this.mouse.inside && this.mouse.x < pw && this.mouse.y < totalH) {
      if (this.mouse.y < ph) {
        const hp = this.yToPrice(this.mouse.y, range);
        ctx.fillStyle = "#2a2e39";
        ctx.fillRect(pw + 1, this.mouse.y - 10, getAxisW() - 2, 20);
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(this._formatPrice(hp), pw + 6, this.mouse.y);
      }
      const bi = Math.max(0, Math.min(series.length - 1, this.xToBarIndex(this.mouse.x)));
      if (series[bi]) {
        const lbl = this._formatCrosshairTime(series[bi].time);
        const tw = Math.max(64, ctx.measureText(lbl).width + 14);
        const px = Math.max(tw / 2, Math.min(pw - tw / 2, this.mouse.x));
        ctx.fillStyle = "#2962ff";
        ctx.fillRect(px - tw / 2, totalH + 2, tw, TIME_H - 4);
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "center";
        ctx.fillText(lbl, px, totalH + TIME_H / 2);
        if (this.onHoverBar) this.onHoverBar(series[bi], bi);
      }
    } else if (last && this.onHoverBar) {
      this.onHoverBar(last, series.length - 1);
    }
  }


  _applyPanDrag(clientX, clientY) {
    if (!this.drag) return;
    const dx = clientX - this.drag.x;
    const step = this.plotW / this.visibleCount;
    this.startIdx = Math.max(-5, Math.min(this.bars.length - 5, this.drag.startIdx - dx / step));
    if (this.manualPriceRange && this.drag.range) {
      const dy = clientY - this.drag.y;
      if (this.scaleMode === "log") {
        const lMin = Math.log(Math.max(this.drag.range.min, 1e-9));
        const lMax = Math.log(Math.max(this.drag.range.max, 1e-9));
        const dLog = (dy / Math.max(this.plotH, 1)) * (lMax - lMin);
        this.manualPriceRange = {
          min: Math.exp(lMin + dLog),
          max: Math.exp(lMax + dLog),
          maxV: this.drag.range.maxV,
        };
      } else {
        const span = this.drag.range.max - this.drag.range.min;
        const dp = (dy / Math.max(this.plotH, 1)) * span;
        this.manualPriceRange = {
          min: this.drag.range.min + dp,
          max: this.drag.range.max + dp,
          maxV: this.drag.range.maxV,
        };
      }
    }
  }

  _applyYScaleDrag(clientY) {
    if (!this.drag) return;
    const dy = clientY - this.drag.y;
    const factor = Math.exp(dy * 0.005);
    if (this.scaleMode === "log") {
      const lMin = Math.log(Math.max(this.drag.range.min, 1e-9));
      const lMax = Math.log(Math.max(this.drag.range.max, 1e-9));
      const lMid = (lMin + lMax) / 2;
      const lHalf = ((lMax - lMin) / 2) * factor;
      this.manualPriceRange = {
        min: Math.exp(lMid - lHalf),
        max: Math.exp(lMid + lHalf),
        maxV: this.drag.range.maxV,
      };
    } else {
      const mid = (this.drag.range.min + this.drag.range.max) / 2;
      const half = ((this.drag.range.max - this.drag.range.min) / 2) * factor;
      this.manualPriceRange = { min: mid - half, max: mid + half, maxV: this.drag.range.maxV };
    }
  }


  _bindTouchEvents() {
    let touchState = null;
    let longPressTimer = null;
    let lastTapTime = 0;

    const getChartXY = (touch) => {
      const r = this.canvas.getBoundingClientRect();
      return { x: touch.clientX - r.left, y: touch.clientY - r.top, clientX: touch.clientX, clientY: touch.clientY };
    };

    const clearLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    this.canvas.addEventListener("touchstart", (e) => {
      if (e.touches.length === 1) {
        this._touchMoved = false;
        const pt = getChartXY(e.touches[0]);
        const now = Date.now();
        if (now - lastTapTime < 280) {
          clearLongPress();
          if (this.drawings && this.drawings.onDoubleClick()) return;
          this.manualPriceRange = null;
          this.fitRecent(this.visibleCount);
          lastTapTime = 0;
          return;
        }
        lastTapTime = now;

        const range = this._priceRange(this._computeBars());
        if (this.replayAlerts && this.replayAlerts.pickingCut && pt.x < this.plotW) {
          this.replayAlerts.startAtIndex(this.xToBarIndex(pt.x));
          return;
        }

        // If drawing tool is active or user touches a drawing handle/body, delegate to DrawingManager
        if (this.drawings) {
          const hitHandle = this.drawings._hitTestHandle(pt.x, pt.y, range);
          if (this.drawings.tool !== "crosshair" || hitHandle) {
            e.preventDefault();
            this.mouse = { x: pt.x, y: pt.y, inside: true, touchLoupe: true };
            this.drawings.onMouseDown(pt.x, pt.y, range, 0);
            touchState = { mode: "drawing", startX: pt.clientX, startY: pt.clientY };
            this.scheduleRender();
            return;
          }
          const hitBody = this.drawings._hitTestBody(pt.x, pt.y, range);
          if (hitBody) {
            this.drawings.selectedId = hitBody;
            this.drawings._emitSelection();
            this.scheduleRender();
          }
        }
        // Long-press (420ms without moving >10px) activates Crosshair + Loupe; Context Menu opens on release
        longPressTimer = setTimeout(() => {
          const ctxEl = document.getElementById("chart-context-menu");
          if (ctxEl) ctxEl.classList.add("hidden");
          this.mouse = { x: pt.x, y: pt.y, inside: true, touchLoupe: true };
          touchState = { mode: "crosshair_inspect", startX: pt.clientX, startY: pt.clientY, lastPt: pt };
          if (window.AndroidBridge && window.AndroidBridge.hapticTick) {
            window.AndroidBridge.hapticTick(25);
          }
          this.scheduleRender();
        }, 420);
        
        if (pt.x > this.plotW) {
          this.drag = { mode: "yscale", y: pt.clientY, range };
          touchState = { mode: "yscale", startX: pt.clientX, startY: pt.clientY };
        } else {
          this.drag = { mode: "pan", x: pt.clientX, y: pt.clientY, startIdx: this.startIdx, range };
          touchState = { mode: "pan", startX: pt.clientX, startY: pt.clientY };
        }
      } else if (e.touches.length === 2) {
        e.preventDefault();
        clearLongPress();
        this.drag = null;
        const p1 = getChartXY(e.touches[0]);
        const p2 = getChartXY(e.touches[1]);
        const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
        const dx = Math.max(10, Math.abs(p2.x - p1.x));
        const dy = Math.max(10, Math.abs(p2.y - p1.y));
        const midX = (p1.x + p2.x) / 2;
        const ratio = Math.max(0, Math.min(1, midX / Math.max(1, this.plotW)));
        touchState = {
          mode: "pinch",
          startDist: dist,
          startDx: dx,
          startDy: dy,
          startVisible: this.visibleCount,
          anchorIdx: this.startIdx + ratio * this.visibleCount,
          ratio,
          range: this._priceRange(this._computeBars()),
        };
      }
    }, { passive: false });

    this.canvas.addEventListener("touchmove", (e) => {
      if (!touchState) return;
      if (e.touches.length === 1) {
        this._touchMoved = false;
        const pt = getChartXY(e.touches[0]);
        if (Math.hypot(pt.clientX - touchState.startX, pt.clientY - touchState.startY) > 10) {
          clearLongPress();
        }
        const range = this._priceRange(this._computeBars());
        if (touchState.mode === "drawing" && this.drawings) {
          e.preventDefault();
          this.mouse = { x: pt.x, y: pt.y, inside: true, touchLoupe: true };
          this.drawings.onMouseMove(pt.x, pt.y, range);
          this.scheduleRender();
          return;
        }
      if (touchState.mode === "crosshair_inspect") {
          e.preventDefault();
          touchState.lastPt = pt;
          this.mouse = { x: pt.x, y: pt.y, inside: true, touchLoupe: true };
          this.scheduleRender();
          return;
          }
        if (this.drag) {
          e.preventDefault();
          if (this.drag.mode === "pan") {
            this._applyPanDrag(pt.clientX, pt.clientY);
          } else if (this.drag.mode === "yscale") {
            this._applyYScaleDrag(pt.clientY);
          }
          this.scheduleRender();
        }
      } else if (e.touches.length === 2 && touchState.mode === "pinch") {
        e.preventDefault();
        const p1 = getChartXY(e.touches[0]);
        const p2 = getChartXY(e.touches[1]);
        const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
        const scale = touchState.startDist / dist;
        const nextCount = Math.max(15, Math.min(Math.max(this.bars.length, 500), touchState.startVisible * scale));
        this.visibleCount = nextCount;
        this.startIdx = Math.max(-5, touchState.anchorIdx - touchState.ratio * nextCount);
        this.scheduleRender();
      }
    }, { passive: false });

        this.canvas.addEventListener("touchend", (e) => {
      clearLongPress();
      if (touchState && touchState.mode === "drawing" && this.drawings) {
        this.drawings.onMouseUp();
      }
      if (touchState && touchState.mode === "crosshair_inspect") {
        const endPt = (e.changedTouches && e.changedTouches[0]) ? getChartXY(e.changedTouches[0]) : touchState.lastPt;
        const range = this._priceRange(this._computeBars());
        if (endPt && this.onContextMenu && endPt.x < this.plotW && endPt.y < this.plotH) {
          this.onContextMenu(endPt.clientX, endPt.clientY, this.yToPrice(endPt.y, range), endPt.x, endPt.y, range);
        }
      }
      this.drag = null;
      touchState = null;
      if (this.mouse.touchLoupe) {
        this.mouse.touchLoupe = false;
        this.mouse.inside = false;
      }
      this.scheduleRender();
    });
  }

  _bindEvents() {
    this.canvas.addEventListener("mousemove", (e) => {
      const r = this.canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      this.mouse = { x, y, inside: true };
      const range = this._priceRange(this._computeBars());

      if (this.drawings && this.drawings.onMouseMove(x, y, range)) return;

      if (this.drag) {
        if (this.drag.mode === "pan") {
          this._applyPanDrag(e.clientX, e.clientY);
        } else if (this.drag.mode === "yscale") {
          this._applyYScaleDrag(e.clientY);
        }
      }
      this.scheduleRender();
    });

    this.canvas.addEventListener("mouseleave", () => {
      this.mouse.inside = false;
      this.drag = null;
      this.render();
    });

    this.canvas.addEventListener("mousedown", (e) => {
      const r = this.canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      const range = this._priceRange(this._computeBars());

      if (this.replayAlerts && this.replayAlerts.pickingCut && x < this.plotW) { this.replayAlerts.startAtIndex(this.xToBarIndex(x)); return; }
      if (this.drawings && this.drawings.onMouseDown(x, y, range, e.button)) return;

      if (x > this.plotW) {
        this.drag = { mode: "yscale", y: e.clientY, range };
      } else {
        this.drag = { mode: "pan", x: e.clientX, y: e.clientY, startIdx: this.startIdx, range };
      }
    });

    window.addEventListener("mouseup", () => {
      if (this.drawings) this.drawings.onMouseUp();
      this.drag = null;
    });

    this.canvas.addEventListener("dblclick", () => {
      if (this.drawings && this.drawings.onDoubleClick()) return;
      this.manualPriceRange = null;
      this.fitRecent(this.visibleCount);
    });

    this.canvas.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const r = this.canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      const range = this._priceRange(this._computeBars());
      const price = this.yToPrice(y, range);
      if (this.onContextMenu && x < this.plotW && y < this.plotH) {
        this.onContextMenu(e.clientX, e.clientY, price, x, y, range);
      }
    });

    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = this.canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const ratio = Math.max(0, Math.min(1, x / this.plotW));
      const anchorIdx = this.startIdx + ratio * this.visibleCount;
      const factor = e.deltaY > 0 ? 1.12 : 0.89;
      const nextCount = Math.max(15, Math.min(Math.max(this.bars.length, 500), this.visibleCount * factor));
      this.visibleCount = nextCount;
      this.startIdx = Math.max(-5, anchorIdx - ratio * nextCount);
      this.scheduleRender();
    }, { passive: false });
  }
}
