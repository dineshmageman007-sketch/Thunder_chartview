/** Real-time Binance WebSocket Streamer (@kline + @bookTicker) with Auto-Reconnect */

export function getBinanceStreamUrls(symbol, market, timeframe) {
  const symLower = String(symbol || "").toLowerCase();
  const streamTf = timeframe === "3h" ? "1h" : timeframe;
  if (market === "PERP") {
    return {
      klineUrl: `wss://fstream.binance.com/market/stream?streams=${symLower}@kline_${streamTf}`,
      bookUrl: `wss://fstream.binance.com/public/stream?streams=${symLower}@bookTicker`,
    };
  }
  return {
    klineUrl: `wss://stream.binance.com:9443/stream?streams=${symLower}@kline_${streamTf}/${symLower}@bookTicker`,
    bookUrl: null,
  };
}

export class BinanceLiveStream {
  constructor({ onKlineTick, onBookTick, onStatus, onReconnect }) {
    this.onKlineTick = onKlineTick;
    this.onBookTick = onBookTick;
    this.onStatus = onStatus;
    this.onReconnect = onReconnect;
    this.ws = null;
    this.bookWs = null;
    this.reconnectTimer = null;
    this.bookReconnectTimer = null;
    this.connectTimer = null;
    this.enabled = true;
    this.curParams = null;
    this._backoffMs = 2000;
    this._wasDisconnected = false;
  }

  setEnabled(flag) {
    this.enabled = !!flag;
    if (!this.enabled) {
      this.disconnect();
      if (this.onStatus) this.onStatus("paused");
    }
  }

  _handleMessage(raw) {
    try {
      const pkt = JSON.parse(raw);
      const msg = pkt.data || pkt;
      if (msg.e === "kline" && msg.k) {
        const k = msg.k;
        const bar = {
          time: Math.floor(Number(k.t) / 1000),
          open: Number(k.o),
          high: Number(k.h),
          low: Number(k.l),
          close: Number(k.c),
          volume: Number(k.v),
        };
        if (this.onKlineTick) this.onKlineTick(bar, !!k.x);
      } else if (msg.b && msg.a) {
        const bid = Number(msg.b);
        const ask = Number(msg.a);
        if (this.onBookTick && Number.isFinite(bid) && Number.isFinite(ask)) {
          this.onBookTick(bid, ask);
        }
      }
    } catch {
      // Ignore malformed frame
    }
  }

  _connectBook(bookUrl) {
    if (!bookUrl || !this.enabled) return;
    try {
      const bws = new WebSocket(bookUrl);
      this.bookWs = bws;
      bws.onmessage = (ev) => {
        if (this.bookWs !== bws || !this.enabled) return;
        this._handleMessage(ev.data);
      };
      bws.onclose = () => {
        if (this.bookWs !== bws) return;
        this.bookWs = null;
        if (this.enabled && this.curParams) {
          this.bookReconnectTimer = setTimeout(() => {
            if (this.enabled && this.curParams) {
              const urls = getBinanceStreamUrls(this.curParams.symbol, this.curParams.market, this.curParams.timeframe);
              this._connectBook(urls.bookUrl);
            }
          }, 2500);
        }
      };
      bws.onerror = () => {};
    } catch {}
  }

  connect(symbol, market, timeframe, isRetry = false) {
    this.disconnect();
    this.curParams = { symbol, market, timeframe };
    if (!isRetry) {
      this._backoffMs = 2000;
      this._wasDisconnected = false;
    }
    if (!this.enabled || !symbol || !timeframe) return;
    if (market !== "PERP" && market !== "SPOT") {
      if (this.onStatus) this.onStatus("local");
      return;
    }

    const { klineUrl, bookUrl } = getBinanceStreamUrls(symbol, market, timeframe);
    if (this.onStatus) this.onStatus("connecting");
    try {
      const ws = new WebSocket(klineUrl);
      this.ws = ws;
      this.connectTimer = setTimeout(() => {
        if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
          try { ws.close(); } catch {}
        }
      }, 10000);

      ws.onopen = () => {
        if (this.ws !== ws) return;
        if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
        this._backoffMs = 2000;
        if (this.onStatus) this.onStatus("live");
        if (this._wasDisconnected && this.onReconnect) {
          this._wasDisconnected = false;
          this.onReconnect();
        }
      };
      ws.onmessage = (ev) => {
        if (this.ws !== ws || !this.enabled) return;
        this._handleMessage(ev.data);
      };
      ws.onerror = () => {
        if (this.ws !== ws) return;
        if (this.onStatus) this.onStatus("offline");
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
        this.ws = null;
        if (this.enabled) {
          this._wasDisconnected = true;
          if (this.onStatus) this.onStatus("connecting");
          const wait = this._backoffMs;
          this._backoffMs = Math.min(10000, Math.round(this._backoffMs * 1.5));
          this.reconnectTimer = setTimeout(() => {
            if (this.enabled && this.curParams) {
              this.connect(this.curParams.symbol, this.curParams.market, this.curParams.timeframe, true);
            }
          }, wait);
        } else if (this.onStatus) {
          this.onStatus("offline");
        }
      };
      if (bookUrl) this._connectBook(bookUrl);
    } catch {
      if (this.onStatus) this.onStatus("offline");
    }
  }

  disconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.bookReconnectTimer) {
      clearTimeout(this.bookReconnectTimer);
      this.bookReconnectTimer = null;
    }
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try { old.close(); } catch {}
    }
    if (this.bookWs) {
      const oldB = this.bookWs;
      this.bookWs = null;
      try { oldB.close(); } catch {}
    }
  }
}
