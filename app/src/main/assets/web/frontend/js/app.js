import { api, escHtml } from "./api.js";
import { initBinanceUI } from "./binance_ui.js";
import { ChartEngine } from "./chart_engine.js";
import { DrawingManager } from "./drawings.js";
import { IndicatorManager } from "./indicators.js";
import { initPineEditor } from "./pine_editor.js";
import { ReplayAlertsController } from "./replay_alerts.js";
import { BinanceLiveStream } from "./live_ws.js";
import { StrategyTesterPanel } from "./strategy_tester.js";
import { initSweepUI } from "./sweep_ui.js";
import { DEFAULT_FAVORITES, SVG_ICONS, TOOL_GROUPS } from "./tools_catalog.js";

const $ = (id) => document.getElementById(id);

let chart = null;
let chart2 = null;
let activePane = 1;
let splitMode = false;
let drawings = null;
let indicators = null;
let binanceUI = null;
let pineEditor = null;
let replayAlerts = null;
let liveStream = null;
let strategyTester = null;
let lastIndTickMs = 0;
let liveBid = null;
let liveAsk = null;
let workspaceData = { symbols: [], indicators: [], pines: [], fee_profiles: [] };
let activeSymbolId = null;
let activeResampleTf = "";
let activeSymbolKey = "";
let drawingsBySymbol = {};
let symbolLoadSeq = 0;
let diskLastBarTs = 0;

const TF_SECONDS = {
  "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
  "1h": 3600, "2h": 7200, "3h": 10800, "4h": 14400, "6h": 21600, "8h": 28800, "12h": 43200,
  "1d": 86400, "3d": 259200, "1w": 604800, "1M": 2592000,
};

function computeGapFillBars(lastBarTs, nowSec, timeframe) {
  const tfSec = TF_SECONDS[timeframe] || 900;
  const gapSec = nowSec - lastBarTs;
  if (gapSec <= Math.max(120, tfSec)) return 0;
  const bars = Math.ceil(gapSec / tfSec) + 10;
  return bars > 250000 ? 0 : Math.max(100, bars);
}

let favorites = [...DEFAULT_FAVORITES];
const groupActiveTool = {};
TOOL_GROUPS.forEach((g) => { groupActiveTool[g.id] = g.items[0].id; });

function fmtDateShort(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  const dd = String(d.getDate()).padStart(2, "0");
  const mon = d.toLocaleString("en-US", { month: "short" });
  const yr = String(d.getFullYear()).slice(-2);
  return `${dd} ${mon} '${yr}`;
}

function updateClock() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  $("clock-label").textContent = `${hh}:${mm}:${ss} Local`;
}

function updateLegend(bar) {
  if (!bar) return;
  const fmt = (v) => (Math.abs(v) >= 1000 ? v.toFixed(1) : Math.abs(v) >= 1 ? v.toFixed(2) : Math.abs(v) >= 0.01 ? v.toFixed(4) : v.toFixed(7));
  $("val-o").textContent = fmt(bar.open);
  $("val-h").textContent = fmt(bar.high);
  $("val-l").textContent = fmt(bar.low);
  $("val-c").textContent = fmt(bar.close);
  const diff = bar.close - bar.open;
  const pct = bar.open ? (diff / bar.open) * 100 : 0;
  const chgEl = $("val-chg");
  chgEl.textContent = `${diff >= 0 ? "+" : ""}${fmt(diff)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)`;
  chgEl.className = `chg ${diff >= 0 ? "up" : "dn"}`;
  $("quote-sell").textContent = fmt(liveBid !== null ? liveBid : bar.close);
  $("quote-buy").textContent = fmt(liveAsk !== null ? liveAsk : bar.close);
}

function selectTool(toolId) {
  const next = (drawings.tool === toolId && toolId !== "crosshair") ? "crosshair" : toolId;
  for (const g of TOOL_GROUPS) {
    if (g.items.some((it) => it.id === toolId)) groupActiveTool[g.id] = toolId;
  }
  drawings.setTool(next);
  renderLeftbar();
  renderFavoritesBar();
  $("status-msg").textContent = `Tool: ${next} · v10.3`;
}

function toggleFavorite(toolId) {
  if (favorites.includes(toolId)) favorites = favorites.filter((f) => f !== toolId);
  else favorites.push(toolId);
  renderFavoritesBar();
  persistWorkspaceState();
}

function openToolFlyout(group, anchorEl) {
  const flyout = $("tool-flyout");
  flyout.innerHTML = "";
  for (const item of group.items) {
    const isStar = favorites.includes(item.id);
    const row = document.createElement("div");
    row.className = `flyout-row ${drawings.tool === item.id ? "active" : ""}`;
    row.innerHTML = `
      <span class="flyout-left">${SVG_ICONS[item.id] || ""} <span>${item.name}</span></span>
      <span class="flyout-right">
        <span class="muted">${item.shortcut || ""}</span>
        <button class="star-btn ${isStar ? "starred" : ""}" title="Add/Remove Favorite">${isStar ? "★" : "☆"}</button>
      </span>
    `;
    row.querySelector(".star-btn").onclick = (e) => {
      e.stopPropagation();
      toggleFavorite(item.id);
      openToolFlyout(group, anchorEl);
    };
    row.onclick = () => {
      flyout.classList.add("hidden");
      selectTool(item.id);
    };
    flyout.appendChild(row);
  }
  const rect = anchorEl.getBoundingClientRect();
  flyout.style.top = `${Math.min(rect.top, window.innerHeight - 240)}px`;
  flyout.classList.remove("hidden");
}

