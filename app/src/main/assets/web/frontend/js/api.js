export function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Backend REST API client for ChartView */

export const api = {
  async getHealth() {
    const r = await fetch("/api/health", { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },

  async getWorkspace() {
    const r = await fetch("/api/workspace", { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },

  async getSymbolBars(symbolId, limit = 0, resample = "") {
    const q = `limit=${limit}${resample ? `&resample=${encodeURIComponent(resample)}` : ""}`;
    const r = await fetch(`/api/symbols/${encodeURIComponent(symbolId)}/bars?${q}`, {
      cache: "no-store",
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },

  async runPine(payload) {
    const r = await fetch("/api/pine/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  },

  async getPineSource(folder, id) {
    const r = await fetch(`/api/pine/source?folder=${encodeURIComponent(folder)}&id=${encodeURIComponent(id)}`, {
      cache: "no-store",
    });
    return r.json();
  },

  async runSweep(payload) {
    const r = await fetch("/api/sweep/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  },

  async runJsSweep(payload) {
    const r = await fetch("/api/sweep/run_js", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  },

  async savePine(filename, code) {
    const r = await fetch("/api/pine/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename, code }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  },

  async getBinanceDerivatives(symbol, metric, period, symbolId, barLimit = 50000, resample = "") {
    const q = new URLSearchParams({
      symbol,
      metric,
      period,
      symbol_id: symbolId || "",
      bar_limit: String(barLimit),
      resample: resample || "",
    });
    const r = await fetch(`/api/binance/derivatives?${q.toString()}`, { cache: "no-store" });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  },

  async searchBinance(market, query) {
    const r = await fetch(`/api/binance/search?market=${encodeURIComponent(market)}&q=${encodeURIComponent(query)}`, {
      cache: "no-store",
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  },

  async downloadBinance(payload) {
    const r = await fetch("/api/binance/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  },

  async calcFees(payload) {
    const r = await fetch("/api/fees/calc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },

  async getState() {
    const r = await fetch("/api/workspace/state", { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },

  async saveState(state) {
    const r = await fetch("/api/workspace/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state }),
    });
    return r.json();
  },
};
