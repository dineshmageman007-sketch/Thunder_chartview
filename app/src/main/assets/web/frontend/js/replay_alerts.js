import { escHtml } from "./api.js";

/** Bar Replay & Local Price Alerts Controller */

export class ReplayAlertsController {
  constructor(chart, onReplayStep, onAlertsChange = null) {
    this.chart = chart;
    this.onReplayStep = onReplayStep;
    this.onAlertsChange = onAlertsChange;
    this.activeSymbolKey = "";

    this.fullBars = [];
    this.replayActive = false;
    this.replayIdx = 0;
    this.playTimer = null;
    this.speedMs = 500;
    this.pickingCut = false;

    this.alerts = []; // { id, price, condition: 'above'|'below', note, triggered }
  }

  setFullBars(bars) {
    this.fullBars = bars || [];
    this.stopPlay();
    this.replayActive = false;
    this.pickingCut = false;
    this._updateReplayUI();
  }

  toggleReplayBar() {
    const bar = document.getElementById("replay-bar");
    if (this.replayActive) {
      this.exitReplay();
    } else {
      bar.classList.remove("hidden");
      this.pickingCut = true;
      document.getElementById("replay-status").textContent = "Click any candle to start Replay (or Step from 50%)";
    }
  }

  startAtIndex(idx) {
    if (!this.fullBars.length) return;
    this.replayActive = true;
    this.pickingCut = false;
    this.replayIdx = Math.max(20, Math.min(this.fullBars.length - 1, idx));
    this.chart.setBars(this.fullBars.slice(0, this.replayIdx + 1));
    this._updateReplayUI();
    if (this.onReplayStep) this.onReplayStep();
  }

  stepForward() {
    if (!this.replayActive) {
      this.startAtIndex(Math.floor(this.fullBars.length * 0.6));
      return;
    }
    if (this.replayIdx >= this.fullBars.length - 1) {
      this.stopPlay();
      return;
    }
    this.replayIdx += 1;
    const slice = this.fullBars.slice(0, this.replayIdx + 1);
    this.chart.bars = slice;
    this.chart.render();
    this._updateReplayUI();
    if (this.onReplayStep) this.onReplayStep();
  }

  togglePlay() {
    if (this.playTimer) {
      this.stopPlay();
    } else {
      if (!this.replayActive) this.startAtIndex(Math.floor(this.fullBars.length * 0.6));
      this.playTimer = setInterval(() => this.stepForward(), this.speedMs);
      document.getElementById("replay-play").textContent = "⏸ Pause";
    }
  }

  stopPlay() {
    if (this.playTimer) {
      clearInterval(this.playTimer);
      this.playTimer = null;
    }
    const btn = document.getElementById("replay-play");
    if (btn) btn.textContent = "▶ Play";
  }

  exitReplay() {
    this.stopPlay();
    this.replayActive = false;
    this.pickingCut = false;
    document.getElementById("replay-bar").classList.add("hidden");
    if (this.fullBars.length) this.chart.setBars(this.fullBars);
    if (this.onReplayStep) this.onReplayStep();
  }

  _updateReplayUI() {
    const st = document.getElementById("replay-status");
    if (!st) return;
    st.textContent = this.replayActive
      ? `Bar ${this.replayIdx + 1} / ${this.fullBars.length}`
      : "Replay ready";
  }

  loadAlerts(list) {
    this.alerts = Array.isArray(list) ? list : [];
    this.renderAlertsList();
    this.chart.render();
  }

  setSymbolKey(key) {
    this.activeSymbolKey = key || "";
    this.renderAlertsList();
    this.chart.render();
  }

  addAlert(price, condition, note = "") {
    this.alerts.push({
      id: `al_${Date.now()}`,
      symbolKey: this.activeSymbolKey,
      price: Number(price),
      condition,
      note: note || `${condition === "above" ? "Crossing Above" : "Crossing Below"} ${price}`,
      triggered: false,
    });
    this.renderAlertsList();
    this.chart.render();
    if (this.onAlertsChange) this.onAlertsChange();
  }

  removeAlert(id) {
    this.alerts = this.alerts.filter((a) => a.id !== id);
    this.renderAlertsList();
    this.chart.render();
    if (this.onAlertsChange) this.onAlertsChange();
  }

  checkAlerts(bar) {
    if (!bar || this.replayActive) return;
    for (const al of this.alerts.filter((a) => !a.symbolKey || !this.activeSymbolKey || a.symbolKey === this.activeSymbolKey)) {
      if (al.triggered) continue;
      if (al.symbolKey && this.activeSymbolKey && al.symbolKey !== this.activeSymbolKey) continue;
      const hit = (al.condition === "above" && bar.high >= al.price) ||
                  (al.condition === "below" && bar.low <= al.price);
      if (hit) {
        al.triggered = true;
        if (window.AndroidBridge && window.AndroidBridge.notifyAlert) {
          window.AndroidBridge.notifyAlert(`ChartView Alert: ${this.activeSymbolKey || "Price"}`, `${al.condition.toUpperCase()} ${al.price}${al.note ? " — " + al.note : ""}`);
        }
        this._showToast(`🔔 Alert Triggered: ${escHtml(al.note)} @ ${al.price}`);
        this._beep();
        if (this.onAlertsChange) this.onAlertsChange();
        this.renderAlertsList();
      }
    }
  }

  _beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = 880;
      osc.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.15);
    } catch {}
  }

  _showToast(msg) {
    const t = document.getElementById("toast-msg");
    if (!t) return;
    t.textContent = msg;
    t.classList.remove("hidden");
    setTimeout(() => t.classList.add("hidden"), 4500);
  }

  renderAlertsList() {
    const list = document.getElementById("alerts-list");
    if (!list) return;
    list.innerHTML = "";
    if (!this.alerts.length) {
      list.innerHTML = `<div class="muted">No active price alerts.</div>`;
      return;
    }
    for (const al of this.alerts.filter((a) => !a.symbolKey || !this.activeSymbolKey || a.symbolKey === this.activeSymbolKey)) {
      const row = document.createElement("div");
      row.className = "list-row";
      row.innerHTML = `
        <span><strong>${al.price}</strong> (${escHtml(al.condition)}) — ${escHtml(al.note)} ${al.triggered ? "✅" : ""}</span>
        <button class="tv-btn" data-del="${al.id}">✕</button>
      `;
      row.querySelector("[data-del]").onclick = () => this.removeAlert(al.id);
      list.appendChild(row);
    }
  }

  renderOverlay(ctx, range) {
    for (const al of this.alerts.filter((a) => !a.symbolKey || !this.activeSymbolKey || a.symbolKey === this.activeSymbolKey)) {
      const y = Math.round(this.chart.priceToY(al.price, range)) + 0.5;
      if (y < 0 || y > this.chart.plotH) continue;
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = al.triggered ? "#787b86" : "#ff9800";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(0, y); ctx.lineTo(this.chart.plotW, y);
      ctx.stroke();
      ctx.fillStyle = al.triggered ? "#787b86" : "#ff9800";
      ctx.font = "10px ui-monospace, monospace";
      ctx.fillText(`🔔 ${al.price}`, 8, y - 5);
      ctx.restore();
    }
  }
}