function renderLeftbar() {
  const bar = $("leftbar");
  bar.innerHTML = "";

  for (const g of TOOL_GROUPS) {
    const activeId = groupActiveTool[g.id];
    const item = g.items.find((x) => x.id === activeId) || g.items[0];
    const wrap = document.createElement("div");
    wrap.className = "tool-group-wrap";

    const btn = document.createElement("button");
    btn.className = `tool-btn ${drawings && drawings.tool === activeId ? "active" : ""}`;
    btn.title = `${item.name}${item.shortcut ? ` (${item.shortcut})` : ""}`;
    btn.innerHTML = SVG_ICONS[activeId] || activeId;
    btn.onclick = () => selectTool(activeId);
    wrap.appendChild(btn);

    const arrow = document.createElement("button");
    arrow.className = "flyout-arrow";
    arrow.title = "More tools & Star favorites";
    arrow.textContent = "›";
    arrow.onclick = (e) => {
      e.stopPropagation();
      openToolFlyout(g, wrap);
    };
    wrap.appendChild(arrow);
    bar.appendChild(wrap);
  }

  const sep1 = document.createElement("div");
  sep1.className = "tool-sep";
  bar.appendChild(sep1);

  const measureBtn = document.createElement("button");
  measureBtn.className = `tool-btn ${drawings && drawings.tool === "measure" ? "active" : ""}`;
  measureBtn.title = "Measure";
  measureBtn.innerHTML = SVG_ICONS.measure;
  measureBtn.onclick = () => selectTool("measure");
  bar.appendChild(measureBtn);

  const sep2 = document.createElement("div");
  sep2.className = "tool-sep";
  bar.appendChild(sep2);

  const magBtn = document.createElement("button");
  magBtn.className = `tool-btn ${drawings && drawings.magnet ? "active" : ""}`;
  magBtn.title = "Weak Magnet";
  magBtn.innerHTML = SVG_ICONS.magnet;
  magBtn.onclick = () => { drawings.magnet = !drawings.magnet; renderLeftbar(); };
  bar.appendChild(magBtn);

  const lockBtn = document.createElement("button");
  lockBtn.className = `tool-btn ${drawings && drawings.locked ? "active" : ""}`;
  lockBtn.title = "Lock All Drawings";
  lockBtn.innerHTML = SVG_ICONS.lock;
  lockBtn.onclick = () => { drawings.locked = !drawings.locked; renderLeftbar(); };
  bar.appendChild(lockBtn);

  const hideBtn = document.createElement("button");
  hideBtn.className = `tool-btn ${drawings && drawings.hidden ? "active" : ""}`;
  hideBtn.title = "Hide All Drawings";
  hideBtn.innerHTML = SVG_ICONS.eye;
  hideBtn.onclick = () => { drawings.hidden = !drawings.hidden; chart.render(); renderLeftbar(); };
  bar.appendChild(hideBtn);

  const trashBtn = document.createElement("button");
  trashBtn.className = "tool-btn danger";
  trashBtn.title = "Remove All Drawings";
  trashBtn.innerHTML = SVG_ICONS.trash;
  trashBtn.onclick = () => drawings.clearAll();
  bar.appendChild(trashBtn);

  const sep3 = document.createElement("div");
  sep3.className = "tool-sep";
  bar.appendChild(sep3);

  const favToggle = document.createElement("button");
  const favVisible = !$("favorites-bar").classList.contains("hidden");
  favToggle.className = `tool-btn ${favVisible ? "active" : ""}`;
  favToggle.title = "Show/Hide Favorites Toolbar";
  favToggle.innerHTML = SVG_ICONS.star;
  favToggle.onclick = () => {
    $("favorites-bar").classList.toggle("hidden");
    renderLeftbar();
  };
  bar.appendChild(favToggle);
}

function renderFavoritesBar() {
  const wrap = $("favorites-items");
  wrap.innerHTML = "";
  if (!favorites.length) {
    wrap.innerHTML = `<span class="muted" style="padding:0 6px;font-size:11px;">Click › on any tool to ★ star</span>`;
    return;
  }
  for (const tid of favorites) {
    const btn = document.createElement("button");
    btn.className = `fav-btn ${drawings && drawings.tool === tid ? "active" : ""}`;
    btn.title = tid;
    btn.innerHTML = SVG_ICONS[tid] || tid;
    btn.onclick = () => selectTool(tid);
    wrap.appendChild(btn);
  }
}

