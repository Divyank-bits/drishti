/**
 * @file orb-paper-runner.js
 * @description Phase 12: live ORB paper trading for one symbol, one day at a time.
 *
 *   ticks → SessionMinuteBuilder (IST 1m bars, 09:15:00–15:29:59 only)
 *         → OrbLiveEngine (same setup machines + OrbPosition as the backtest)
 *         → paper store (drishti.db) + OrbPaperExecutor + ORB_* bus events (Telegram listens)
 *
 *   Clean bars are processed as they happen: a bar's close feeds the engine, the next bar's
 *   first tick is the fill price. A bar is "dirty" when the runner started mid-minute (partial),
 *   when minutes were skipped (gap), or after a reconnect. Dirty bars are not traded on; at the
 *   dirty bar's close the runner recovers: it fetches Upstox's same-day REST candles, fills the
 *   missing/partial minutes, rebuilds the engine by replaying the whole day and records only
 *   events it has not seen (the event journal is idempotent). Fills that landed on backfilled
 *   minutes are marked `recovered`.
 *
 *   Circuit breakers are log-only here (ORB_BREAKER_WARNING): halting would make the forward
 *   test diverge from the backtest it is validating.
 *
 *   All I/O is injected (store, fetchIntraday, saveOfficial, executor, clock) so tests can drive
 *   a whole day with synthetic ticks.
 */

'use strict';

const config   = require('../../config');
const EVENTS   = require('../../core/events');
const { SessionMinuteBuilder, istParts, labelToMs } = require('../../data/session-minute-builder');
const { OrbLiveEngine } = require('./orb-live-engine');
const { reconcileDay } = require('../../backtest/orb-reconcile');

const BUS_EVENT = {
  SETUP_STATE:  EVENTS.ORB_SETUP_STATE,
  SIGNAL:       EVENTS.ORB_SIGNAL,
  ENTRY:        EVENTS.ORB_ENTRY_FILLED,
  SKIPPED:      EVENTS.ORB_ENTRY_SKIPPED,
  EXIT_PENDING: EVENTS.ORB_EXIT_PENDING,
  EXIT:         EVENTS.ORB_EXIT_FILLED,
};

