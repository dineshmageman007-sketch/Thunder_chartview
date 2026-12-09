/** Unlimited Multi-Indicator Manager + TradingView-style Settings Modal (Inputs / Style / Visibility) */

import { api, escHtml } from "./api.js";


export function renderInputControl(inp, val) {
  const id = escHtml(inp.id);
  if (inp.type === "bool") {
    return `<input type="checkbox" data-inp="${id}" ${val ? "checked" : ""} />`;
  }
  if (inp.type === "color") {
    return `<input type="color" data-inp="${id}" value="${escHtml(String(val || "#2962ff").slice(0, 7))}" />`;
  }
  if (inp.type === "source") {
    const opts = ["close", "open", "high", "low", "hl2", "hlc3", "ohlc4"]
      .map((o) => `<option value="${o}" ${val === o ? "selected" : ""}>${o}</option>`)
      .join("");
    return `<select class="tv-select" data-inp="${id}">${opts}</select>`;
  }
  if (inp.type === "int" || inp.type === "float") {
    const step = escHtml(inp.step || (inp.type === "float" ? "0.1" : "1"));
    return `<input class="tv-input cfg-num" type="number" step="${step}" data-inp="${id}" data-type="${escHtml(inp.type)}" value="${escHtml(val ?? "")}" />`;
  }
  if (Array.isArray(inp.options) && inp.options.length) {
    const opts = inp.options
      .map((o) => `<option value="${escHtml(o)}" ${String(val) === String(o) ? "selected" : ""}>${escHtml(o)}</option>`)
      .join("");
    return `<select class="tv-select" data-inp="${id}">${opts}</select>`;
  }
  return `<input class="tv-input" type="text" data-inp="${id}" value="${escHtml(val ?? "")}" />`;
}

export class IndicatorManager {
  constructor(chart, getSymbolId, onChange, getRunOpts = null) {
    this.chart = chart;
    this.getSymbolId = getSymbolId;
    this.onChange = onChange;
    this.getRunOpts = getRunOpts;
    this.active = []; // { uid, folder, fileId, title, inputs, plotStyles, visible, result }
    this.editingUid = null;
  }