function makeDraggable(barEl) {
  let dragging = false;
  let offsetX = 0;
  let offsetY = 0;

  const begin = (clientX, clientY) => {
    dragging = true;
    const wrapRect = $("chart-wrap").getBoundingClientRect();
    const barRect = barEl.getBoundingClientRect();
    offsetX = clientX - barRect.left;
    offsetY = clientY - barRect.top;
    barEl.style.right = "auto";
    barEl.style.bottom = "auto";
    barEl.style.transform = "none";
    barEl.style.left = `${barRect.left - wrapRect.left}px`;
    barEl.style.top = `${barRect.top - wrapRect.top}px`;
  };

  const move = (clientX, clientY) => {
    if (!dragging) return;
    const wrapRect = $("chart-wrap").getBoundingClientRect();
    const barRect = barEl.getBoundingClientRect();
    const x = Math.max(4, Math.min(wrapRect.width - barRect.width - 4, clientX - wrapRect.left - offsetX));
    const y = Math.max(4, Math.min(wrapRect.height - barRect.height - 4, clientY - wrapRect.top - offsetY));
    barEl.style.left = `${x}px`;
    barEl.style.top = `${y}px`;
  };

  barEl.addEventListener("mousedown", (e) => {
    if (e.target.closest("button, input, select")) return;
    e.preventDefault();
    e.stopPropagation();
    begin(e.clientX, e.clientY);
  });
  window.addEventListener("mousemove", (e) => move(e.clientX, e.clientY));
  window.addEventListener("mouseup", () => { dragging = false; });

  barEl.addEventListener("touchstart", (e) => {
    if (e.target.closest("button, input, select") || e.touches.length !== 1) return;
    e.preventDefault();
    e.stopPropagation();
    begin(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: false });
  barEl.addEventListener("touchmove", (e) => {
    if (!dragging || e.touches.length !== 1) return;
    e.preventDefault();
    e.stopPropagation();
    move(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: false });
  barEl.addEventListener("touchend", () => { dragging = false; });
}

function updateDrawingPropsBar(selected) {
  const bar = $("drawing-props-bar");
  if (!selected) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  $("dp-color").value = (selected.color && selected.color.startsWith("#")) ? selected.color.slice(0, 7) : "#2962ff";
  $("dp-width").value = String(Math.round(selected.linewidth || 2));
  $("dp-style").value = selected.linestyle || "solid";
  $("dp-lock").textContent = selected.locked ? "🔒" : "🔓";
  const isPos = selected.type === "long" || selected.type === "short";
  $("dp-pos-fields").classList.toggle("hidden", !isPos);
  if (isPos) {
    $("dp-cap").value = String(selected.capital || 1000);
    $("dp-lev").value = String(selected.leverage || 5);
  }
}

async function persistWorkspaceState() {
  try {
    await api.saveState({
      activeSymbolId,
      activeResampleTf,
      feeProfileId: $("fee-profile-select").value,
      barLimit: $("bar-limit-select").value,
      favorites,
      drawingsBySymbol,
      alerts: replayAlerts ? replayAlerts.alerts : [],
      indicators: indicators ? indicators.serialize() : [],
    });
  } catch {
    // Ignore when offline
  }
}

function renderWatchlist() {
  const wrap = $("watchlist-items");
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const s of workspaceData.symbols) {
    const row = document.createElement("div");
    row.className = `wl-row ${s.id === activeSymbolId ? "active" : ""}`;
    row.innerHTML = `<span><strong>${escHtml(s.symbol)}</strong> <span class="muted">${escHtml(s.timeframe)}</span></span><span class="muted">${escHtml(s.market)}</span>`;
    row.onclick = () => {
      if (activePane === 2 && splitMode) loadSymbolPane2(s.id);
      else loadSymbol(s.id);
    };
    wrap.appendChild(row);
  }
}

async function loadSymbolPane2(symbolId, resampleTf = "") {
  if (!chart2) return;
  const limit = Number($("bar-limit-select") ? $("bar-limit-select").value : 50000);
  const data = await api.getSymbolBars(symbolId, limit, resampleTf);
  const span = (data.meta.start_ts && data.meta.end_ts) ? ` · ${fmtDateShort(data.meta.start_ts)} – ${fmtDateShort(data.meta.end_ts)}` : "";
  $("legend-title-2").textContent = `${data.meta.symbol} · ${data.meta.timeframe} · ${data.meta.market}${span}`;
  chart2.setBars(data.bars);
}


function renderPineDropdown() {
  const dd = $("pine-dropdown");
  if (!dd) return;
  dd.innerHTML = "";
  const pines = workspaceData.pines || [];
  if (!pines.length) {
    dd.innerHTML = `<div class="muted" style="padding:8px 10px;font-size:11px;">No .pine files in pine files/</div>`;
  } else {
    for (const p of pines) {
      const btn = document.createElement("button");
      btn.className = "pine-dd-item";
      btn.innerHTML = `<span>${escHtml(p.title)}</span><span class="muted" style="font-size:10px;">${escHtml(p.filename)}</span>`;
      btn.onclick = async () => {
        dd.classList.add("hidden");
        $("status-msg").textContent = `Running ${p.title}...`;
        try {
          indicators.active = indicators.active.filter((x) => !(x.folder === "pine" && x.fileId === p.filename));
          const inst = await indicators.addIndicator("pine", p.filename, p.title);
          if (inst && inst.result && inst.result.errors && inst.result.errors.length) {
            $("status-msg").textContent = `Pine Error: ${inst.result.errors[0].message}`;
          } else {
            if (inst && inst.result && inst.result.strategy && strategyTester) {
              strategyTester.setStrategy(inst.title, inst.result.strategy, true);
            }
            $("status-msg").textContent = `Ran ${p.title} · v10.3`;
          }
        } catch (err) {
          $("status-msg").textContent = `Error: ${err.message}`;
        }
      };
      dd.appendChild(btn);
    }
  }
  const sep = document.createElement("div");
  sep.className = "pine-dd-sep";
  dd.appendChild(sep);
  const editBtn = document.createElement("button");
  editBtn.className = "pine-dd-item";
  editBtn.textContent = "✎ Open Pine Editor...";
  editBtn.onclick = () => {
    dd.classList.add("hidden");
    $("pine-drawer").classList.toggle("hidden");
  };
  dd.appendChild(editBtn);
}

function renderSymbolList(filter = "") {
  const list = $("symbol-list");
  list.innerHTML = "";
  const q = filter.trim().toLowerCase();
  const items = workspaceData.symbols.filter((s) =>
    !q || s.symbol.toLowerCase().includes(q) || s.filename.toLowerCase().includes(q)
  );
  if (!items.length) {
    list.innerHTML = `<div class="muted">No files in <code>symbols files/</code> matching "${filter}".</div>`;
    return;
  }
  for (const s of items) {
    const row = document.createElement("div");
    row.className = "list-row";
    const span = (s.start_ts && s.end_ts) ? ` · ${fmtDateShort(s.start_ts)} – ${fmtDateShort(s.end_ts)}` : "";
    row.innerHTML = `<span><strong>${escHtml(s.symbol)}</strong> · ${escHtml(s.timeframe)}${span}</span><span class="muted">${escHtml(s.market)} (${escHtml(s.filename)})</span>`;
    row.onclick = async () => {
      $("symbol-modal").classList.add("hidden");
      await loadSymbol(s.id);
    };
    list.appendChild(row);
  }
}

function renderIndicatorsList(filter = "") {
  const list = $("indicators-list");
  list.innerHTML = "";
  const q = filter.trim().toLowerCase();
  const all = [
    ...workspaceData.indicators.map((i) => ({ ...i, folder: "indicator", kind: "Built-in Indicator" })),
    ...workspaceData.pines.map((p) => ({ ...p, folder: "pine", kind: "Pine Script" })),
  ].filter((x) => !q || x.title.toLowerCase().includes(q) || x.filename.toLowerCase().includes(q));

  if (!all.length) {
    list.innerHTML = `<div class="muted">No matching indicators or Pine scripts found.</div>`;
    return;
  }
  for (const item of all) {
    const row = document.createElement("div");
    row.className = "list-row";
    row.innerHTML = `
      <span><strong>${escHtml(item.title)}</strong> <span class="muted">${escHtml(item.kind)} · ${escHtml(item.filename)}</span></span>
      <button class="tv-btn" data-edit="1">Edit</button>
    `;
    row.querySelector('[data-edit="1"]').onclick = async (e) => {
      e.stopPropagation();
      $("indicators-modal").classList.add("hidden");
      await pineEditor.openScript(item.folder, item.filename);
    };
    row.onclick = async () => {
      $("indicators-modal").classList.add("hidden");
      $("status-msg").textContent = `Running ${escHtml(item.title)}...`;
      await indicators.addIndicator(item.folder, item.filename, item.title);
      $("status-msg").textContent = `Added ${escHtml(item.title)}`;
    };
    list.appendChild(row);
  }
}

let tailCatchupInFlight = false;
async function runTailCatchup(symbolId, resampleTf = "", reqSeq = symbolLoadSeq) {
  if (tailCatchupInFlight || !symbolId || (replayAlerts && replayAlerts.replayActive)) return;
  tailCatchupInFlight = true;
  try {
    const res = await api.catchupBinance(symbolId);
    if (!res || !res.updated) return;
    if (reqSeq !== symbolLoadSeq || activeSymbolId !== symbolId || activeResampleTf !== (resampleTf || "")) return;
    const limit = Number($("bar-limit-select") ? $("bar-limit-select").value : 50000);
    const fresh = await api.getSymbolBars(symbolId, limit, resampleTf);
    if (reqSeq !== symbolLoadSeq || activeSymbolId !== symbolId || activeResampleTf !== (resampleTf || "")) return;
    if (!fresh || !fresh.bars || !fresh.bars.length) return;
    const wasAtRight = chart.viewStart + chart.viewCount >= Math.max(0, chart.bars.length - 2);
    const prevLen = chart.bars.length;
    diskLastBarTs = fresh.bars[fresh.bars.length - 1].time;
    chart.bars = fresh.bars;
    if (wasAtRight) {
      chart.viewStart = Math.max(0, chart.bars.length - chart.viewCount);
    } else if (fresh.bars.length > prevLen) {
      chart.viewStart = Math.min(chart.viewStart, Math.max(0, chart.bars.length - 1));
    }
    replayAlerts.setFullBars(fresh.bars);
    chart.render();
    if (indicators && indicators.active.length) {
      await indicators.recomputeAll(true);
    }
  } catch {
    // Ignore transient offline catchup error
  } finally {
    tailCatchupInFlight = false;
  }
}

async function loadSymbol(symbolId, resampleTf = "") {
  const reqSeq = ++symbolLoadSeq;
  $("status-msg").textContent = `Loading ${symbolId}...`;
  const limit = Number($("bar-limit-select") ? $("bar-limit-select").value : 50000);
  const data = await api.getSymbolBars(symbolId, limit, resampleTf);
  if (reqSeq !== symbolLoadSeq) return;
  activeSymbolId = symbolId;
  activeResampleTf = resampleTf || "";
  diskLastBarTs = data.bars.length ? data.bars[data.bars.length - 1].time : 0;
  liveBid = null;
  liveAsk = null;
  $("active-symbol-label").textContent = `${data.meta.symbol}${data.meta.market === "PERP" ? ".P" : ""}`;
  const span = (data.meta.start_ts && data.meta.end_ts) ? ` · ${fmtDateShort(data.meta.start_ts)} – ${fmtDateShort(data.meta.end_ts)}` : "";
  $("legend-title").textContent = `${data.meta.symbol} · ${data.meta.timeframe} · ${data.meta.market}${span}`;
  document.querySelectorAll(".tf-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tf === data.meta.timeframe);
  });
  const symKey = `${data.meta.symbol}_${data.meta.market}`;
  if (activeSymbolKey && drawings) drawingsBySymbol[activeSymbolKey] = drawings.items;
  activeSymbolKey = symKey;
  replayAlerts.setSymbolKey(symKey);
  replayAlerts.setFullBars(data.bars);
  chart.setBars(data.bars);
  if (drawings) drawings.load(drawingsBySymbol[symKey] || []);
  renderWatchlist();
  if (liveStream) {
    liveStream.connect(data.meta.symbol, data.meta.market, data.meta.timeframe);
    const lastBar = data.bars[data.bars.length - 1];
    const nowSec = Math.floor(Date.now() / 1000);
    if (lastBar && (data.meta.market === "PERP" || data.meta.market === "SPOT") && (nowSec - lastBar.time) > Math.max(90, TF_SECONDS[data.meta.timeframe] || 900)) {
      runTailCatchup(symbolId, resampleTf, reqSeq);
    }
  }
  if (indicators && indicators.active.length) {
    $("status-msg").textContent = `⏳ Running ${indicators.active.length} script(s) on ${data.meta.timeframe}...`;
  }
  await indicators.recomputeAll(true);
  $("status-msg").textContent = `${data.bars.length} bars · ${data.meta.timeframe}`;
  await persistWorkspaceState();
}

