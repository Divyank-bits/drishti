/**
 * @file orb-position.js
 * @description Phase 12: manages one open ORB trade from fill to exit. Shared by the backtester
 *              (backtest/orb-backtester.js) and the live paper engine (strategies/orb/orb-live-engine.js)
 *              so both apply identical exit logic. Pure — no I/O.
 *
 *   Driving it, per 1-minute candle after the fill:
 *     onBarOpen(ts, price)  — at the first price of a minute (a candle's open):
 *                             fills a pending exit, or squares off at the ORB_EOD_EXIT minute.
 *     onCandleClose(c)      — on a completed candle: resting exit-rule orders (intrabar), then the
 *                             OR stop on a close, then close-based exit rules → pending exit that
 *                             fills at the next bar's open.
 *     endOfData(last)       — data ended while still in the trade.
 *
 *   P&L in index points: grossPts, netPts (after a round-trip cost) and r = netPts / risk,
 *   risk = |entry − stop level|.
 */

'use strict';

const { toMin } = require('./orb-setups');

const TRADE_TRANSITIONS = {
  PENDING_ENTRY: ['OPEN', 'SKIPPED'],
  OPEN:          ['PENDING_EXIT', 'CLOSED'],
  PENDING_EXIT:  ['CLOSED'],
};

/** Minimal trade lifecycle guard: PENDING_ENTRY → OPEN → (PENDING_EXIT →) CLOSED. */
class TradeLifecycle {
  constructor() { this.state = 'PENDING_ENTRY'; }
  to(next) {
    if (!(TRADE_TRANSITIONS[this.state] || []).includes(next)) {
      throw new Error(`[ORB-Trade] Invalid transition ${this.state} → ${next}`);
    }
    this.state = next;
  }
}

const round2 = (x) => Math.round(x * 100) / 100;
const directionSign = (direction) => (direction === 'LONG' ? 1 : -1);

/** Initial risk in points if filled at `price`; ≤ 0 means the fill is already beyond the stop. */
function entryRisk(signal, price) {
  return directionSign(signal.direction) * (price - signal.stopLevel);
}

class OrbPosition {
  /**
   * @param {object} p
   * @param {string} p.date
   * @param {object} p.setup      — setup machine summary() (orHigh, orLow, rangePct, dayOpen, breakoutTs, pullbackTs)
   * @param {object} p.signal     — { direction, stopLevel, signalTs, orHigh, orLow }
   * @param {string} p.entryTs    — 'YYYY-MM-DD HH:MM' of the fill bar
   * @param {number} p.entryPrice
   * @param {number} p.costPoints
   * @param {number} p.eodMin     — minute-of-day of the square-off bar
   * @param {function} [p.exitRule] — factory, see backtest/orb-exit-rules.js
   */
  constructor({ date, setup, signal, entryTs, entryPrice, costPoints, eodMin, exitRule }) {
    const risk = entryRisk(signal, entryPrice);
    if (!(risk > 0)) throw new Error(`[ORB-Trade] Entry ${entryPrice} is beyond stop ${signal.stopLevel}`);
    this.dir        = directionSign(signal.direction);
    this.stopLevel  = signal.stopLevel;
    this.costPoints = costPoints;
    this.eodMin     = eodMin;
    this.pendingReason = null;
    this.life = new TradeLifecycle();
    this.life.to('OPEN');
    this.trade = {
      setup: setup.setup, date, direction: signal.direction,
      orHigh: signal.orHigh, orLow: signal.orLow, rangePct: setup.rangePct, dayOpen: setup.dayOpen,
      breakoutTs: setup.breakoutTs, pullbackTs: setup.pullbackTs,
      signalTs: signal.signalTs, entryTs, entryPrice,
      stopLevel: signal.stopLevel, riskPts: round2(risk),
      stopSignalTs: null, exitTs: null, exitPrice: null, exitReason: null,
    };
    this.rule = exitRule
      ? exitRule({ date, setup: setup.setup, dir: this.dir, entryPrice, stopLevel: signal.stopLevel, risk })
      : null;
  }

  get state()  { return this.life.state; }
  get isOpen() { return this.life.state !== 'CLOSED'; }

  /** First price of the bar opening at `ts`. Returns the closed trade if it exited. */
  onBarOpen(ts, price) {
    if (this.life.state === 'PENDING_EXIT') return this._close(ts, price, this.pendingReason);
    if (this.life.state === 'OPEN' && toMin(ts.slice(11, 16)) >= this.eodMin) return this._close(ts, price, 'EOD');
    return null;
  }

  /**
   * Completed candle while OPEN. Returns the closed trade for an intrabar exit,
   * { pendingExit: reason } when an exit will fill at the next bar's open, or null.
   */
  onCandleClose(c) {
    if (this.life.state !== 'OPEN') return null;
    const hit = this.rule && this.rule.intrabar ? this.rule.intrabar(c) : null;
    if (hit) return this._close(c.ts, hit.price, hit.reason);
    const stopHit = this.dir === 1 ? c.close < this.stopLevel : c.close > this.stopLevel;
    const reason = stopHit ? 'STOP' : this.rule && this.rule.onClose ? this.rule.onClose(c) : null;
    if (!reason) return null;
    this.life.to('PENDING_EXIT');
    this.trade.stopSignalTs = c.ts;
    this.pendingReason = reason;
    return { pendingExit: reason };
  }

  /** Data ended with the trade still on: exit at the last candle's close. */
  endOfData(last) {
    if (this.life.state === 'PENDING_EXIT') return this._close(last.ts, last.close, this.pendingReason);
    if (this.life.state === 'OPEN') return this._close(last.ts, last.close, 'EOD_DATA_END');
    return null;
  }

  /** Open P&L in points (before cost) at `price`. */
  unrealisedPts(price) { return round2(this.dir * (price - this.trade.entryPrice)); }

  _close(ts, price, reason) {
    this.life.to('CLOSED');
    const t = this.trade;
    Object.assign(t, { exitTs: ts, exitPrice: price, exitReason: reason });
    t.grossPts = round2(this.dir * (t.exitPrice - t.entryPrice));
    t.netPts   = round2(t.grossPts - this.costPoints);
    t.r        = round2(t.netPts / t.riskPts);
    return t;
  }
}

module.exports = { OrbPosition, TradeLifecycle, entryRisk };