function defaultLog(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [OrbPaper] [${level}] ${msg}`);
}

class OrbPaperRunner {
  /**
   * @param {object} d
   * @param {object} d.store          — journal/orb-paper-store.js
   * @param {object} d.bus            — event bus (emit)
   * @param {object} d.executor       — OrderExecutor (paper)
   * @param {function} d.fetchIntraday — async (symbol) → today's official 1m candles
   * @param {function} [d.saveOfficial] — (rows) → void, stores official candles (intraday_candles)
   * @param {function} [d.now]        — () → epoch ms
   * @param {string} [d.symbol]
   * @param {string} [d.version]
   * @param {number} [d.costPoints]
   * @param {function} [d.exitRule]
   * @param {function} [d.log]
   */
  constructor(d) {
    this.store        = d.store;
    this.bus          = d.bus;
    this.executor     = d.executor;
    this.fetchIntraday = d.fetchIntraday;
    this.saveOfficial = d.saveOfficial || (() => {});
    this.now          = d.now || (() => Date.now());
    this.symbol       = d.symbol || config.ORB_PAPER_SYMBOL;
    this.version      = d.version || config.ORB_FORWARD_VERSION;
    this.costPoints   = d.costPoints ?? config.ORB_PAPER_COST_POINTS;
    this.exitRule     = d.exitRule || null;
    this.log          = d.log || defaultLog;
    this.date         = null;
    this._queue       = Promise.resolve();
  }

  // ── Day lifecycle ─────────────────────────────────────────────────────────

  /** Prepares `date` ('YYYY-MM-DD'): reloads today's stored live candles and replays them. */
  async startDay(date) {
    this.date      = date;
    this.builder   = new SessionMinuteBuilder({ startedAt: this.now() });
    this.candles   = this.store.liveCandles(this.symbol, date).filter((c) => !c.partial);
    this.restTs    = new Set(this.candles.filter((c) => c.source === 'REST').map((c) => c.ts));
    this.dirty     = false;
    this.dayClosed = false;
    this.feed      = { connected: false, stale: false, lastTickAt: null, lastTickTs: null, ltp: null,
      ticks: 0, marketStatus: null, exchangeBar: null };
    this.orderIds  = Object.fromEntries(
      this.store.trades(this.version, date, date).filter((t) => t.orderId).map((t) => [t.setup, t.orderId]));
    if (this.candles.length) {
      this.builder.lastClosedTs = this.candles[this.candles.length - 1].ts;
      this.log('INFO', `${date}: resuming with ${this.candles.length} stored candles (last ${this.builder.lastClosedTs})`);
    }
    this._rebuildEngine();
    await this._apply(this.engine.replay(this.candles));
  }

  /** The 15:29 bar is complete: close it, backfill if the day is short, settle the engine. */
  finishDay() {
    return this._enqueue(async () => {
      if (this.dayClosed) return;
      const last = this.builder.finalize();
      if (last) await this._handleClose(last);
      const lastTs = this.candles.length ? this.candles[this.candles.length - 1].ts : null;
      if (this.dirty || !lastTs || lastTs.slice(11) < config.ORB_EOD_EXIT) await this._recover('end of session');
      await this._apply(this.engine.endOfDay());
      this.dayClosed = true;
      this.log('INFO', `${this.date}: session closed — ${this.candles.length} candles`);
    });
  }

  /**
   * Compares the day with Upstox's official candles and a backtest on them.
   * @returns {Promise<object|null>} reconcile result, or null if official candles are not available yet
   */
  async reconcile() {
    const official = await this.fetchIntraday(this.symbol);
    const day = official.filter((c) => c.ts.startsWith(this.date));
    if (!day.length) { this.log('WARN', `${this.date}: official candles not available yet`); return null; }
    this.saveOfficial(day);
    const result = reconcileDay({
      date: this.date,
      live: this.store.liveCandles(this.symbol, this.date),
      official: day,
      paperTrades: this.store.trades(this.version, this.date, this.date),
      costPoints: this.costPoints,
      exitRule: this.exitRule,
    });
    this.store.saveReconcile(this.date, this.version, result);
    this.store.recordEvent(this.date, this.version, { type: 'RECONCILED', ts: `${this.date} 15:40`, ok: result.ok });
    this.bus.emit(EVENTS.ORB_RECONCILED, { date: this.date, version: this.version, ok: result.ok, summary: result.summary });
    this.log(result.ok ? 'INFO' : 'WARN', `${this.date} reconcile:\n${result.summary}`);
    return result;
  }

  // ── Feed input ────────────────────────────────────────────────────────────

  /** TICK_RECEIVED payload. Bar events are queued so they are handled strictly in order. */
  onTick(t) {
    if (t.symbol !== this.symbol || !this.date || this.dayClosed) return;
    if (istParts(t.timestamp).date !== this.date) return;
    const r = this.builder.onTick(t.timestamp, t.ltp);
    if (r.ignored) return;
    const f = this.feed;
    f.ticks++; f.ltp = t.ltp; f.lastTickTs = t.timestamp; f.lastTickAt = this.now();
    if (t.exchangeBar) f.exchangeBar = { ...t.exchangeBar, label: istParts(t.exchangeBar.ts).label };
    if (f.stale) {
      f.stale = false;
      this.bus.emit(EVENTS.FEED_RESUMED, { symbol: this.symbol, timestamp: t.timestamp });
      this.log('INFO', 'Ticks resumed');
    }
    if (r.closed) { const c = r.closed; this._enqueue(() => this._handleClose(c)); }
    if (r.opened) { const o = r.opened; this._enqueue(() => this._handleOpen(o)); }
  }

  /** After a reconnect the bar in progress missed ticks: drop it and recover at the next close. */
  onReconnect() {
    if (!this.builder) return;
    this.builder.reset(this.now());
    this.dirty = true;
    this.feed.connected = true;
  }

  setConnected(connected) { if (this.feed) this.feed.connected = connected; }
  setMarketStatus(segments) { if (this.feed) this.feed.marketStatus = segments; }

  /** Called every second: stale-feed detection inside the session. */
  checkClock() {
    if (!this.date || this.dayClosed) return;
    const nowMs = this.now();
    if (!this.builder.inSession(nowMs) || istParts(nowMs).date !== this.date) return;
    const f = this.feed;
    const baseline = f.lastTickAt ?? Math.max(this.builder.startedAt, labelToMs(`${this.date} ${config.ORB_SESSION_OPEN}`));
    const since = (nowMs - baseline) / 1000;
    if (f.stale || since < config.FEED_STALE_SECONDS) return;
    f.stale = true;
    const ts = istParts(nowMs).label;
    this.log('WARN', `No ticks for ${Math.round(since)}s`);
    this.bus.emit(EVENTS.FEED_STALE, { symbol: this.symbol, seconds: Math.round(since), version: this.version });
    this.store.recordEvent(this.date, this.version, { type: 'FEED_STALE', ts, seconds: Math.round(since) });
    if (this.engine.snapshot().some((s) => s.trade && s.trade.status !== 'CLOSED')) {
      this._breaker(ts, 'FEED_DOWN_WITH_POSITION', `feed silent ${Math.round(since)}s with an open paper position`);
    }
  }

  // ── Bars ──────────────────────────────────────────────────────────────────

  async _handleClose(c) {
    this.store.upsertLiveCandle(this.symbol, c, 'WS');
    if (this.dirty || c.partial) {
      this.dirty = true;
      await this._recover(c.partial ? `partial bar ${c.ts}` : `gap before ${c.ts}`);
      return;
    }
    this.candles.push(c);
    await this._apply(this.engine.onBarClose(c));
  }

  async _handleOpen(o) {
    if (this.dirty || o.partial || o.gapBefore > 0) {
      if (!this.dirty) {
        this.log('WARN', `${o.ts}: ${o.partial ? 'started mid-minute' : `${o.gapBefore} minute(s) without ticks`} — holding until backfilled`);
      }
      this.dirty = true;
      return;
    }
    await this._apply(this.engine.onBarOpen(o.ts, o.open));
  }

  /**
   * Rebuilds the day from live WS candles + official REST candles for missing/partial minutes,
   * up to the last completed live minute. Leaves `dirty` set if REST is unavailable.
   */
  async _recover(why) {
    let rest;
    try {
      rest = (await this.fetchIntraday(this.symbol)).filter((c) => c.ts.startsWith(this.date));
    } catch (err) {
      this.log('ERROR', `Recovery (${why}) failed to fetch REST candles: ${err.message} — retrying at next bar`);
      return;
    }
    const live = this.store.liveCandles(this.symbol, this.date);
    const lastTs = live.length ? live[live.length - 1].ts : null;
    const byTs = new Map();
    for (const c of rest) if (!lastTs || c.ts <= lastTs) byTs.set(c.ts, { ...c, source: 'REST' });
    for (const c of live) {
      if (c.source === 'WS' && !c.partial) byTs.set(c.ts, c);
      else if (!byTs.has(c.ts)) byTs.set(c.ts, c);
    }
    const merged = [...byTs.values()].sort((a, b) => (a.ts < b.ts ? -1 : 1));
    const backfilled = merged.filter((c) => c.source === 'REST' || c.partial);  // not traded live
    for (const c of backfilled) {
      if (c.source === 'REST') this.store.upsertLiveCandle(this.symbol, c, 'REST');
      this.restTs.add(c.ts);
    }
    this.candles = merged;  // a partial WS bar stays only if REST does not have that minute yet
    this.dirty = false;
    this.builder.lastClosedTs = this.candles.length ? this.candles[this.candles.length - 1].ts : this.builder.lastClosedTs;
    this.log('INFO', `Recovered (${why}): ${this.candles.length} candles, ${backfilled.length} from REST`);
    this._rebuildEngine();
    await this._apply(this.engine.replay(this.candles));
  }

  _rebuildEngine() {
    this.engine = new OrbLiveEngine({ date: this.date, costPoints: this.costPoints, exitRule: this.exitRule });
  }

  // ── Persistence, alerts, executor ─────────────────────────────────────────

  async _apply(events) {
    for (const ev of events) {
      if (!this.store.recordEvent(this.date, this.version, ev)) continue;
      const recovered = this._isRecovered(ev);
      if (ev.type === 'ENTRY') {
        const t = ev.trade;
        const fill = await this.executor.placeOrder([{
          symbol: this.symbol, side: t.direction === 'LONG' ? 'BUY' : 'SELL', qty: 1, price: t.entryPrice, ts: t.entryTs, tag: ev.setup,
        }]);
        this.orderIds[ev.setup] = fill.orderId;
        this.log('INFO', `${ev.setup} ${t.direction} entry @ ${t.entryPrice} (${t.entryTs.slice(11)}), stop ${t.stopLevel}${recovered ? ' [recovered]' : ''}`);
      } else if (ev.type === 'EXIT') {
        const t = ev.trade;
        if (this.orderIds[ev.setup]) await this.executor.exitOrder(this.orderIds[ev.setup], { price: t.exitPrice, ts: t.exitTs });
        this.log('INFO', `${ev.setup} exit ${t.exitReason} @ ${t.exitPrice} (${t.exitTs.slice(11)}) net ${t.netPts} pts${recovered ? ' [recovered]' : ''}`);
      } else if (ev.type === 'SIGNAL') {
        this.log('INFO', `${ev.setup} signal ${ev.direction} on ${ev.ts.slice(11)} close ${ev.close}`);
      } else if (ev.type === 'SKIPPED') {
        this.log('INFO', `${ev.setup} signal skipped: ${ev.reason}`);
      }
      this.bus.emit(BUS_EVENT[ev.type], { ...ev, version: this.version, date: this.date, recovered });
      if (ev.type === 'EXIT') this._checkLosses(ev);
    }
    this._sync();
  }

  _isRecovered(ev) {
    const t = ev.trade;
    if (!t) return false;
    return this.restTs.has(t.entryTs) || (!!t.exitTs && this.restTs.has(t.exitTs));
  }

  /** Day rows and trades mirror the engine after every batch (upserts, idempotent). */
  _sync() {
    for (const row of this.engine.dayRows()) this.store.upsertDay(this.version, row);
    for (const s of this.engine.snapshot()) {
      if (!s.trade) continue;
      this.store.upsertTrade(this.version, s.trade, {
        signalClose: s.signalClose,
        recovered: this._isRecovered({ trade: s.trade }),
        orderId: this.orderIds[s.setup],
      });
    }
  }

  _checkLosses(ev) {
    if (!(ev.trade.netPts < 0)) return;
    const closed = this.store.trades(this.version).filter((t) => t.status === 'CLOSED')
      .sort((a, b) => (`${a.date}${a.exitTs}` < `${b.date}${b.exitTs}` ? -1 : 1));
    let streak = 0;
    for (let i = closed.length - 1; i >= 0 && closed[i].netPts < 0; i--) streak++;
    if (streak >= config.CONSECUTIVE_LOSS_PAUSE) {
      this._breaker(ev.trade.exitTs, 'CONSECUTIVE_LOSSES', `${streak} paper losses in a row (live would pause at ${config.CONSECUTIVE_LOSS_PAUSE})`);
    }
  }

  _breaker(ts, reason, message) {
    if (!this.store.recordEvent(this.date, this.version, { type: 'BREAKER', ts, reason, message })) return;
    this.log('WARN', `Breaker (log-only): ${message}`);
    this.bus.emit(EVENTS.ORB_BREAKER_WARNING, { reason, message, version: this.version, date: this.date });
  }

  _enqueue(fn) {
    this._queue = this._queue.then(fn).catch((err) => this.log('ERROR', `Bar handling failed: ${err.stack || err.message}`));
    return this._queue;
  }

  /** Waits for queued bar handling (tests, shutdown). */
  idle() { return this._queue; }

  // ── Status ────────────────────────────────────────────────────────────────

  status(phase) {
    const cur = this.builder && this.builder.current;
    return {
      version: this.version, symbol: this.symbol, date: this.date, phase,
      pid: process.pid, updatedAt: new Date(this.now()).toISOString(),
      exitConfig: config.ORB_FORWARD_EXITS, costPoints: this.costPoints,
      feed: this.feed ? { ...this.feed } : null,
      currentBar: cur ? { ts: cur.ts, open: cur.open, high: cur.high, low: cur.low, close: cur.close, ticks: cur.ticks, partial: cur.partial } : null,
      candles: this.candles ? this.candles.length : 0,
      backfilledMinutes: this.restTs ? this.restTs.size : 0,
      dirty: !!this.dirty,
      setups: this.engine ? this.engine.snapshot(this.feed ? this.feed.ltp : null) : [],
    };
  }
}

/**
 * Splits a 1m candle into four ticks (open, then the nearer extreme, the other extreme, close)
 * so a stored day can be replayed through the live path. Timestamps are exchange ms.
 */
function syntheticTicks(c, labelToMs) {
  const t0 = labelToMs(c.ts);
  const [first, second] = c.close >= c.open ? [c.low, c.high] : [c.high, c.low];
  return [[t0 + 200, c.open], [t0 + 20000, first], [t0 + 40000, second], [t0 + 59500, c.close]];
}

module.exports = { OrbPaperRunner, syntheticTicks };