async function syncWorkspace(autoLoadFirst = false) {
  try {
    workspaceData = await api.getWorkspace();
    $("offline-banner").classList.add("hidden");
    renderSymbolList($("symbol-filter").value);
    renderIndicatorsList($("ind-filter") ? $("ind-filter").value : "");
    renderPineDropdown();

    if (autoLoadFirst) {
      const saved = await api.getState().catch(() => ({ state: {} }));
      const st = saved.state || {};
      if (Array.isArray(st.favorites)) {
        favorites = st.favorites;
        renderFavoritesBar();
      }
      if (st.barLimit !== undefined) $("bar-limit-select").value = String(st.barLimit);
      if (st.feeProfileId) {
        $("fee-profile-select").value = st.feeProfileId;
        drawings.feeProfileId = st.feeProfileId;
      }
      if (st.drawingsBySymbol && typeof st.drawingsBySymbol === "object") {
        drawingsBySymbol = st.drawingsBySymbol;
      }
      if (Array.isArray(st.alerts)) {
        replayAlerts.loadAlerts(st.alerts);
      }
      const targetId = (st.activeSymbolId && workspaceData.symbols.some((s) => s.id === st.activeSymbolId))
        ? st.activeSymbolId
        : (workspaceData.symbols[0] && workspaceData.symbols[0].id);
      if (targetId) await loadSymbol(targetId, st.activeResampleTf || "");
      if (Array.isArray(st.indicators) && st.indicators.length) {
        await indicators.loadSaved(st.indicators);
      }
    } else {
      await indicators.recomputeAll(true);
      $("status-msg").textContent = `Synced (${workspaceData.symbols.length} symbols) · v10.3`;
    }
  } catch (err) {
    $("offline-banner").classList.remove("hidden");
    $("status-msg").textContent = "Backend offline";
  }
}