  async addIndicator(folder, fileId, title) {
    const uid = `ind_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const inst = {
      uid,
      folder,
      fileId,
      title,
      inputs: {},
      plotStyles: {},
      visible: true,
      result: null,
    };
    this.active.push(inst);
    this._recomputing = true;
    const t0 = performance.now();
    try {
      await this.recomputeOne(inst);
      this._syncChart();
    } finally {
      this._lastRunMs = performance.now() - t0;
      this._lastDoneAt = Date.now();
      this._recomputing = false;
    }
    return inst;
  }

  async loadSaved(savedList) {
    this.active = (savedList || []).map((s) => ({
      uid: s.uid || `ind_${Math.random().toString(36).slice(2, 7)}`,
      folder: s.folder || "indicator",
      fileId: s.fileId,
      title: s.title,
      inputs: s.inputs || {},
      plotStyles: s.plotStyles || {},
      visible: s.visible !== false,
      result: null,
    }));
    await this.recomputeAll();
  }

  async recomputeOne(inst) {
    const symbolId = this.getSymbolId();
    if (!symbolId) return;
    const opts = this.getRunOpts ? this.getRunOpts() : {};
    if (inst.folder === "binance_deriv") {
      const sym = opts.symbol || (inst.inputs && inst.inputs.symbol) || "BTCUSDT";
      const period = opts.timeframe || (inst.inputs && inst.inputs.period) || "15m";
      inst.inputs = { ...(inst.inputs || {}), symbol: sym, period };
      const barLimit = opts.limit ?? 50000;
      const resample = opts.resample || "";
      const res = await api.getBinanceDerivatives(sym, inst.fileId, period, symbolId, barLimit, resample);
      inst.result = res;
      if (res.meta && res.meta.title) inst.title = res.meta.title;
      return;
    }
    const res = await api.runPine({
      symbol_id: symbolId,
      folder: inst.folder,
      id: inst.fileId,
      inputs: inst.inputs,
      limit: opts.limit ?? 50000,
      resample: opts.resample || "",
      fee_profile: opts.fee_profile || "crypto_futures",
      max_ts: opts.max_ts ?? null,
      live_bars: opts.live_bars || [],
    });
    inst.result = res;
    if (res.meta && res.meta.title) inst.title = res.meta.title;
  }

  async recomputeAll(force = false) {
    if (!this.active.length) {
      this._syncChart();
      return;
    }
    if (force) {
      this._runSeq = (this._runSeq || 0) + 1;
      if (this._recomputing) {
        this._pendingForce = true;
        return;
      }
    } else {
      if (this._recomputing) return;
      const now = Date.now();
      if (this._lastRunMs && (now - (this._lastDoneAt || 0)) < Math.min(15000, this._lastRunMs * 2)) return;
    }
    const seq = this._runSeq || 0;
    this._recomputing = true;
    this._pendingForce = false;
    const t0 = performance.now();
    try {
      await Promise.all(this.active.map((inst) => this.recomputeOne(inst).catch(() => {})));
      if ((this._runSeq || 0) === seq) {
        this._syncChart();
      }
    } finally {
      this._lastRunMs = performance.now() - t0;
      this._lastDoneAt = Date.now();
      this._recomputing = false;
      if (this._pendingForce) {
        this._pendingForce = false;
        await this.recomputeAll(true);
      }
    }
  }

  toggleVisibility(uid) {
    const inst = this.active.find((x) => x.uid === uid);
    if (!inst) return;
    inst.visible = !inst.visible;
    this._syncChart();
  }

  remove(uid) {
    this.active = this.active.filter((x) => x.uid !== uid);
    this._syncChart();
  }

  serialize() {
    return this.active.map((x) => ({
      uid: x.uid,
      folder: x.folder,
      fileId: x.fileId,
      title: x.title,
      inputs: x.inputs,
      plotStyles: x.plotStyles,
      visible: x.visible,
    }));
  }

  _syncChart() {
    this.chart.setIndicators(this.active);
    this.renderLegend();
    if (this.onChange) this.onChange();
  }

  renderLegend() {
    const wrap = document.getElementById("active-indicators-legend");
    if (!wrap) return;
    wrap.innerHTML = "";
    for (const inst of this.active) {
      const row = document.createElement("div");
      row.className = `ind-legend-row ${inst.visible ? "" : "muted"}`;
      const errCount = inst.result && inst.result.errors ? inst.result.errors.length : 0;
      const errBadge = errCount ? `<span class="ind-err" title="${escHtml(inst.result.errors[0].message)}">!</span>` : "";
      row.innerHTML = `
        <span class="ind-name">${escHtml(inst.title)} ${errBadge}</span>
        <span class="ind-actions">
          <button class="ind-act" data-act="vis" title="Show/Hide">${inst.visible ? "👁" : "🚫"}</button>
          <button class="ind-act" data-act="cfg" title="Settings">⚙</button>
          <button class="ind-act" data-act="del" title="Remove">✕</button>
        </span>
      `;
      row.querySelector('[data-act="vis"]').onclick = () => this.toggleVisibility(inst.uid);
      row.querySelector('[data-act="cfg"]').onclick = () => this.openSettings(inst.uid);
      row.querySelector('[data-act="del"]').onclick = () => this.remove(inst.uid);
      wrap.appendChild(row);
    }
  }

  openSettings(uid) {
    const inst = this.active.find((x) => x.uid === uid);
    if (!inst || !inst.result) return;
    this.editingUid = uid;

    document.getElementById("ind-cfg-title").textContent = `${inst.title} — Settings`;
    const inputsBody = document.getElementById("ind-cfg-inputs");
    const styleBody = document.getElementById("ind-cfg-style");
    inputsBody.innerHTML = "";
    styleBody.innerHTML = "";

    const schema = inst.result.inputs_schema || [];
    if (!schema.length) {
      inputsBody.innerHTML = `<div class="muted">This indicator has no editable inputs.</div>`;
    } else {
      for (const inp of schema) {
        const val = inst.inputs[inp.id] !== undefined ? inst.inputs[inp.id] : inp.defval;
        const row = document.createElement("div");
        row.className = "cfg-row";
        row.innerHTML = `<span>${escHtml(inp.title)}</span>${renderInputControl(inp, val)}`;
        inputsBody.appendChild(row);
      }
    }

    for (const pl of inst.result.plots || []) {
      const st = inst.plotStyles[pl.id] || {};
      const pid = escHtml(pl.id);
      const col = escHtml(String(st.color || pl.color || "#2962ff").slice(0, 7));
      const lw = escHtml(st.linewidth || pl.linewidth || 2);
      const row = document.createElement("div");
      row.className = "cfg-row";
      row.innerHTML = `
        <label><input type="checkbox" data-plot-vis="${pid}" ${st.visible !== false ? "checked" : ""} /> ${escHtml(pl.title)}</label>
        <div class="cfg-style-right">
          <input type="color" data-plot-col="${pid}" value="${col}" />
          <input class="tv-input cfg-num" type="number" min="1" max="6" data-plot-lw="${pid}" value="${lw}" />
        </div>
      `;
      styleBody.appendChild(row);
    }

    document.getElementById("ind-settings-modal").classList.remove("hidden");
  }

  async applySettingsFromModal() {
    const inst = this.active.find((x) => x.uid === this.editingUid);
    if (!inst) return;

    document.querySelectorAll("#ind-cfg-inputs [data-inp]").forEach((el) => {
      const key = el.dataset.inp;
      if (el.type === "checkbox") inst.inputs[key] = el.checked;
      else if (el.type === "number") inst.inputs[key] = el.dataset.type === "int" ? parseInt(el.value, 10) : parseFloat(el.value);
      else inst.inputs[key] = el.value;
    });

    document.querySelectorAll("#ind-cfg-style [data-plot-vis]").forEach((el) => {
      const pid = el.dataset.plotVis;
      const col = document.querySelector(`#ind-cfg-style [data-plot-col="${pid}"]`).value;
      const lw = parseInt(document.querySelector(`#ind-cfg-style [data-plot-lw="${pid}"]`).value, 10) || 2;
      inst.plotStyles[pid] = { visible: el.checked, color: col, linewidth: lw };
    });

    document.getElementById("ind-settings-modal").classList.add("hidden");
    await this.recomputeOne(inst);
    this._syncChart();
  }
}
