/** Scenario Sweep Modal (Built-in Python Sweep + Upload/Run .js Sweep Script + CSV Download) */

import { api, escHtml } from "./api.js";

function parseCsvRows(csvText) {
  const lines = String(csvText || "").trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return { headers: [], rows: [] };
  const headers = lines[0].split(",");
  const rows = lines.slice(1).map((ln) => ln.split(","));
  return { headers, rows };
}

export function initSweepUI({ getSymbolId, getFeeProfile }) {
  const modal = document.getElementById("sweep-modal");
  const btnOpen = document.getElementById("btn-sweep-lab");
  const statusEl = document.getElementById("sw-status");
  const tableWrap = document.getElementById("sw-results");
  const dlBtn = document.getElementById("sw-dl-csv");
  const runPyBtn = document.getElementById("sw-run-py");
  const runJsBtn = document.getElementById("sw-run-js");
  const jsFileEl = document.getElementById("sw-js-file");
  const jsCodeEl = document.getElementById("sw-js-code");
  const jsStdoutEl = document.getElementById("sw-js-stdout");

  let lastCsv = "";
  let lastFilename = "sweep_results.csv";
  let sortCol = null;
  let sortDir = -1;

  if (btnOpen) btnOpen.onclick = () => modal.classList.remove("hidden");

  document.querySelectorAll("[data-sw-tab]").forEach((tab) => {
    tab.onclick = () => {
      document.querySelectorAll("[data-sw-tab]").forEach((t) => t.classList.toggle("active", t === tab));
      const tgt = tab.dataset.swTab;
      const pyEl = document.getElementById("sw-tab-py");
      const jsEl = document.getElementById("sw-tab-js");
      pyEl.classList.toggle("hidden", tgt !== "sw-tab-py");
      jsEl.classList.toggle("hidden", tgt !== "sw-tab-js");
      jsEl.style.display = tgt === "sw-tab-js" ? "flex" : "none";
    };
  });

  if (jsFileEl) {
    jsFileEl.onchange = async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      jsCodeEl.value = await f.text();
      jsCodeEl.classList.remove("sw-compact");
      statusEl.textContent = `Loaded ${f.name} (${jsCodeEl.value.length} chars). Click Run JS Sweep.`;
    };
  }

  function renderCsvTable(csvText, showAll = false) {
    const { headers, rows } = parseCsvRows(csvText);
    if (!rows.length) {
      tableWrap.innerHTML = `<div class="muted" style="padding:12px;">No scenarios produced results.</div>`;
      return;
    }

    const pfIdx = headers.findIndex((h) => /^pf$/i.test(h.trim()));
    const retIdx = headers.findIndex((h) => /compounded_pct|net_pct/i.test(h.trim()));
    if (sortCol === null) {
      sortCol = pfIdx >= 0 ? pfIdx : (retIdx >= 0 ? retIdx : 0);
      sortDir = -1;
    }

    const sorted = rows.slice().sort((a, b) => {
      const va = Number(a[sortCol]);
      const vb = Number(b[sortCol]);
      if (Number.isFinite(va) && Number.isFinite(vb)) {
        if (va !== vb) return (va - vb) * sortDir;
        if (retIdx >= 0 && sortCol !== retIdx) {
          return (Number(b[retIdx]) - Number(a[retIdx]));
        }
        return 0;
      }
      return String(a[sortCol] || "").localeCompare(String(b[sortCol] || "")) * sortDir;
    });

    const limit = showAll ? sorted.length : 250;
    const shown = sorted.slice(0, limit);

    const ths = [`<th>#</th>`].concat(headers.map((h, i) => {
      const arrow = sortCol === i ? (sortDir < 0 ? " ▼" : " ▲") : "";
      return `<th data-sort-col="${i}" title="Click to sort by ${escHtml(h)}">${escHtml(h)}${arrow}</th>`;
    })).join("");

    const trs = shown.map((r, rankIdx) => {
      const tds = [`<td class="muted">${rankIdx + 1}</td>`].concat(r.map((c, idx) => {
        const h = (headers[idx] || "").trim();
        const num = Number(c);
        let cls = "";
        if (/^pf$/i.test(h) && Number.isFinite(num)) {
          cls = num >= 1.25 ? "up" : num < 1.0 ? "dn" : "";
        } else if (/beats_hold/i.test(h)) {
          cls = /^YES$/i.test(c.trim()) ? "up" : "muted";
        } else if (/max_dd/i.test(h) && Number.isFinite(num)) {
          cls = num > 55 ? "dn" : num <= 35 ? "up" : "";
        } else if (/net|half|h1_|h2_|no_best3|compounded|daily/i.test(h) && Number.isFinite(num)) {
          cls = num > 0 ? "up" : num < 0 ? "dn" : "";
        }
        const bold = (/^pf$/i.test(h) || /^name$|^signal$/i.test(h)) ? "font-weight:600;" : "";
        return `<td class="${cls}" style="${bold}">${escHtml(c)}</td>`;
      })).join("");
      return `<tr>${tds}</tr>`;
    }).join("");

    tableWrap.innerHTML = `
      <table class="st-trades-tbl">
        <thead><tr>${ths}</tr></thead>
        <tbody>${trs}</tbody>
      </table>
      ${sorted.length > limit ? `<div style="padding:8px;text-align:center;"><button id="sw-show-all" class="tv-btn">Show all ${sorted.length} scenarios (showing top ${limit})</button></div>` : ""}
    `;

    tableWrap.querySelectorAll("th[data-sort-col]").forEach((th) => {
      th.onclick = () => {
        const col = Number(th.dataset.sortCol);
        if (sortCol === col) sortDir = -sortDir;
        else { sortCol = col; sortDir = -1; }
        renderCsvTable(csvText, showAll);
      };
    });
    const showAllBtn = document.getElementById("sw-show-all");
    if (showAllBtn) showAllBtn.onclick = () => renderCsvTable(csvText, true);
  }

  runPyBtn.onclick = async () => {
    const symbolId = getSymbolId();
    if (!symbolId) {
      statusEl.textContent = "Load a symbol first.";
      return;
    }
    runPyBtn.disabled = true;
    statusEl.textContent = "Running multi-timeframe 3-indicator scenario sweep...";
    tableWrap.innerHTML = `<div class="muted" style="padding:14px;">Computing scenarios...</div>`;
    try {
      const res = await api.runSweep({
        symbol_id: symbolId,
        limit: Number(document.getElementById("sw-limit").value) || 0,
        fee_profile: getFeeProfile(),
        entry_maker: document.getElementById("sw-entry-mode").value === "maker",
      });
      lastCsv = res.csv_log || "";
      lastFilename = res.filename || "sweep_results.csv";
      dlBtn.disabled = !lastCsv;
      sortCol = null;
      const m = res.meta;
      statusEl.textContent = `Done: ${m.scenarios} scenarios across ${m.bars.toLocaleString()} ${m.symbol} bars (${m.entry_mode} entry + 18% GST) · Ranked by Profit Factor.`;
      renderCsvTable(lastCsv);
    } catch (err) {
      statusEl.textContent = `Sweep error: ${err.message}`;
      tableWrap.innerHTML = "";
    } finally {
      runPyBtn.disabled = false;
    }
  };

  runJsBtn.onclick = async () => {
    const code = jsCodeEl.value.trim();
    if (!code) {
      statusEl.textContent = "Upload or paste a .js sweep script first.";
      return;
    }
    runJsBtn.disabled = true;
    statusEl.textContent = "Running uploaded JS sweep against symbols files/...";
    jsStdoutEl.textContent = "";
    try {
      const res = await api.runJsSweep({
        code,
        taker_entry: document.getElementById("sw-js-taker").checked,
      });
      lastCsv = res.csv_log || "";
      lastFilename = res.filename || "js_sweep_results.csv";
      dlBtn.disabled = !lastCsv;
      sortCol = null;
      jsCodeEl.classList.add("sw-compact");
      jsStdoutEl.textContent = res.stdout || "(no console output)";
      jsStdoutEl.classList.remove("hidden");
      if (lastCsv) renderCsvTable(lastCsv);
      statusEl.textContent = `JS Sweep complete · Ranked by Profit Factor.${lastCsv ? " CSV ready to download." : ""}`;
    } catch (err) {
      statusEl.textContent = `JS Sweep error: ${err.message}`;
    } finally {
      runJsBtn.disabled = false;
    }
  };

  dlBtn.onclick = () => {
    if (!lastCsv) return;
    if (window.AndroidBridge && window.AndroidBridge.saveDownloadFile) {
      const b64 = btoa(unescape(encodeURIComponent(lastCsv)));
      window.AndroidBridge.saveDownloadFile(lastFilename, "text/csv", b64);
      return;
    }
    const blob = new Blob([lastCsv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = lastFilename;
    a.click();
    URL.revokeObjectURL(url);
  };
}