function bindUI() {
  if ($("btn-pine-menu")) {
    $("btn-pine-menu").onclick = (e) => {
      e.stopPropagation();
      renderPineDropdown();
      $("pine-dropdown").classList.toggle("hidden");
    };
  }
  $("btn-symbol").onclick = () => {
    renderSymbolList($("symbol-filter").value);
    $("symbol-modal").classList.remove("hidden");
  };
  $("symbol-filter").oninput = (e) => renderSymbolList(e.target.value);

  document.querySelectorAll("[data-tab]").forEach((tab) => {
    tab.onclick = () => {
      document.querySelectorAll("[data-tab]").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      const target = tab.dataset.tab;
      $("tab-local-symbols").classList.toggle("hidden", target !== "tab-local-symbols");
      $("tab-binance-dl").classList.toggle("hidden", target !== "tab-binance-dl");
      if (target === "tab-binance-dl" && binanceUI) binanceUI.runSearch();
    };
  });

  document.querySelectorAll("[data-cfg-tab]").forEach((tab) => {
    tab.onclick = () => {
      document.querySelectorAll("[data-cfg-tab]").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      const target = tab.dataset.cfgTab;
      $("ind-cfg-inputs").classList.toggle("hidden", target !== "ind-cfg-inputs");
      $("ind-cfg-style").classList.toggle("hidden", target !== "ind-cfg-style");
    };
  });

  $("btn-indicators").onclick = () => {
    renderIndicatorsList($("ind-filter").value);
    $("indicators-modal").classList.remove("hidden");
  };
  $("ind-filter").oninput = (e) => renderIndicatorsList(e.target.value);
  document.querySelectorAll("[data-deriv]").forEach((btn) => {
    btn.onclick = async () => {
      const metric = btn.dataset.deriv;
      const cur = workspaceData.symbols.find((s) => s.id === activeSymbolId);
      const sym = (cur && cur.symbol) || "BTCUSDT";
      const tf = activeResampleTf || (cur && cur.timeframe) || "15m";
      const barLimit = Number($("bar-limit-select") ? $("bar-limit-select").value : 50000);
      $("indicators-modal").classList.add("hidden");
      $("status-msg").textContent = `Fetching Binance ${metric}...`;
      try {
        const inst = {
          uid: `deriv_${Date.now()}`,
          folder: "binance_deriv",
          fileId: metric,
          title: `Binance ${metric}`,
          inputs: { symbol: sym, period: tf, barLimit, resample: activeResampleTf },
          plotStyles: {},
          visible: true,
          result: null,
        };
        indicators.active.push(inst);
        await indicators.recomputeOne(inst);
        indicators._syncChart();
        $("status-msg").textContent = `Added ${inst.title} · v10.3`;
      } catch (err) {
        indicators.active = indicators.active.filter((x) => x.result !== null);
        $("status-msg").textContent = `Derivatives error: ${err.message}`;
      }
    };
  });
  $("ind-cfg-apply").onclick = () => indicators.applySettingsFromModal();

  $("btn-replay").onclick = () => replayAlerts.toggleReplayBar();
  $("replay-play").onclick = () => replayAlerts.togglePlay();
  $("replay-step").onclick = () => replayAlerts.stepForward();
  $("replay-exit").onclick = () => replayAlerts.exitReplay();
  $("replay-speed").onchange = (e) => {
    replayAlerts.speedMs = Number(e.target.value);
    if (replayAlerts.playTimer) {
      replayAlerts.stopPlay();
      replayAlerts.togglePlay();
    }
  };

  $("btn-alert").onclick = () => {
    const last = chart.bars[chart.bars.length - 1];
    if (last && !$("al-price").value) $("al-price").value = last.close;
    replayAlerts.renderAlertsList();
    $("alerts-modal").classList.remove("hidden");
  };
  $("al-add-btn").onclick = () => {
    const px = parseFloat($("al-price").value);
    if (!Number.isFinite(px)) return;
    replayAlerts.addAlert(px, $("al-cond").value, $("al-note").value.trim());
    $("al-note").value = "";
  };

  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.onclick = () => $(btn.dataset.close).classList.add("hidden");
  });

  $("candle-style").onchange = (e) => chart.setStyle(e.target.value);
  $("btn-refresh-folders").onclick = () => syncWorkspace(false);

  $("bar-limit-select").onchange = async () => {
    if (activeSymbolId) await loadSymbol(activeSymbolId, activeResampleTf);
  };

  $("fee-profile-select").onchange = async (e) => {
    drawings.feeProfileId = e.target.value;
    chart.render();
    if (indicators && indicators.active.length) await indicators.recomputeAll(true);
    persistWorkspaceState();
  };

  document.querySelectorAll(".tf-btn").forEach((btn) => {
    btn.onclick = async () => {
      const tf = btn.dataset.tf;
      const cur = workspaceData.symbols.find((s) => s.id === activeSymbolId);
      if (cur) {
        const match = workspaceData.symbols.find((s) => s.symbol === cur.symbol && s.market === cur.market && s.timeframe === tf);
        if (match) {
          await loadSymbol(match.id);
          return;
        }
        const tfSec = TF_SECONDS;
        const lower = workspaceData.symbols
          .filter((s) => s.symbol === cur.symbol && s.market === cur.market && (tfSec[s.timeframe] || 9e9) < (tfSec[tf] || 0))
          .sort((a, b) => (tfSec[b.timeframe] || 0) - (tfSec[a.timeframe] || 0))[0];
        if (lower) {
          if (activePane === 2 && splitMode) await loadSymbolPane2(lower.id, tf);
          else await loadSymbol(lower.id, tf);
          return;
        }
      }
      $("symbol-modal").classList.remove("hidden");
      document.querySelector('[data-tab="tab-binance-dl"]').click();
      $("bn-interval").value = tf;
      if (cur) $("bn-query").value = cur.symbol;
      if (binanceUI) binanceUI.runSearch();
    };
  });

  makeDraggable($("favorites-bar"));
  makeDraggable($("drawing-props-bar"));

  $("dp-color").oninput = (e) => drawings.updateSelectedProps({ color: e.target.value });
  $("dp-width").onchange = (e) => drawings.updateSelectedProps({ linewidth: Number(e.target.value) });
  $("dp-style").onchange = (e) => drawings.updateSelectedProps({ linestyle: e.target.value });
  $("dp-cap").onchange = (e) => drawings.updateSelectedProps({ capital: Math.max(1, Number(e.target.value) || 1000) });
  $("dp-lev").onchange = (e) => drawings.updateSelectedProps({ leverage: Math.max(1, Number(e.target.value) || 5) });
  $("dp-lock").onclick = () => {
    const sel = drawings.getSelected();
    if (sel) drawings.updateSelectedProps({ locked: !sel.locked });
  };
  $("dp-delete").onclick = () => drawings.deleteSelected();

  let ctxPrice = 0;
  chart.onContextMenu = (clientX, clientY, price, x, y, range) => {
    const hitId = drawings._hitTestBody(x, y, range);
    if (hitId) {
      drawings.selectedId = hitId;
      chart.render();
      updateDrawingPropsBar(drawings.getSelected());
    }
    const sel = drawings.getSelected();
    $("ctx-drawing-group").classList.toggle("hidden", !sel);
    if (sel) $("ctx-lock-one-label").textContent = sel.locked ? "Unlock drawing" : "Lock drawing";
    ctxPrice = price;
    const fmt = Math.abs(price) >= 1000 ? price.toFixed(1) : Math.abs(price) >= 1 ? price.toFixed(2) : Math.abs(price) >= 0.01 ? price.toFixed(4) : price.toFixed(7);
    $("ctx-copy-label").textContent = `Copy price ${fmt}`;
    $("ctx-alert-label").textContent = `Add alert at ${fmt}`;
    $("ctx-lock-label").textContent = drawings.locked ? "Unlock all drawings" : "Lock all drawings";
    $("ctx-clear-label").textContent = `Remove ${drawings.items.length} drawing(s)`;
    const menu = $("chart-context-menu");
    menu.style.left = `${Math.min(clientX, window.innerWidth - 245)}px`;
    menu.style.top = `${Math.min(clientY, window.innerHeight - 210)}px`;
    menu.classList.remove("hidden");
  };

  window.addEventListener("click", (e) => {
    if (!e.target.closest("#chart-context-menu")) $("chart-context-menu").classList.add("hidden");
    if (!e.target.closest("#tool-flyout") && !e.target.closest(".flyout-arrow")) $("tool-flyout").classList.add("hidden");
    if ($("pine-dropdown") && !e.target.closest(".pine-dd-wrap")) $("pine-dropdown").classList.add("hidden");
  });

  document.querySelectorAll("#chart-context-menu [data-ctx]").forEach((btn) => {
    btn.onclick = async () => {
      $("chart-context-menu").classList.add("hidden");
      const act = btn.dataset.ctx;
      const fmt = Math.abs(ctxPrice) >= 1000 ? ctxPrice.toFixed(1) : Math.abs(ctxPrice) >= 1 ? ctxPrice.toFixed(2) : Math.abs(ctxPrice) >= 0.01 ? ctxPrice.toFixed(4) : ctxPrice.toFixed(7);
      if (act === "reset") chart.fitRecent(120);
      else if (act === "copy_price") {
        await navigator.clipboard?.writeText(fmt).catch(() => {});
        $("status-msg").textContent = `Copied ${fmt}`;
      } else if (act === "add_alert") {
        const last = chart.bars[chart.bars.length - 1];
        const cond = last && ctxPrice >= last.close ? "above" : "below";
        replayAlerts.addAlert(Number(fmt), cond, `Alert @ ${fmt}`);
        $("status-msg").textContent = `Alert added @ ${fmt}`;
      } else if (act === "lock_all") {
        drawings.locked = !drawings.locked;
        renderLeftbar();
      } else if (act === "clear_drawings") {
        drawings.clearAll();
      }
    };
  });

  $("btn-undo").onclick = () => drawings.undo();
  $("btn-redo").onclick = () => drawings.redo();

  window.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) drawings.redo();
      else drawings.undo();
      return;
    }
    if (mod && e.key.toLowerCase() === "y") {
      e.preventDefault();
      drawings.redo();
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") drawings.deleteSelected();
    if (e.altKey) {
      const map = { t: "trendline", h: "hline", j: "hray", v: "vline", f: "fib", r: "reset" };
      const k = e.key.toLowerCase();
      if (map[k] === "reset") { e.preventDefault(); chart.fitRecent(120); return; }
      if (map[k]) { e.preventDefault(); selectTool(map[k]); return; }
    }
    if (e.key === "Enter" && drawings.pending && drawings.pending.type === "path") {
      drawings._finishPath();
      return;
    }
    if (e.key === "Escape") selectTool("crosshair");
  });

  const rangeBtns = document.querySelectorAll("#range-group .range-btn[data-bars]");
  rangeBtns.forEach((btn) => {
    btn.onclick = () => {
      rangeBtns.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      chart.fitRecent(Number(btn.dataset.bars));
    };
  });

  // Log & Percent Scale toggles
  const syncScaleBtns = () => {
    $("btn-scale-log").classList.toggle("active", chart.scaleMode === "log");
    $("btn-scale-pct").classList.toggle("active", chart.scaleMode === "percent");
  };
  $("btn-scale-log").onclick = () => {
    const next = chart.scaleMode === "log" ? "linear" : "log";
    chart.setScaleMode(next);
    if (chart2) chart2.setScaleMode(next);
    syncScaleBtns();
    persistWorkspaceState();
  };
  $("btn-scale-pct").onclick = () => {
    const next = chart.scaleMode === "percent" ? "linear" : "percent";
    chart.setScaleMode(next);
    if (chart2) chart2.setScaleMode(next);
    syncScaleBtns();
    persistWorkspaceState();
  };

  // Watchlist sidebar toggle
  $("btn-toggle-watchlist").onclick = () => {
    $("watchlist-sidebar").classList.toggle("hidden");
    renderWatchlist();
    setTimeout(() => { chart.resize(); if (chart2) chart2.resize(); }, 20);
  };
  $("watchlist-close").onclick = () => {
    $("watchlist-sidebar").classList.add("hidden");
    setTimeout(() => { chart.resize(); if (chart2) chart2.resize(); }, 20);
  };

  // Split 1x1 / 2x1 layout toggle
  $("btn-split-layout").onclick = async () => {
    splitMode = !splitMode;
    $("btn-split-layout").textContent = splitMode ? "⊞ 2x1" : "⊞ 1x1";
    $("btn-split-layout").classList.toggle("active", splitMode);
    $("chart-wrap-2").classList.toggle("hidden", !splitMode);
    setTimeout(async () => {
      chart.resize();
      if (splitMode) {
        if (!chart2) chart2 = new ChartEngine($("chart-canvas-2"), null);
        chart2.resize();
        if (activeSymbolId) await loadSymbolPane2(activeSymbolId, "1h");
      }
    }, 20);
  };
  $("chart-wrap").addEventListener("mousedown", () => {
    activePane = 1;
    $("chart-wrap").classList.add("active-pane");
    $("chart-wrap-2").classList.remove("active-pane");
  });
  $("chart-wrap-2").addEventListener("mousedown", () => {
    activePane = 2;
    $("chart-wrap-2").classList.add("active-pane");
    $("chart-wrap").classList.remove("active-pane");
  });

  $("btn-snapshot").onclick = () => {
    const fname = `${activeSymbolId || "chartview"}_snapshot.png`;
    const dataUrl = $("chart-canvas").toDataURL("image/png");
    if (window.AndroidBridge && window.AndroidBridge.saveDownloadFile) {
      const b64 = dataUrl.split(",")[1] || "";
      window.AndroidBridge.saveDownloadFile(fname, "image/png", b64);
      return;
    }
    const link = document.createElement("a");
    link.download = fname;
    link.href = dataUrl;
    link.click();
  };

  const triggerImport = (folder) => {
    if (window.AndroidBridge && window.AndroidBridge.importFileToFolder) {
      window.AndroidBridge.importFileToFolder(folder);
    } else {
      $("status-msg").textContent = "Use Sync after placing files in workspace";
    }
  };
  if ($("btn-import-android")) $("btn-import-android").onclick = () => triggerImport("pine files");
  if ($("btn-import-sym-modal")) $("btn-import-sym-modal").onclick = () => triggerImport("symbols files");
  if ($("btn-import-pine-modal")) $("btn-import-pine-modal").onclick = () => triggerImport("pine files");
}

