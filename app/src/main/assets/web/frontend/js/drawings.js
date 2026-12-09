/** Interactive Canvas Drawing Tools, Infinite Path (ABCDE), Long/Short Position & Properties */

const FIB_LEVELS = [
  { r: 0, color: "#787b86" },
  { r: 0.236, color: "#f23645" },
  { r: 0.382, color: "#ff9800" },
  { r: 0.5, color: "#4caf50" },
  { r: 0.618, color: "#089981" },
  { r: 0.786, color: "#00bcd4" },
  { r: 1, color: "#787b86" },
];

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function computePositionFeeStats(pos, feeProfileId, capital = 1000, leverage = 5) {
  const isShort = pos.type === "short";
  const dir = isShort ? -1 : 1;
  const entry = pos.entry;
  const tp = pos.tp;
  const sl = pos.sl;
  const isCom = feeProfileId === "commodities_futures";

  const margin = capital * leverage;
  const entryRate = (isCom ? 0.01 : 0.02) / 100;
  const tpExitRate = (isCom ? 0.01 : 0.02) / 100;
  const slExitRate = (isCom ? 0.01 : 0.05) / 100;
  const gst = 1.18;

  const tpMove = dir * (tp - entry) / entry;
  const slMove = dir * (sl - entry) / entry;
  const tpGross = tpMove * margin;
  const slGross = slMove * margin;

  const entryFee = -(margin * entryRate * gst);
  const tpExitNotional = Math.max(0, isShort ? margin - tpGross : margin + tpGross);
  const slExitNotional = Math.max(0, isShort ? margin - slGross : margin + slGross);
  const tpFees = entryFee - tpExitNotional * tpExitRate * gst;
  const slFees = entryFee - slExitNotional * slExitRate * gst;

  const tpNet = tpGross + tpFees;
  const slNet = slGross + slFees;
  const risk = Math.abs(entry - sl);
  const reward = Math.abs(tp - entry);
  const rr = risk > 0 ? reward / risk : 0;
  const breakeven = entry * (1 + dir * (entryRate + tpExitRate) * gst);

  return {
    rr,
    tpPct: tpMove * 100,
    slPct: slMove * 100,
    tpNetPct: (tpNet / capital) * 100,
    slNetPct: (slNet / capital) * 100,
    tpFees,
    slFees,
    breakeven,
  };
}

export class DrawingManager {
  constructor(chart, onChange) {
    this.chart = chart;
    this.onChange = onChange;
    this.tool = "crosshair";
    this.magnet = false;
    this.locked = false;
    this.hidden = false;
    this.feeProfileId = "crypto_futures";

    this.items = [];
    this.undoStack = [];
    this.redoStack = [];
    this.selectedId = null;

    this.pending = null;
    this.activeHandle = null;
    this.magnetPreview = null;
  }

  getSelected() {
    return this.items.find((d) => d.id === this.selectedId) || null;
  }

  setTool(tool) {
    if (this.pending && this.pending.type === "path" && this.pending.points.length >= 2) {
      this._finishPath();
    }
    this.tool = tool;
    this.pending = null;
    this.chart.render();
  }

  load(items) {
    this.items = Array.isArray(items) ? items : [];
    this.syncToBars();
    this.undoStack = [];
    this.redoStack = [];
    this.selectedId = null;
    this._emitSelection();
    this.chart.render();
  }

  syncToBars() {
    if (!this.chart.bars || !this.chart.bars.length) return;
    const t2i = (t, fallback) => (t ? this.chart.timeToBarIndex(t) : fallback);
    for (const d of this.items) {
      if (d.p1 && d.p1.time) d.p1.idx = t2i(d.p1.time, d.p1.idx);
      if (d.p2 && d.p2.time) d.p2.idx = t2i(d.p2.time, d.p2.idx);
      if (d.time) d.idx = t2i(d.time, d.idx);
      if (d.t1) {
        const w = (d.idx2 - d.idx1) || 18;
        d.idx1 = t2i(d.t1, d.idx1);
        d.idx2 = d.t2 ? Math.max(d.idx1 + 3, t2i(d.t2, d.idx2)) : (d.idx1 + w);
      }
      if (Array.isArray(d.points)) {
        for (const p of d.points) {
          if (p.time) p.idx = t2i(p.time, p.idx);
        }
      }
    }
  }

