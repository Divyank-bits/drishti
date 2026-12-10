/**
 * @file upstox-source.js
 * @description Phase 12: Upstox Market Data Feed V3 (WebSocket + protobuf, no SDK).
 *              Authorizes with the read-only analytics token (UPSTOX_ANALYTICS_TOKEN), subscribes
 *              index/equity instrument keys and emits:
 *                TICK_RECEIVED { symbol, ltp, volume, timestamp (exchange ltt, ms), exchangeBar }
 *                  exchangeBar = Upstox's own current 1-minute candle (I1) when present, else null
 *                MARKET_STATUS { segments: { NSE_INDEX: 'NORMAL_OPEN', … }, timestamp }
 *                WEBSOCKET_CONNECTED / WEBSOCKET_DISCONNECTED / WEBSOCKET_RECONNECTED
 *              Reconnects with backoff (2s → 30s), re-authorizing each time: the wss URL is single-use.
 *              Session filtering is NOT done here — data/session-minute-builder.js owns that.
 */

'use strict';

const path      = require('path');
const axios     = require('axios');
const WebSocket = require('ws');
const protobuf  = require('protobufjs');
const eventBus  = require('../../core/event-bus');
const EVENTS    = require('../../core/events');
const config    = require('../../config');
const { INSTRUMENT_KEYS } = require('../upstox-history');