window.addEventListener("DOMContentLoaded", async () => {
  try {
  chart = new ChartEngine($("chart-canvas"), updateLegend);
  drawings = new DrawingManager(chart, (items, selected) => {
    if (activeSymbolKey) drawingsBySymbol[activeSymbolKey] = items;
    renderLeftbar();
    renderFavoritesBar();
    updateDrawingPropsBar(selected);
    persistWorkspaceState();
  });
  replayAlerts = new ReplayAlertsController(
    chart,
    () => { if (indicators) indicators.recomputeAll(true); },
    () => persistWorkspaceState()
  );
  strategyTester = new StrategyTesterPanel();
  indicators = new IndicatorManager(
    chart,
    () => activeSymbolId,
    () => {
      persistWorkspaceState();
      if (strategyTester && indicators) {
        const stratInst = [...indicators.active].reverse().find((x) => x.visible && x.result && x.result.strategy);
        strategyTester.setStrategy(stratInst ? stratInst.title : "Strategy Tester", stratInst ? stratInst.result.strategy : null, false);
      }
    },
    () => {
      const cur = workspaceData.symbols.find((s) => s.id === activeSymbolId);
      const inReplay = !!(replayAlerts && replayAlerts.replayActive);
      const liveBars = (!inReplay && chart.bars.length && diskLastBarTs)
        ? chart.bars.filter((b) => b.time >= diskLastBarTs).slice(-20)
        : [];
      return {
        symbol: cur ? cur.symbol : "",
        timeframe: activeResampleTf || (cur ? cur.timeframe : "15m"),
        limit: Number($("bar-limit-select") ? $("bar-limit-select").value : 50000),
        resample: activeResampleTf || "",
        fee_profile: $("fee-profile-select").value,
        max_ts: (inReplay && chart.bars.length) ? chart.bars[chart.bars.length - 1].time : null,
        live_bars: liveBars,
      };
    }
  );
  liveStream = new BinanceLiveStream({
    onReconnect: () => {
      if (activeSymbolId) runTailCatchup(activeSymbolId, activeResampleTf);
    },
    onStatus: (st) => {
      const pill = $("live-pill");
      if (!pill) return;
      pill.classList.remove("offline", "connecting");
      if (st === "live") {
        pill.textContent = "● LIVE";
      } else if (st === "connecting") {
        pill.textContent = "● CONNECTING";
        pill.classList.add("connecting");
      } else if (st === "paused") {
        pill.textContent = "❚❚ PAUSED";
        pill.classList.add("offline");
      } else {
        pill.textContent = "○ LOCAL";
        pill.classList.add("offline");
      }
    },
    onBookTick: (bid, ask) => {
      if (replayAlerts && replayAlerts.replayActive) return;
      liveBid = bid;
      liveAsk = ask;
      const fmt = (v) => (Math.abs(v) >= 1000 ? v.toFixed(1) : Math.abs(v) >= 1 ? v.toFixed(2) : Math.abs(v) >= 0.01 ? v.toFixed(4) : v.toFixed(7));
      if ($("quote-sell")) $("quote-sell").textContent = fmt(bid);
      if ($("quote-buy")) $("quote-buy").textContent = fmt(ask);
    },
    onKlineTick: (bar, isClosed) => {
      if (replayAlerts && replayAlerts.replayActive) return;
      if (!chart.bars.length) return;
      const curTf = activeResampleTf || (workspaceData.symbols.find((s) => s.id === activeSymbolId)?.timeframe) || "15m";
      const tfSec = TF_SECONDS[curTf] || 900;
      const bucketTs = curTf === "3h" ? Math.floor(bar.time / 10800) * 10800 : bar.time;
      const last = chart.bars[chart.bars.length - 1];
      if (bucketTs - last.time > tfSec * 1.5) {
        runTailCatchup(activeSymbolId, activeResampleTf);
      }
      if (bucketTs === last.time) {
        if (curTf === "3h") {
          chart.bars[chart.bars.length - 1] = {
            time: last.time,
            open: last.open,
            high: Math.max(last.high, bar.high),
            low: Math.min(last.low, bar.low),
            close: bar.close,
            volume: last.volume + (isClosed ? bar.volume : 0),
          };
        } else {
          chart.bars[chart.bars.length - 1] = bar;
        }
      } else if (bucketTs > last.time) {
        chart.bars.push({ ...bar, time: bucketTs });
        replayAlerts.fullBars = chart.bars;
      }
      replayAlerts.checkAlerts(chart.bars[chart.bars.length - 1]);
      chart.render();
      const nowMs = Date.now();
      if (indicators && indicators.active.length && (isClosed || nowMs - lastIndTickMs > 1200)) {
        lastIndTickMs = nowMs;
        indicators.recomputeAll();
      }
    },
  });
  $("live-pill").onclick = () => {
    liveStream.setEnabled(!liveStream.enabled);
    if (liveStream.enabled) {
      const cur = workspaceData.symbols.find((s) => s.id === activeSymbolId);
      if (cur) liveStream.connect(cur.symbol, cur.market, activeResampleTf || cur.timeframe);
    }
  };
  chart.attachDrawings(drawings);
  chart.attachReplayAlerts(replayAlerts);
  binanceUI = initBinanceUI({
    onDownloaded: async (fileId) => {
      await syncWorkspace(false);
      $("symbol-modal").classList.add("hidden");
      await loadSymbol(fileId);
    },
  });
  initSweepUI({
    getSymbolId: () => activeSymbolId,
    getFeeProfile: () => $("fee-profile-select").value,
  });
  pineEditor = initPineEditor({
    getSymbolId: () => activeSymbolId,
    getFeeProfile: () => $("fee-profile-select").value,
    onSaved: () => syncWorkspace(false),
    onAddCodeToChart: (res) => {
      indicators.active.push({
        uid: `pine_${Date.now()}`,
        folder: "pine",
        fileId: $("pine-filename").value || "custom.pine",
        title: (res.meta && res.meta.title) || "Custom Pine",
        inputs: {},
        plotStyles: {},
        visible: true,
        result: res,
      });
      indicators._syncChart();
      if (strategyTester && res.strategy) {
        strategyTester.setStrategy((res.meta && res.meta.title) || "Custom Strategy", res.strategy, true);
      }
    },
  });
  renderLeftbar();
  renderFavoritesBar();
  bindUI();
  updateClock();
  setInterval(updateClock, 1000);
  fetch("/api/ping", { method: "POST" }).catch(() => {});
  setInterval(() => fetch("/api/ping", { method: "POST" }).catch(() => {}), 5000);
  let hiddenAtMs = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      hiddenAtMs = Date.now();
    } else {
      fetch("/api/ping", { method: "POST" }).catch(() => {});
      if (hiddenAtMs && (Date.now() - hiddenAtMs) > 15000 && activeSymbolId) {
        runTailCatchup(activeSymbolId, activeResampleTf);
        const cur = workspaceData.symbols.find((s) => s.id === activeSymbolId);
        if (cur && liveStream && liveStream.enabled && (!liveStream.ws || liveStream.ws.readyState !== WebSocket.OPEN)) {
          liveStream.connect(cur.symbol, cur.market, activeResampleTf || cur.timeframe);
        }
      }
    }
  });
  window.addEventListener("pagehide", () => {
    if (navigator.sendBeacon) navigator.sendBeacon("/api/bye", "{}");
  });
  await syncWorkspace(true);
  } catch (err) {
    console.error(err);
    $("status-msg").textContent = `Init error: ${err.message}`;
  }
});


// Native Android WebView bridge hooks (Back button & file import refresh)
window.__handleAndroidBack = () => {
  const openModal = document.querySelector(".modal:not(.hidden), .drawer-panel:not(.hidden)");
  if (openModal) {
    openModal.classList.add("hidden");
    return true;
  }
  return false;
};
window.__onAndroidFileImported = () => {
  syncWorkspace(false);
};