  _snapshot() {
    this.undoStack.push(JSON.stringify(this.items));
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
  }

  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(JSON.stringify(this.items));
    this.items = JSON.parse(this.undoStack.pop());
    this.selectedId = null;
    this._emitChange();
  }

  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(JSON.stringify(this.items));
    this.items = JSON.parse(this.redoStack.pop());
    this.selectedId = null;
    this._emitChange();
  }

  clearAll() {
    if (!this.items.length) return;
    this._snapshot();
    this.items = [];
    this.selectedId = null;
    this._emitChange();
  }

  cloneSelected() {
    const d = this.getSelected();
    if (!d) return;
    this._snapshot();
    const copy = JSON.parse(JSON.stringify(d));
    copy.id = `d_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    if (copy.p1) copy.p1.price *= 1.005;
    if (copy.p2) copy.p2.price *= 1.005;
    if (copy.entry) { copy.entry *= 1.005; copy.tp *= 1.005; copy.sl *= 1.005; }
    if (copy.price) copy.price *= 1.005;
    this.items.push(copy);
    this.selectedId = copy.id;
    this._emitChange();
  }

  deleteSelected() {
    if (!this.selectedId) return;
    this._snapshot();
    this.items = this.items.filter((d) => d.id !== this.selectedId);
    this.selectedId = null;
    this._emitChange();
  }

  updateSelectedProps(patch) {
    const d = this.getSelected();
    if (!d) return;
    this._snapshot();
    Object.assign(d, patch);
    this._emitChange();
  }

  _emitSelection() {
    if (this.onChange) this.onChange(this.items, this.getSelected());
  }

  _emitChange() {
    this.chart.render();
    this._emitSelection();
  }

  _pointFromMouse(x, y, range) {
    const idx = Math.max(0, Math.min(this.chart.bars.length - 1, this.chart.xToBarIndex(x)));
    let price = this.chart.yToPrice(y, range);
    let snapped = false;
    if (this.magnet && this.chart.bars[idx]) {
      const b = this.chart.bars[idx];
      const cands = [b.open, b.high, b.low, b.close];
      let bestP = price;
      let bestDist = 26;
      for (const p of cands) {
        const dy = Math.abs(this.chart.priceToY(p, range) - y);
        if (dy < bestDist) {
          bestDist = dy;
          bestP = p;
          snapped = true;
        }
      }
      price = bestP;
    }
    const bar = this.chart.bars[idx];
    const time = bar ? bar.time : null;
    return { idx, time, price, snapped };
  }

  _hitTestHandle(x, y, range) {
    if (this.locked || this.hidden) return null;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const d = this.items[i];
      if (d.locked) continue;
      if (d.type === "long" || d.type === "short") {
        const x1 = this.chart.barIndexToX(d.idx1);
        const x2 = this.chart.barIndexToX(d.idx2);
        const yE = this.chart.priceToY(d.entry, range);
        const yT = this.chart.priceToY(d.tp, range);
        const yS = this.chart.priceToY(d.sl, range);
        const midX = (x1 + x2) / 2;
        if (Math.hypot(x - midX, y - yT) < (window.innerWidth <= 900 ? 18 : 10)) return { id: d.id, handle: "tp" };
        if (Math.hypot(x - midX, y - yS) < (window.innerWidth <= 900 ? 18 : 10)) return { id: d.id, handle: "sl" };
        if (Math.hypot(x - x1, y - yE) < (window.innerWidth <= 900 ? 18 : 10)) return { id: d.id, handle: "entry" };
        if (Math.hypot(x - x2, y - yE) < (window.innerWidth <= 900 ? 18 : 10)) return { id: d.id, handle: "width" };
      } else if (d.type === "hline") {
        const yh = this.chart.priceToY(d.price, range);
        if (Math.abs(y - yh) < (window.innerWidth <= 900 ? 15 : 8) && x < this.chart.plotW) return { id: d.id, handle: "price" };
      } else if (d.type === "hray") {
        const x1 = this.chart.barIndexToX(d.p1.idx);
        const y1 = this.chart.priceToY(d.p1.price, range);
        if (Math.hypot(x - x1, y - y1) < (window.innerWidth <= 900 ? 18 : 10)) return { id: d.id, handle: "hray_pt" };
      } else if (d.type === "vline") {
        const xv = this.chart.barIndexToX(d.idx);
        if (Math.abs(x - xv) < 8) return { id: d.id, handle: "idx" };
      } else if (d.type === "path" && d.points) {
        for (let k = 0; k < d.points.length; k++) {
          const px = this.chart.barIndexToX(d.points[k].idx);
          const py = this.chart.priceToY(d.points[k].price, range);
          if (Math.hypot(x - px, y - py) < (window.innerWidth <= 900 ? 18 : 10)) return { id: d.id, handle: "path_pt", ptIdx: k };
        }
      } else if (d.p1 && d.p2) {
        const x1 = this.chart.barIndexToX(d.p1.idx);
        const y1 = this.chart.priceToY(d.p1.price, range);
        const x2 = this.chart.barIndexToX(d.p2.idx);
        const y2 = this.chart.priceToY(d.p2.price, range);
        if (Math.hypot(x - x1, y - y1) < (window.innerWidth <= 900 ? 18 : 10)) return { id: d.id, handle: "p1" };
        if (Math.hypot(x - x2, y - y2) < (window.innerWidth <= 900 ? 18 : 10)) return { id: d.id, handle: "p2" };
        if (d.type === "channel") {
          const midX = (x1 + x2) / 2;
          const midY = this.chart.priceToY((d.p1.price + d.p2.price) / 2 + (d.offset || 0), range);
          if (Math.hypot(x - midX, y - midY) < (window.innerWidth <= 900 ? 18 : 10)) return { id: d.id, handle: "chan_offset" };
        }
      }
    }
    return null;
  }

  _hitTestBody(x, y, range) {
    if (this.hidden) return null;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const d = this.items[i];
      if (d.type === "hline") {
        if (Math.abs(y - this.chart.priceToY(d.price, range)) < 8) return d.id;
      } else if (d.type === "hray") {
        const x1 = this.chart.barIndexToX(d.p1.idx);
        const y1 = this.chart.priceToY(d.p1.price, range);
        if (x >= x1 - 6 && Math.abs(y - y1) < 8) return d.id;
      } else if (d.type === "vline") {
        if (Math.abs(x - this.chart.barIndexToX(d.idx)) < 8) return d.id;
      } else if (d.type === "text") {
        const tx = this.chart.barIndexToX(d.idx);
        const ty = this.chart.priceToY(d.price, range);
        if (x >= tx - 6 && x <= tx + 140 && y >= ty - 18 && y <= ty + 8) return d.id;
      } else if ((d.type === "brush" || d.type === "path") && d.points && d.points.length > 1) {
        for (let k = 1; k < d.points.length; k++) {
          const x1 = this.chart.barIndexToX(d.points[k - 1].idx);
          const y1 = this.chart.priceToY(d.points[k - 1].price, range);
          const x2 = this.chart.barIndexToX(d.points[k].idx);
          const y2 = this.chart.priceToY(d.points[k].price, range);
          if (distToSegment(x, y, x1, y1, x2, y2) < (window.innerWidth <= 900 ? 16 : 9)) return d.id;
        }
      } else if (d.type === "long" || d.type === "short") {
        const x1 = this.chart.barIndexToX(d.idx1);
        const x2 = this.chart.barIndexToX(d.idx2);
        const yT = this.chart.priceToY(d.tp, range);
        const yS = this.chart.priceToY(d.sl, range);
        const yE = this.chart.priceToY(d.entry, range);
        const left = Math.min(x1, x2);
        const right = Math.max(x1, x2, left + 40);
        const top = Math.min(yT, yS, yE);
        const bottom = Math.max(yT, yS, yE);
        if (x >= left && x <= right && y >= top && y <= bottom) return d.id;
      } else if (d.p1 && d.p2) {
        const x1 = this.chart.barIndexToX(d.p1.idx);
        const y1 = this.chart.priceToY(d.p1.price, range);
        const x2 = this.chart.barIndexToX(d.p2.idx);
        const y2 = this.chart.priceToY(d.p2.price, range);
        if (d.type === "trendline") {
          if (distToSegment(x, y, x1, y1, x2, y2) < (window.innerWidth <= 900 ? 16 : 9)) return d.id;
        } else if (d.type === "ray") {
          const dx = x2 - x1;
          const dy = y2 - y1;
          const len = Math.hypot(dx, dy) || 1;
          const farX = x1 + (dx / len) * 4000;
          const farY = y1 + (dy / len) * 4000;
          if (distToSegment(x, y, x1, y1, farX, farY) < (window.innerWidth <= 900 ? 16 : 9)) return d.id;
        } else {
          const left = Math.min(x1, x2);
          const right = Math.max(x1, x2, left + 60);
          const top = Math.min(y1, y2);
          const bottom = Math.max(y1, y2);
          if (x >= left && x <= right && y >= top && y <= bottom) return d.id;
        }
      }
    }
    return null;
  }

  _finishPath() {
    if (!this.pending || this.pending.type !== "path") return;
    if (this.pending.points.length >= 2) {
      this._snapshot();
      this.items.push(this.pending);
      this.selectedId = this.pending.id;
    }
    this.pending = null;
    this.tool = "crosshair";
    this._emitChange();
  }

  onDoubleClick() {
    if (this.pending && this.pending.type === "path") {
      // Remove duplicate last point from double-click
      if (this.pending.points.length > 2) this.pending.points.pop();
      this._finishPath();
      return true;
    }
    return false;
  }

  onMouseDown(x, y, range, button = 0) {
    if (x > this.chart.plotW || y > this.chart.plotH) return false;

    // Right-click finishes infinite ABCDE path
    if (button === 2 && this.pending && this.pending.type === "path") {
      this._finishPath();
      return true;
    }
    if (button !== 0) return false;
    if (this.locked && this.tool !== "crosshair") return false;

    if (this.tool === "crosshair") {
      const hit = this._hitTestHandle(x, y, range);
      if (hit) {
        this._snapshot();
        this.selectedId = hit.id;
        this.activeHandle = hit;
        this._emitSelection();
        return true;
      }
      const bodyId = this._hitTestBody(x, y, range);
      if (bodyId) {
        this.selectedId = bodyId;
        const d = this.getSelected();
        // Allow center-dragging Long/Short Position box directly!
        if (d && (d.type === "long" || d.type === "short") && !this.locked && !d.locked) {
          this._snapshot();
          const pt = this._pointFromMouse(x, y, range);
          this.activeHandle = {
            id: d.id,
            handle: "move_pos",
            startIdx: pt.idx,
            startPrice: pt.price,
            orig: { idx1: d.idx1, idx2: d.idx2, entry: d.entry, tp: d.tp, sl: d.sl },
          };
          this._emitSelection();
          return true;
        }
        this.chart.render();
        this._emitSelection();
        return false;
      }
      if (this.selectedId) {
        this.selectedId = null;
        this.chart.render();
        this._emitSelection();
      }
      return false;
    }

    const pt = this._pointFromMouse(x, y, range);
    const cleanPt = { idx: pt.idx, time: pt.time, price: pt.price };
    const id = `d_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    if (this.tool === "hline") {
      this._snapshot();
      this.items.push({ id, type: "hline", price: pt.price, color: "#2962ff", linewidth: 1.5, linestyle: "solid" });
      this.selectedId = id;
      this.tool = "crosshair";
      this._emitChange();
      return true;
    }

    if (this.tool === "hray") {
      this._snapshot();
      this.items.push({ id, type: "hray", p1: cleanPt, color: "#2962ff", linewidth: 1.5, linestyle: "solid" });
      this.selectedId = id;
      this.tool = "crosshair";
      this._emitChange();
      return true;
    }

    if (this.tool === "vline") {
      this._snapshot();
      this.items.push({ id, type: "vline", idx: pt.idx, time: pt.time, color: "#2962ff", linewidth: 1.5, linestyle: "solid" });
      this.selectedId = id;
      this.tool = "crosshair";
      this._emitChange();
      return true;
    }

    if (this.tool === "text") {
      const label = window.prompt("Chart text note:", "Key Level");
      if (label) {
        this._snapshot();
        this.items.push({ id, type: "text", idx: pt.idx, time: pt.time, price: pt.price, text: label, color: "#d1d4dc" });
        this.selectedId = id;
        this._emitChange();
      }
      this.tool = "crosshair";
      return true;
    }

    if (this.tool === "long" || this.tool === "short") {
      this._snapshot();
      const isShort = this.tool === "short";
      const tp = pt.price * (isShort ? 0.98 : 1.02);
      const sl = pt.price * (isShort ? 1.01 : 0.99);
      this.items.push({
        id,
        type: this.tool,
        idx1: pt.idx,
        t1: pt.time,
        idx2: Math.min(this.chart.bars.length + 10, pt.idx + 18),
        entry: pt.price,
        tp,
        sl,
        capital: 1000,
        leverage: 5,
      });
      this.selectedId = id;
      this.tool = "crosshair";
      this._emitChange();
      return true;
    }

    if (this.tool === "brush") {
      this._snapshot();
      this.pending = { id, type: "brush", points: [cleanPt], color: "#ff9800", linewidth: 2, linestyle: "solid" };
      this.chart.render();
      return true;
    }

    // Infinite ABCDE Path tool
    if (this.tool === "path") {
      if (!this.pending) {
        this.pending = { id, type: "path", points: [cleanPt], hoverPt: cleanPt, color: "#2962ff", linewidth: 2, linestyle: "solid" };
      } else {
        this.pending.points.push(cleanPt);
      }
      this.chart.render();
      return true;
    }

    // 2-point tools: trendline, ray, fib, measure
    if (!this.pending) {
      this.pending = { id, type: this.tool, p1: cleanPt, p2: cleanPt, offset: cleanPt.price * 0.015, color: "#2962ff", linewidth: 2, linestyle: "solid" };
      this.chart.render();
      return true;
    } else {
      if (this.pending.type === "callout") {
        const txt = window.prompt("Callout text:", "Note");
        if (!txt) { this.pending = null; this.tool = "crosshair"; this._emitChange(); return true; }
        this.pending.text = txt;
      }
      this._snapshot();
      this.pending.p2 = cleanPt;
      this.items.push(this.pending);
      this.selectedId = this.pending.id;
      this.pending = null;
      if (this.tool !== "measure") this.tool = "crosshair";
      this._emitChange();
      return true;
    }
  }

  onMouseMove(x, y, range) {
    if (this.magnet && this.tool !== "crosshair" && x < this.chart.plotW && y < this.chart.plotH) {
      this.magnetPreview = this._pointFromMouse(x, y, range);
    } else {
      this.magnetPreview = null;
    }

    if (this.activeHandle) {
      const d = this.items.find((it) => it.id === this.activeHandle.id);
      if (!d) return false;
      const pt = this._pointFromMouse(x, y, range);
      const cleanPt = { idx: pt.idx, time: pt.time, price: pt.price };
      const h = this.activeHandle.handle;
      if (h === "move_pos") {
        const dIdx = pt.idx - this.activeHandle.startIdx;
        const dPrice = pt.price - this.activeHandle.startPrice;
        const o = this.activeHandle.orig;
        d.idx1 = o.idx1 + dIdx;
        d.idx2 = o.idx2 + dIdx;
        d.t1 = this.chart.bars[d.idx1] ? this.chart.bars[d.idx1].time : null;
        d.t2 = this.chart.bars[d.idx2] ? this.chart.bars[d.idx2].time : null;
        d.entry = o.entry + dPrice;
        d.tp = o.tp + dPrice;
        d.sl = o.sl + dPrice;
      } else if (h === "tp") d.tp = pt.price;
      else if (h === "sl") d.sl = pt.price;
      else if (h === "entry") {
        const diff = pt.price - d.entry;
        d.entry = pt.price;
        d.tp += diff;
        d.sl += diff;
        const w = d.idx2 - d.idx1;
        d.idx1 = pt.idx;
        d.t1 = pt.time;
        d.idx2 = pt.idx + w;
        d.t2 = null;
      } else if (h === "width") {
        d.idx2 = Math.max(d.idx1 + 3, pt.idx);
      } else if (h === "price") d.price = pt.price;
      else if (h === "hray_pt") d.p1 = cleanPt;
      else if (h === "idx") { d.idx = pt.idx; d.time = pt.time; }
      else if (h === "path_pt") d.points[this.activeHandle.ptIdx] = cleanPt;
      else if (h === "chan_offset") d.offset = pt.price - (d.p1.price + d.p2.price) / 2;
      else if (h === "p1") d.p1 = cleanPt;
      else if (h === "p2") d.p2 = cleanPt;
      this.chart.render();
      return true;
    }

    if (this.pending) {
      const pt = this._pointFromMouse(x, y, range);
      const cleanPt = { idx: pt.idx, time: pt.time, price: pt.price };
      if (this.pending.type === "brush") {
        this.pending.points.push(cleanPt);
      } else if (this.pending.type === "path") {
        this.pending.hoverPt = cleanPt;
      } else {
        this.pending.p2 = cleanPt;
      }
      this.chart.render();
      return true;
    }
    return false;
  }

  onMouseUp() {
    if (this.activeHandle) {
      this.activeHandle = null;
      this._emitChange();
      return true;
    }
    if (this.pending && this.pending.type === "brush") {
      this.items.push(this.pending);
      this.selectedId = this.pending.id;
      this.pending = null;
      this.tool = "crosshair";
      this._emitChange();
      return true;
    }
    return false;
  }

  _applyLineStyle(ctx, style) {
    if (style === "dashed") ctx.setLineDash([6, 4]);
    else if (style === "dotted") ctx.setLineDash([2, 3]);
    else ctx.setLineDash([]);
  }

  render(ctx, range) {
    if (!this.hidden) {
      const all = this.pending ? [...this.items, this.pending] : this.items;
      for (const d of all) {
        const selected = d.id === this.selectedId;
        this._drawItem(ctx, d, range, selected);
      }
    }
    if (this.magnetPreview && this.magnetPreview.snapped) {
      const mx = this.chart.barIndexToX(this.magnetPreview.idx);
      const my = this.chart.priceToY(this.magnetPreview.price, range);
      ctx.save();
      ctx.strokeStyle = "#00bcd4";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(mx, my, 5.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }


  renderAxisTags(ctx, range) {
    if (this.hidden) return;
    const pw = this.chart.plotW;
    const ph = this.chart.plotH;
    const axisW = this.chart.width - pw;
    const drawTag = (price, bgColor) => {
      const y = this.chart.priceToY(price, range);
      if (y < (window.innerWidth <= 900 ? 15 : 8) || y > ph - 8) return;
      ctx.fillStyle = bgColor;
      ctx.fillRect(pw + 1, y - 9, axisW - 2, 18);
      ctx.fillStyle = "#ffffff";
      ctx.font = "11px ui-monospace, Menlo, Consolas, monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(this.chart._formatPrice(price), pw + 6, y);
    };
    for (const d of this.items) {
      if (d.type === "long" || d.type === "short") {
        drawTag(d.tp, "#089981");
        drawTag(d.entry, "#363a45");
        drawTag(d.sl, "#f23645");
      } else if (d.type === "hline") {
        drawTag(d.price, d.color || "#2962ff");
      } else if (d.type === "hray") {
        drawTag(d.p1.price, d.color || "#2962ff");
      }
    }
  }

  _drawItem(ctx, d, range, selected) {
    const pw = this.chart.plotW;
    const ph = this.chart.plotH;
    ctx.save();
    this._applyLineStyle(ctx, d.linestyle || "solid");
    const baseColor = d.color || "#2962ff";
    const lw = d.linewidth || 2;

    if (d.type === "hline") {
      const y = Math.round(this.chart.priceToY(d.price, range)) + 0.5;
      ctx.strokeStyle = selected ? "#ffffff" : baseColor;
      ctx.lineWidth = selected ? lw + 0.8 : lw;
      ctx.beginPath();
      ctx.moveTo(0, y); ctx.lineTo(pw, y);
      ctx.stroke();
    } else if (d.type === "hray") {
      const x1 = this.chart.barIndexToX(d.p1.idx);
      const y1 = Math.round(this.chart.priceToY(d.p1.price, range)) + 0.5;
      ctx.strokeStyle = selected ? "#ffffff" : baseColor;
      ctx.lineWidth = selected ? lw + 0.8 : lw;
      ctx.beginPath();
      ctx.moveTo(x1, y1); ctx.lineTo(pw, y1);
      ctx.stroke();
      if (selected) this._handleDot(ctx, x1, y1);
    } else if (d.type === "vline") {
      const x = Math.round(this.chart.barIndexToX(d.idx)) + 0.5;
      ctx.strokeStyle = selected ? "#ffffff" : baseColor;
      ctx.lineWidth = selected ? lw + 0.8 : lw;
      ctx.beginPath();
      ctx.moveTo(x, 0); ctx.lineTo(x, ph);
      ctx.stroke();
    } else if (d.type === "trendline" || d.type === "ray") {
      const x1 = this.chart.barIndexToX(d.p1.idx);
      const y1 = this.chart.priceToY(d.p1.price, range);
      const x2 = this.chart.barIndexToX(d.p2.idx);
      const y2 = this.chart.priceToY(d.p2.price, range);
      ctx.strokeStyle = selected ? "#ffffff" : baseColor;
      ctx.lineWidth = selected ? lw + 0.8 : lw;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      if (d.type === "ray") {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const len = Math.hypot(dx, dy) || 1;
        ctx.lineTo(x1 + (dx / len) * 4000, y1 + (dy / len) * 4000);
      } else {
        ctx.lineTo(x2, y2);
      }
      ctx.stroke();
      if (selected) { this._handleDot(ctx, x1, y1); this._handleDot(ctx, x2, y2); }
    } else if (d.type === "path") {
      const pts = d.hoverPt ? [...d.points, d.hoverPt] : d.points;
      if (pts.length > 1) {
        ctx.strokeStyle = selected ? "#ffffff" : baseColor;
        ctx.lineWidth = lw;
        ctx.beginPath();
        pts.forEach((p, idx) => {
          const px = this.chart.barIndexToX(p.idx);
          const py = this.chart.priceToY(p.price, range);
          if (idx === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        });
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.font = "11px ui-monospace, monospace";
      const labels = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      d.points.forEach((p, idx) => {
        const px = this.chart.barIndexToX(p.idx);
        const py = this.chart.priceToY(p.price, range);
        const lbl = idx < labels.length ? labels[idx] : String(idx + 1);
        ctx.fillStyle = "#2962ff";
        ctx.fillText(lbl, px + 5, py - 6);
        if (selected || d === this.pending) this._handleDot(ctx, px, py);
      });
    } else if (d.type === "channel") {
      const x1 = this.chart.barIndexToX(d.p1.idx);
      const y1 = this.chart.priceToY(d.p1.price, range);
      const x2 = this.chart.barIndexToX(d.p2.idx);
      const y2 = this.chart.priceToY(d.p2.price, range);
      const off = d.offset || 0;
      const y1b = this.chart.priceToY(d.p1.price + off, range);
      const y2b = this.chart.priceToY(d.p2.price + off, range);
      ctx.fillStyle = "rgba(41, 98, 255, 0.12)";
      ctx.beginPath();
      ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineTo(x2, y2b); ctx.lineTo(x1, y1b);
      ctx.closePath(); ctx.fill();
      ctx.strokeStyle = selected ? "#ffffff" : baseColor;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
      ctx.moveTo(x1, y1b); ctx.lineTo(x2, y2b);
      ctx.stroke();
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, (y1 + y1b) / 2); ctx.lineTo(x2, (y2 + y2b) / 2);
      ctx.stroke();
      if (selected) {
        this._handleDot(ctx, x1, y1);
        this._handleDot(ctx, x2, y2);
        this._handleDot(ctx, (x1 + x2) / 2, (y1b + y2b) / 2, "#00bcd4");
      }
    } else if (d.type === "callout") {
      const x1 = this.chart.barIndexToX(d.p1.idx);
      const y1 = this.chart.priceToY(d.p1.price, range);
      const x2 = this.chart.barIndexToX(d.p2.idx);
      const y2 = this.chart.priceToY(d.p2.price, range);
      ctx.strokeStyle = selected ? "#ffffff" : baseColor;
      ctx.lineWidth = lw;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      ctx.font = "12px -apple-system, sans-serif";
      const txt = d.text || "Note";
      const tw = ctx.measureText(txt).width + 16;
      ctx.fillStyle = "rgba(30, 34, 45, 0.94)";
      ctx.fillRect(x2 - tw / 2, y2 - 14, tw, 24);
      ctx.strokeRect(x2 - tw / 2, y2 - 14, tw, 24);
      ctx.fillStyle = "#d1d4dc";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(txt, x2, y2 - 2);
      if (selected) { this._handleDot(ctx, x1, y1); this._handleDot(ctx, x2, y2); }
    } else if (d.type === "price_range" || d.type === "date_range") {
      const x1 = this.chart.barIndexToX(d.p1.idx);
      const y1 = this.chart.priceToY(d.p1.price, range);
      const x2 = this.chart.barIndexToX(d.p2.idx);
      const y2 = this.chart.priceToY(d.p2.price, range);
      const left = Math.min(x1, x2), top = Math.min(y1, y2);
      const w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
      ctx.fillStyle = "rgba(41, 98, 255, 0.16)";
      ctx.strokeStyle = selected ? "#ffffff" : "#2962ff";
      ctx.fillRect(left, top, w, h);
      ctx.strokeRect(left, top, w, h);
      ctx.fillStyle = "#ffffff";
      ctx.font = "11px ui-monospace, monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      if (d.type === "price_range") {
        const dp = d.p2.price - d.p1.price;
        const pct = d.p1.price ? (dp / d.p1.price) * 100 : 0;
        ctx.fillText(`${dp >= 0 ? "+" : ""}${dp.toFixed(1)} (${pct.toFixed(2)}%)`, left + 6, top + 6);
      } else {
        const bars = Math.abs(d.p2.idx - d.p1.idx);
        const b1 = this.chart.bars[d.p1.idx];
        const b2 = this.chart.bars[d.p2.idx];
        const mins = (b1 && b2) ? Math.abs(b2.time - b1.time) / 60 : 0;
        const hrs = Math.floor(mins / 60);
        const days = Math.floor(hrs / 24);
        const dur = days > 0 ? `${days}d ${hrs % 24}h` : `${hrs}h ${Math.round(mins % 60)}m`;
        ctx.fillText(`${bars} bars (${dur})`, left + 6, top + 6);
      }
      if (selected) { this._handleDot(ctx, x1, y1); this._handleDot(ctx, x2, y2); }
    } else if (d.type === "fib") {
      const x1 = this.chart.barIndexToX(d.p1.idx);
      const x2 = this.chart.barIndexToX(d.p2.idx);
      const left = Math.min(x1, x2);
      const right = Math.max(x1, x2, left + 60);
      const diff = d.p2.price - d.p1.price;
      ctx.font = "10px ui-monospace, monospace";
      for (const lv of FIB_LEVELS) {
        const p = d.p1.price + diff * lv.r;
        const y = Math.round(this.chart.priceToY(p, range)) + 0.5;
        ctx.strokeStyle = lv.color;
        ctx.lineWidth = selected ? 1.5 : 1;
        ctx.beginPath();
        ctx.moveTo(left, y); ctx.lineTo(right, y);
        ctx.stroke();
        ctx.fillStyle = lv.color;
        ctx.fillText(`${lv.r} (${p.toFixed(1)})`, left + 4, y - 4);
      }
      if (selected) {
        this._handleDot(ctx, x1, this.chart.priceToY(d.p1.price, range));
        this._handleDot(ctx, x2, this.chart.priceToY(d.p2.price, range));
      }
    } else if (d.type === "brush") {
      if (d.points.length > 1) {
        ctx.strokeStyle = selected ? "#ffffff" : (d.color || "#ff9800");
        ctx.lineWidth = selected ? lw + 0.8 : lw;
        ctx.beginPath();
        d.points.forEach((p, idx) => {
          const x = this.chart.barIndexToX(p.idx);
          const y = this.chart.priceToY(p.price, range);
          if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.stroke();
      }
    } else if (d.type === "text") {
      const x = this.chart.barIndexToX(d.idx);
      const y = this.chart.priceToY(d.price, range);
      ctx.font = "12px -apple-system, sans-serif";
      ctx.fillStyle = selected ? "#2962ff" : (d.color || "#d1d4dc");
      ctx.fillText(d.text, x, y);
    } else if (d.type === "measure") {
      const x1 = this.chart.barIndexToX(d.p1.idx);
      const y1 = this.chart.priceToY(d.p1.price, range);
      const x2 = this.chart.barIndexToX(d.p2.idx);
      const y2 = this.chart.priceToY(d.p2.price, range);
      const dp = d.p2.price - d.p1.price;
      const pct = d.p1.price ? (dp / d.p1.price) * 100 : 0;
      const bars = Math.abs(d.p2.idx - d.p1.idx);
      ctx.fillStyle = dp >= 0 ? "rgba(41, 98, 255, 0.16)" : "rgba(242, 54, 69, 0.16)";
      ctx.strokeStyle = selected ? "#ffffff" : (dp >= 0 ? "#2962ff" : "#f23645");
      ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
      ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
      ctx.fillStyle = "#ffffff";
      ctx.font = "11px ui-monospace, monospace";
      ctx.fillText(`${dp >= 0 ? "+" : ""}${dp.toFixed(1)} (${pct.toFixed(2)}%) · ${bars} bars`, Math.min(x1, x2) + 6, Math.min(y1, y2) + 14);
    } else if (d.type === "long" || d.type === "short") {
      this._drawPosition(ctx, d, range, selected);
    }

    ctx.restore();
  }

  _drawPosition(ctx, d, range, selected) {
    const pw = this.chart.plotW;
    const x1 = this.chart.barIndexToX(d.idx1);
    const x2 = this.chart.barIndexToX(d.idx2);
    const left = Math.min(x1, x2);
    const width = Math.max(40, Math.abs(x2 - x1));
    const yE = this.chart.priceToY(d.entry, range);
    const yT = this.chart.priceToY(d.tp, range);
    const yS = this.chart.priceToY(d.sl, range);
    const posStats = computePositionFeeStats(d, this.feeProfileId, d.capital || 1000, d.leverage || 5);
    const yBE = this.chart.priceToY(posStats.breakeven, range);

    // Horizontal dotted lines at TP, Entry, SL across the chart
    ctx.save();
    ctx.setLineDash([2, 3]);
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(8, 153, 129, 0.65)";
    ctx.beginPath(); ctx.moveTo(0, yT); ctx.lineTo(pw, yT); ctx.stroke();
    ctx.strokeStyle = "rgba(120, 123, 134, 0.7)";
    ctx.beginPath(); ctx.moveTo(0, yE); ctx.lineTo(pw, yE); ctx.stroke();
    ctx.strokeStyle = "rgba(242, 54, 69, 0.65)";
    ctx.beginPath(); ctx.moveTo(0, yS); ctx.lineTo(pw, yS); ctx.stroke();
    ctx.restore();

    ctx.setLineDash([]);
    ctx.fillStyle = "rgba(8, 153, 129, 0.22)";
    ctx.fillRect(left, Math.min(yE, yT), width, Math.abs(yT - yE));
    ctx.strokeStyle = selected ? "#ffffff" : "#089981";
    ctx.lineWidth = selected ? 1.8 : 1;
    ctx.strokeRect(left, Math.min(yE, yT), width, Math.abs(yT - yE));

    ctx.fillStyle = "rgba(242, 54, 69, 0.22)";
    ctx.fillRect(left, Math.min(yE, yS), width, Math.abs(yS - yE));
    ctx.strokeStyle = selected ? "#ffffff" : "#f23645";
    ctx.strokeRect(left, Math.min(yE, yS), width, Math.abs(yS - yE));

    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = "#f5b041";
    ctx.beginPath();
    ctx.moveTo(left, yBE); ctx.lineTo(left + width, yBE);
    ctx.stroke();
    ctx.setLineDash([]);

    const stats = posStats;
    const labelY = Math.min(yT, yS, yE) - 6;
    const text = `${d.type.toUpperCase()}  R:R ${stats.rr.toFixed(2)}  |  Net TP: +${stats.tpNetPct.toFixed(2)}%  |  Net SL: ${stats.slNetPct.toFixed(2)}%`;
    ctx.font = "11px ui-monospace, monospace";
    const tw = ctx.measureText(text).width + 12;
    ctx.fillStyle = "rgba(19, 23, 34, 0.92)";
    ctx.fillRect(left, labelY - 14, tw, 18);
    ctx.strokeStyle = "#2a2e39";
    ctx.strokeRect(left, labelY - 14, tw, 18);
    ctx.fillStyle = "#d1d4dc";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(text, left + 6, labelY - 2);

    const midX = left + width / 2;
    this._handleDot(ctx, midX, yT, "#089981");
    this._handleDot(ctx, midX, yS, "#f23645");
    this._handleDot(ctx, left, yE, "#2962ff");
    this._handleDot(ctx, left + width, yE, "#787b86");
  }

  _handleDot(ctx, x, y, color = "#2962ff") {
    ctx.setLineDash([]);
    ctx.fillStyle = "#131722";
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, window.innerWidth <= 900 ? 6 : 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
}