const AUTHORIZE_URL = 'https://api.upstox.com/v3/feed/market-data-feed/authorize';
const PROTO_FILE    = path.join(__dirname, 'proto', 'MarketDataFeedV3.proto');
const BACKOFF_MS    = [2000, 4000, 8000, 15000, 30000];

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [UpstoxSource] [${level}] ${msg}`);
}

let feedType = null;
async function loadFeedType() {
  if (!feedType) {
    const root = await protobuf.load(PROTO_FILE);
    feedType = root.lookupType('com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse');
  }
  return feedType;
}

/**
 * Converts one decoded FeedResponse (toObject with longs as Number, enums as String) into
 * { status, ticks }. Pure, exported for tests.
 * @param {object} msg
 * @param {Object<string,string>} keyToSymbol — 'NSE_INDEX|Nifty 50' → 'NIFTY'
 */
function parseFeedMessage(msg, keyToSymbol) {
  const out = { status: null, ticks: [] };
  if (msg.type === 'market_info' && msg.marketInfo) {
    out.status = { ...(msg.marketInfo.segmentStatus || {}) };
  }
  for (const [key, feed] of Object.entries(msg.feeds || {})) {
    const symbol = keyToSymbol[key];
    if (!symbol) continue;
    const ff   = feed.fullFeed && (feed.fullFeed.indexFF || feed.fullFeed.marketFF);
    const ltpc = ff ? ff.ltpc : feed.ltpc;
    if (!ltpc || !(ltpc.ltp > 0) || !ltpc.ltt) continue;
    const ohlc = ff && ff.marketOHLC && ff.marketOHLC.ohlc ? ff.marketOHLC.ohlc : [];
    const i1   = ohlc.find((o) => o.interval === 'I1');
    out.ticks.push({
      symbol,
      ltp:       ltpc.ltp,
      volume:    0,
      timestamp: Number(ltpc.ltt),
      exchangeBar: i1
        ? { ts: Number(i1.ts), open: i1.open, high: i1.high, low: i1.low, close: i1.close }
        : null,
    });
  }
  return out;
}

class UpstoxSource {
  constructor() {
    this._symbols   = new Set();
    this._ws        = null;
    this._running   = false;
    this._attempt   = 0;
    this._timer     = null;
    this._everConnected = false;
  }

  /** Adds a symbol (key from upstox-history INSTRUMENT_KEYS). Re-subscribes if connected. */
  subscribeSymbol(symbol) {
    const sym = symbol.toUpperCase();
    if (!INSTRUMENT_KEYS[sym]) {
      throw new Error(`[UpstoxSource] No instrument key for ${sym}. Supported: ${Object.keys(INSTRUMENT_KEYS).join(', ')}`);
    }
    this._symbols.add(sym);
    if (this._ws && this._ws.readyState === WebSocket.OPEN) this._sendSubscribe();
  }

  start() {
    if (this._running) return;
    if (!config.UPSTOX_ANALYTICS_TOKEN) {
      throw new Error('[UpstoxSource] UPSTOX_ANALYTICS_TOKEN is not set in .env');
    }
    if (this._symbols.size === 0) this._symbols.add(config.ORB_PAPER_SYMBOL);
    this._running = true;
    this._connect();
  }

  stop() {
    this._running = false;
    clearTimeout(this._timer);
    if (this._ws) {
      this._ws.removeAllListeners();
      this._ws.on('error', () => {});
      this._ws.terminate();
      this._ws = null;
    }
    log('INFO', 'Stopped');
  }

  get keyToSymbol() {
    const map = {};
    for (const sym of this._symbols) map[INSTRUMENT_KEYS[sym]] = sym;
    return map;
  }

  async _authorize() {
    const res = await axios.get(AUTHORIZE_URL, {
      headers: { Authorization: `Bearer ${config.UPSTOX_ANALYTICS_TOKEN}`, Accept: 'application/json' },
      timeout: 15000,
    });
    const url = res.data && res.data.data && res.data.data.authorized_redirect_uri;
    if (!url) throw new Error(`authorize returned no feed URL (status=${res.data && res.data.status})`);
    return url;
  }

  async _connect() {
    try {
      const FeedResponse = await loadFeedType();
      const url = await this._authorize();
      if (!this._running) return;
      const ws = new WebSocket(url, { followRedirects: true });
      this._ws = ws;
      ws.on('open', () => this._onOpen());
      ws.on('message', (buf) => this._onMessage(FeedResponse, buf));
      ws.on('unexpected-response', (_req, res) => {
        log('ERROR', `Feed rejected the connection (HTTP ${res.statusCode})`);
        ws.terminate();
      });
      ws.on('error', (err) => log('ERROR', `WebSocket error: ${err.message}`));
      ws.on('close', (code) => this._onClose(code));
    } catch (err) {
      const status = err.response && err.response.status;
      log('ERROR', `Connect failed${status ? ` (HTTP ${status})` : ''}: ${err.message}`);
      if (status === 401 || status === 403) {
        log('ERROR', 'Token rejected — check UPSTOX_ANALYTICS_TOKEN in .env (it may have been revoked)');
      }
      this._scheduleReconnect();
    }
  }

  _onOpen() {
    const reconnect = this._everConnected;
    this._everConnected = true;
    this._attempt = 0;
    log('INFO', `Connected; subscribing ${[...this._symbols].join(', ')} (${config.UPSTOX_FEED_MODE})`);
    this._sendSubscribe();
    eventBus.emit(reconnect ? EVENTS.WEBSOCKET_RECONNECTED : EVENTS.WEBSOCKET_CONNECTED, {
      source: 'UPSTOX', timestamp: Date.now(),
    });
  }

  _sendSubscribe() {
    const req = {
      guid: `drishti-${Date.now()}`,
      method: 'sub',
      data: { mode: config.UPSTOX_FEED_MODE, instrumentKeys: [...this._symbols].map((s) => INSTRUMENT_KEYS[s]) },
    };
    this._ws.send(Buffer.from(JSON.stringify(req)));
  }

  _onMessage(FeedResponse, buf) {
    let msg;
    try {
      msg = FeedResponse.toObject(FeedResponse.decode(buf), { enums: String, longs: Number });
    } catch (err) {
      log('WARN', `Could not decode feed message: ${err.message}`);
      return;
    }
    const { status, ticks } = parseFeedMessage(msg, this.keyToSymbol);
    if (status) {
      log('INFO', `Market status: NSE_INDEX=${status.NSE_INDEX || 'n/a'} NSE_EQ=${status.NSE_EQ || 'n/a'}`);
      eventBus.emit(EVENTS.MARKET_STATUS, { segments: status, timestamp: Number(msg.currentTs) || Date.now() });
    }
    for (const t of ticks) eventBus.emit(EVENTS.TICK_RECEIVED, t);
  }

  _onClose(code) {
    this._ws = null;
    if (!this._running) return;
    log('WARN', `Feed closed (code ${code})`);
    eventBus.emit(EVENTS.WEBSOCKET_DISCONNECTED, { source: 'UPSTOX', code, timestamp: Date.now() });
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this._running) return;
    const delay = BACKOFF_MS[Math.min(this._attempt, BACKOFF_MS.length - 1)];
    this._attempt++;
    log('INFO', `Reconnecting in ${delay / 1000}s (attempt ${this._attempt})`);
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._connect(), delay);
  }
}

module.exports = new UpstoxSource();
module.exports.UpstoxSource = UpstoxSource;
module.exports.parseFeedMessage = parseFeedMessage;
