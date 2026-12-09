/** Binance Spot & USDT-M Futures Search + History Downloader UI */

import { api, escHtml } from "./api.js";

export function initBinanceUI({ onDownloaded }) {
  const marketSel = document.getElementById("bn-market");
  const queryInp = document.getElementById("bn-query");
  const intervalSel = document.getElementById("bn-interval");
  const barsSel = document.getElementById("bn-bars");
  const resultsEl = document.getElementById("bn-results");
  const statusEl = document.getElementById("bn-status");

  let debounceTimer = null;

  async function runSearch() {
    const market = marketSel.value;
    const q = queryInp.value.trim();
    statusEl.textContent = "Searching Binance...";
    resultsEl.innerHTML = "";
    try {
      const res = await api.searchBinance(market, q);
      statusEl.textContent = `${res.results.length} symbols`;
      for (const item of res.results) {
        const row = document.createElement("div");
        row.className = "list-row";
        row.innerHTML = `
          <span><strong>${escHtml(item.symbol)}</strong> <span class="muted">(${escHtml(item.market)})</span></span>
          <button class="tv-btn active">Download ${escHtml(intervalSel.value)}</button>
        `;
        row.querySelector("button").onclick = async () => {
          statusEl.textContent = `Downloading ${escHtml(item.symbol)} (${escHtml(intervalSel.value)}, ${barsSel.value} bars)...`;
          try {
            const dl = await api.downloadBinance({
              market,
              symbol: item.symbol,
              interval: intervalSel.value,
              bars: Number(barsSel.value),
            });
            statusEl.textContent = `Saved ${dl.file_id} (${dl.meta.count} bars)`;
            if (onDownloaded) await onDownloaded(dl.file_id);
          } catch (err) {
            statusEl.textContent = `Download error: ${err.message}`;
          }
        };
        resultsEl.appendChild(row);
      }
      if (!res.results.length) {
        resultsEl.innerHTML = `<div class="muted">No matching Binance symbols.</div>`;
      }
    } catch (err) {
      statusEl.textContent = `Search fallback (${err.message})`;
      const directSym = q.toUpperCase();
      if (directSym.length >= 5) {
        const row = document.createElement("div");
        row.className = "list-row";
        row.innerHTML = `
          <span><strong>${escHtml(directSym)}</strong> <span class="muted">(Direct ${market === "usdm" ? "PERP" : "SPOT"})</span></span>
          <button class="tv-btn active">Download ${escHtml(intervalSel.value)}</button>
        `;
        row.querySelector("button").onclick = async () => {
          statusEl.textContent = `Downloading ${escHtml(directSym)} (${escHtml(intervalSel.value)}, ${barsSel.value} bars)...`;
          try {
            const dl = await api.downloadBinance({
              market,
              symbol: directSym,
              interval: intervalSel.value,
              bars: Number(barsSel.value),
            });
            statusEl.textContent = `Saved ${dl.file_id} (${dl.meta.count} bars)`;
            if (onDownloaded) await onDownloaded(dl.file_id);
          } catch (e2) {
            statusEl.textContent = `Download error: ${e2.message}`;
          }
        };
        resultsEl.appendChild(row);
      }
    }
  }

  queryInp.oninput = () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runSearch, 260);
  };
  marketSel.onchange = runSearch;
  document.getElementById("bn-search-btn").onclick = runSearch;

  return { runSearch };
}
