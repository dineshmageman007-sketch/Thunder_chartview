/** Built-in Pine Script Editor Drawer + Strategy Tester Summary */

import { api } from "./api.js";

const DEFAULT_PINE = `//@version=5
strategy("EMA Cross Strategy", overlay=true)
fastLen = input.int(9, "Fast EMA")
slowLen = input.int(21, "Slow EMA")
fast = ta.ema(close, fastLen)
slow = ta.ema(close, slowLen)
plot(fast, "Fast", color=#089981, linewidth=2)
plot(slow, "Slow", color=#f23645, linewidth=2)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
if ta.crossunder(fast, slow)
    strategy.close("Long")
`;

export function initPineEditor({ getSymbolId, getFeeProfile, onAddCodeToChart, onSaved }) {
  const drawer = document.getElementById("pine-drawer");
  const codeEl = document.getElementById("pine-code");
  const nameEl = document.getElementById("pine-filename");
  const outEl = document.getElementById("pine-console");

  codeEl.value = DEFAULT_PINE;

  codeEl.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const s = codeEl.selectionStart;
      codeEl.value = codeEl.value.substring(0, s) + "    " + codeEl.value.substring(codeEl.selectionEnd);
      codeEl.selectionStart = codeEl.selectionEnd = s + 4;
    }
  });

  const peBtn = document.getElementById("btn-pine-editor");
  if (peBtn) peBtn.onclick = () => drawer.classList.toggle("hidden");
  document.getElementById("pine-close").onclick = () => drawer.classList.add("hidden");

  document.getElementById("pine-save-btn").onclick = async () => {
    const fname = (nameEl.value || "custom_script.pine").trim();
    try {
      const res = await api.savePine(fname, codeEl.value);
      outEl.textContent = `Saved to pine files/${res.id}`;
      outEl.className = "pine-console ok";
      if (onSaved) await onSaved();
    } catch (err) {
      outEl.textContent = `Save failed: ${err.message}`;
      outEl.className = "pine-console err";
    }
  };

  document.getElementById("pine-run-btn").onclick = async () => {
    const symbolId = getSymbolId();
    if (!symbolId) return;
    outEl.textContent = "Compiling & running Pine Script...";
    outEl.className = "pine-console";
    try {
      const res = await api.runPine({
        symbol_id: symbolId,
        code: codeEl.value,
        fee_profile: getFeeProfile(),
      });
      if (res.errors && res.errors.length) {
        const e = res.errors[0];
        outEl.textContent = `Line ${e.line}:${e.col} — ${e.message}`;
        outEl.className = "pine-console err";
        return;
      }
      if (res.strategy) {
        const s = res.strategy;
        outEl.textContent = `Strategy OK · Trades: ${s.total_trades} | Win Rate: ${s.win_rate}% | Fees: ${s.total_fees} | Net P/L: ${s.net_profit} | Equity: ${s.equity}`;
      } else {
        outEl.textContent = `Compiled OK · ${res.plots.length} plot(s), ${res.shapes.length} shape(s)`;
      }
      outEl.className = "pine-console ok";
      if (onAddCodeToChart) onAddCodeToChart(res, codeEl.value);
    } catch (err) {
      outEl.textContent = `Error: ${err.message}`;
      outEl.className = "pine-console err";
    }
  };

  return {
    openScript: async (folder, fileId) => {
      const data = await api.getPineSource(folder, fileId);
      if (data.ok) {
        nameEl.value = data.id;
        codeEl.value = data.code;
        drawer.classList.remove("hidden");
      }
    },
  };
}
